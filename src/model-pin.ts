import { paperclipFetch } from "./paperclip-fetch.js";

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

const RUN_LOOKUP_TIMEOUT_MS = 5_000;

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

/** Read a heartbeat run's `usageJson`; null when the run carries none. Throws when the read fails. */
export async function fetchRunUsage(
  baseUrl: string,
  runId: string,
  apiKey?: string,
): Promise<Record<string, unknown> | null> {
  const api = baseUrl.trim().replace(/\/+$/, "");
  const response = await paperclipFetch(
    `${api}/api/heartbeat-runs/${encodeURIComponent(runId)}`,
    { method: "GET", signal: AbortSignal.timeout(RUN_LOOKUP_TIMEOUT_MS) },
    apiKey || undefined,
  );
  const run = (await response.json()) as { usageJson?: unknown } | null;
  const usage = run?.usageJson;
  return usage && typeof usage === "object" && !Array.isArray(usage) ? (usage as Record<string, unknown>) : null;
}
