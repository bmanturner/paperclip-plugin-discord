import type { PluginContext, PluginDatabaseClient } from "@paperclipai/plugin-sdk";

/**
 * Thinking levels a pinned model may carry as a `:level` suffix, e.g.
 * `anthropic/claude-opus-5-5:medium`. A run records the model without it.
 */
const THINKING_LEVELS: Record<string, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  auto: true,
};

/** The model fields Paperclip records in a heartbeat run's `usageJson`. */
export type RunUsageModel = { provider?: unknown; model?: unknown };

export type ModelMismatch = {
  /** The agent's pinned model, without its thinking level. */
  pinned: string;
  /** What the run used: `provider/model`, or the bare model when no provider was recorded. */
  actual: string;
};

/** A pinned model without its `:thinking-level` suffix. */
export function stripThinkingLevel(model: string): string {
  const colon = model.lastIndexOf(":");
  if (colon < 0) return model;
  return THINKING_LEVELS[model.slice(colon + 1).toLowerCase()] === true ? model.slice(0, colon) : model;
}

/** A recorded value worth comparing: a non-empty string other than `unknown`. */
function known(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== "unknown" ? trimmed : null;
}

function sameModel(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Compare an agent's pinned model (`adapterConfig.model`) with the model a run
 * recorded. A pin with a provider (`anthropic/claude-opus-5-5`) is compared with
 * `provider/model`; the model itself may contain a slash
 * (`stencil` + `deepseek/deepseek-v4.1-flash`). A bare pin (`claude-haiku-4-5`)
 * is compared with the bare model.
 *
 * Returns null when they agree, or when there is nothing to compare: no pin, or
 * no recorded model (a run that failed before its first turn records none, or
 * `unknown`).
 */
export function findModelMismatch(
  pinnedModel: unknown,
  usage: RunUsageModel | null | undefined,
): ModelMismatch | null {
  const pinned = typeof pinnedModel === "string" ? stripThinkingLevel(pinnedModel.trim()) : "";
  if (!pinned) return null;
  const model = known(usage?.model);
  if (!model) return null;
  const provider = known(usage?.provider);
  const actual = provider ? `${provider}/${model}` : model;

  if (!pinned.includes("/")) return sameModel(pinned, model) ? null : { pinned, actual };
  if (sameModel(pinned, actual)) return null;
  // No provider recorded: the pin's model part is all there is to compare.
  if (!provider && sameModel(pinned.slice(pinned.indexOf("/") + 1), model)) return null;
  return { pinned, actual };
}

/** What the mismatch check needs from a heartbeat run. */
export type RunModelRecord = {
  usage: Record<string, unknown> | null;
  /** The user the run acted for; null for runs nobody is responsible for. */
  responsibleUserId: string | null;
};

/**
 * Read a heartbeat run's usage and responsible user. `heartbeat_runs` is one of
 * the core tables the host lets a plugin read (manifest `database.coreReadTables`);
 * the read is scoped to the event's company. Null when the run is not found.
 */
export async function readRunModelRecord(
  db: PluginDatabaseClient,
  runId: string,
  companyId: string,
): Promise<RunModelRecord | null> {
  const [row] = await db.query<{ usage_json: unknown; responsible_user_id: unknown }>(
    "SELECT usage_json, responsible_user_id FROM public.heartbeat_runs WHERE id = $1 AND company_id = $2",
    [runId, companyId],
  );
  if (!row) return null;
  const usage = row.usage_json;
  return {
    usage: usage && typeof usage === "object" && !Array.isArray(usage) ? (usage as Record<string, unknown>) : null,
    responsibleUserId: typeof row.responsible_user_id === "string" && row.responsible_user_id ? row.responsible_user_id : null,
  };
}

/** One run that used the wrong model, as the alert task describes it. */
export type ModelMismatchReport = ModelMismatch & {
  companyId: string;
  agentId: string;
  agentName: string;
  /** In-app path to the run, e.g. `/FOG/agents/kickback/runs/<run id>`. */
  runPath: string;
  issueIdentifier: string | null;
  issueTitle: string | null;
  /** In-app path to the run's task, when it had one. */
  issuePath: string | null;
  responsibleUserId: string | null;
  /** `originKind` for the alert task, e.g. `plugin:paperclip-plugin-discord:model-mismatch`. */
  originKind: `plugin:${string}`;
};

/** Per agent: the alert task further mismatches are added to while it is open. */
const ALERT_TASK_STATE_KEY = "model-mismatch-alert-task";
const CLOSED_STATUSES: Record<string, true> = { done: true, cancelled: true };

function describeRun(report: ModelMismatchReport): string {
  const lines = [
    `- Agent: ${report.agentName}`,
    `- Pinned model: \`${report.pinned}\``,
    `- Model the run used: \`${report.actual}\``,
    `- Run: [open the run](${report.runPath})`,
  ];
  if (report.issueIdentifier) {
    const task = report.issuePath ? `[${report.issueIdentifier}](${report.issuePath})` : report.issueIdentifier;
    lines.push(`- Task: ${task}${report.issueTitle ? ` — ${report.issueTitle}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * Record a mismatch as a Paperclip task assigned to the run's responsible user
 * (unassigned when there is none). While that agent's alert task is open, a
 * further mismatch is added to it as a comment instead of a new task.
 * Returns the alert task's id.
 */
export async function recordModelMismatchTask(ctx: PluginContext, report: ModelMismatchReport): Promise<string> {
  const stateKey = { scopeKind: "agent" as const, scopeId: report.agentId, stateKey: ALERT_TASK_STATE_KEY };
  const saved = (await ctx.state.get(stateKey)) as { issueId?: unknown } | null;
  if (typeof saved?.issueId === "string") {
    const open = await ctx.issues.get(saved.issueId, report.companyId);
    if (open && CLOSED_STATUSES[open.status] !== true) {
      await ctx.issues.createComment(
        open.id,
        `Another run of ${report.agentName} used the wrong model.\n\n${describeRun(report)}`,
        report.companyId,
      );
      return open.id;
    }
  }

  const issue = await ctx.issues.create({
    companyId: report.companyId,
    title: `${report.agentName} ran on ${report.actual} instead of ${report.pinned}`,
    description: [
      `**${report.agentName}** ran on \`${report.actual}\` instead of its pinned model \`${report.pinned}\`.`,
      describeRun(report),
      "This usually means the profile the agent runs under hit a quota wall or was switched to another account. Check the profile's sign-in and usage.",
      "Further runs on the wrong model are added here as comments while this task is open.",
    ].join("\n\n"),
    status: "todo",
    ...(report.responsibleUserId ? { assigneeUserId: report.responsibleUserId } : {}),
    originKind: report.originKind,
    originId: report.agentId,
  });
  await ctx.state.set(stateKey, { issueId: issue.id });
  return issue.id;
}
