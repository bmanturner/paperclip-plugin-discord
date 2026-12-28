import type { PluginContext } from "@paperclipai/plugin-sdk";

/**
 * Which build of the plugin this worker is.
 *
 * - `full` is the team bot: notifications, slash commands, ACP, workflows and
 *   everything else, each behind its own setting.
 * - `community` is the bot that sits on a public server. It is a separate
 *   install (its own plugin id, bot token and settings) and runs forum intake
 *   and the liaison reply tool only. Nothing in its configuration can turn the
 *   other features back on: the forced settings below win over whatever is
 *   stored, and setup() registers only the handlers on the allowlist.
 */
export type PluginProfile = "full" | "community";

/** Settings the community install always runs with, whatever is stored. */
export const COMMUNITY_FORCED_CONFIG = {
  enableCommands: false,
  enableInbound: false,
  enableEscalations: false,
  enableIntelligence: false,
  enableCustomCommands: false,
  enableProactiveSuggestions: false,
  notifyOnIssueCreated: false,
  notifyOnIssueDone: false,
  notifyOnApprovalCreated: false,
  notifyOnAgentError: false,
  notifyOnAgentRun: false,
  topicRouting: false,
  digestMode: "off",
} as const;

/**
 * Handlers the community install registers. Everything else setup() tries to
 * register is dropped, so a feature added later stays off on the public bot
 * until it is listed here on purpose.
 */
export const COMMUNITY_REGISTRATIONS = {
  // agent.run.*: the model-mismatch check, which files a Paperclip task and posts
  // nothing to Discord here. The run notifications on these events stay off
  // through notifyOnAgentRun / notifyOnAgentError above.
  events: new Set<string>(["plugin.stopping", "issue.comment.created", "agent.run.finished", "agent.run.failed"]),
  tools: new Set<string>([
    "discord_intake_reply",
    "discord_intake_triage",
    "discord_intake_escalate",
    "discord_intake_view_attachment",
  ]),
  jobs: new Set<string>(["discord-intake-sweep"]),
  actions: new Set<string>(),
  data: new Set<string>(),
} as const;

/** The stored config with the profile's forced settings applied. */
export function applyProfileConfig<T extends object>(config: T, profile: PluginProfile): T {
  return profile === "community" ? { ...config, ...COMMUNITY_FORCED_CONFIG } : config;
}

/**
 * The context setup() registers through. For the community profile, every
 * registration outside `COMMUNITY_REGISTRATIONS` is skipped; all other host
 * clients pass through unchanged.
 */
export function restrictRegistrations(ctx: PluginContext, profile: PluginProfile): PluginContext {
  if (profile === "full") return ctx;
  const allowed = COMMUNITY_REGISTRATIONS;
  const on = ((name: string, ...rest: unknown[]) => {
    if (!allowed.events.has(name)) return;
    return (ctx.events.on as (...args: unknown[]) => unknown)(name, ...rest);
  }) as PluginContext["events"]["on"];
  return {
    ...ctx,
    events: { ...ctx.events, on },
    tools: {
      ...ctx.tools,
      register: (name, declaration, fn) => {
        if (allowed.tools.has(name)) ctx.tools.register(name, declaration, fn);
      },
    },
    jobs: {
      ...ctx.jobs,
      register: (key, fn) => {
        if (allowed.jobs.has(key)) ctx.jobs.register(key, fn);
      },
    },
    actions: {
      ...ctx.actions,
      register: (key, fn) => {
        if (allowed.actions.has(key)) ctx.actions.register(key, fn);
      },
    },
    data: {
      ...ctx.data,
      register: (key, fn) => {
        if (allowed.data.has(key)) ctx.data.register(key, fn);
      },
    },
  };
}
