export const PLUGIN_ID = "paperclip-plugin-discord";
/** Plugin id of the community install (see src/profile.ts); it installs next to the team bot. */
export const COMMUNITY_PLUGIN_ID = "paperclip-plugin-discord-community";
// Keep in sync with `version` in package.json.
// `npm version <x.y.z>` rewrites this line automatically via the `version`
// lifecycle script (scripts/sync-plugin-version.mjs); tests/manifest-contract.test.ts
// fails the build if the two ever drift again (issue #74).
export const PLUGIN_VERSION = "0.11.0";

export const WEBHOOK_KEYS = {
  discordInteractions: "discord-interactions",
} as const;

export const SLOT_IDS = {
  settingsPage: "discord-settings-page",
} as const;

export const EXPORT_NAMES = {
  settingsPage: "DiscordSettingsPage",
} as const;

export const DEFAULT_CONFIG = {
  discordBotTokenRef: "",
  paperclipBoardApiKeyRef: "",
  defaultGuildId: "",
  defaultChannelId: "",
  approvalsChannelId: "",
  errorsChannelId: "",
  bdPipelineChannelId: "",
  notifyOnIssueCreated: true,
  notifyOnIssueDone: true,
  notifyOnApprovalCreated: true,
  notifyOnAgentError: true,
  notifyOnAgentRun: true,
  enableIntelligence: false,
  intelligenceChannelIds: [] as string[],
  escalationChannelId: "",
  enableEscalations: true,
  escalationTimeoutMinutes: 30,
  mediaChannelIds: [] as string[],
  enableMediaPipeline: false,
  enableCustomCommands: false,
  enableProactiveSuggestions: false,
  proactiveScanIntervalMinutes: 15,
  enableCommands: true,
  enableInbound: true,
  topicRouting: false,
  digestMode: "off" as string,
  dailyDigestTime: "09:00",
  bidailySecondTime: "17:00",
  tridailyTimes: "07:00,13:00,19:00",
  companyChannels: {} as Record<string, string>,
  approvalsChannels: {} as Record<string, string>,
  agentChannelAllowlist: {} as Record<string, string[]>,
  moderatorUserIds: [] as string[],
  discordPublicKey: "",
} as const;

/** Forum intake defaults (src/forum-intake.ts). Intake itself is off by default. */
export const INTAKE_DEFAULTS = {
  ownerAgent: "Skillshot",
  /** Nothing reaches Discord until a liaison agent is set and this is turned up. */
  publicReplyMode: "off",
  maxPostsPerUserPerHour: 3,
  maxRepliesPerUserPerHour: 30,
  /** Forum tags the liaison may set on a thread (discord_intake_reply). */
  tags: ["Triaged", "Planned", "In progress", "Fixed", "Won't do", "Duplicate"] as readonly string[],
  /** Template kinds that send without a person's approval in templates mode (rollout stage 2). */
  templateKinds: ["welcome", "logged", "missing_details"] as readonly string[],
  /** Added in front of the bot's first reply to each person in a thread. {name} is the liaison agent's name. */
  disclosureText: "I'm {name}, an AI assistant for the team, not a person. You can ask for a person at any time.",
  /** Fixed reply to a post the screen routes privately as possible self-harm. Replace with the approved wording. */
  safetyReplyText:
    "Thank you for telling us. Your safety matters more than any report. If you are thinking about harming yourself, please reach out now: in the US, call or text 988, or text HOME to 741741. Outside the US, findahelpline.com lists free, confidential help near you. A person from the team has been told.",
  /** Fixed reply to a post the screen routes privately for any other reason. Replace with the approved wording. */
  privateReplyText:
    "Thanks for raising this. Security, safety, personal data and account requests are handled privately, so please don't post more details here. A person from the team has been told and will follow up through the private contact route in the server rules.",
  /** Link hosts the bot may mention. The default safety reply needs findahelpline.com. */
  allowedLinkHosts: ["findahelpline.com"] as readonly string[],
  wakeCooldownMinutes: 10,
  maxWakesPerThreadPerDay: 6,
  maxBotMessagesPerChannelPerHour: 10,
  maxBotMessagesPerHour: 60,
  maxBotRepliesInARow: 3,
} as const;

export const DISCORD_API_BASE = "https://discord.com/api/v10";

export const COLORS = {
  BLUE: 0x5865f2,
  GREEN: 0x57f287,
  YELLOW: 0xfee75c,
  RED: 0xed4245,
  ORANGE: 0xffaa00,
  GRAY: 0x95a5a6,
  PURPLE: 0x9b59b6,
} as const;

export const METRIC_NAMES = {
  sent: "discord_notifications_sent",
  failed: "discord_notification_failures",
  commandsHandled: "discord_commands_handled",
  signalsExtracted: "discord_signals_extracted",
  approvalsDecided: "discord_approvals_decided",
  gatewayReconnections: "discord_gateway_reconnections",
  escalationsCreated: "discord_escalations_created",
  escalationsResolved: "discord_escalations_resolved",
  escalationsTimedOut: "discord_escalations_timed_out",
  agentSessionsCreated: "discord_agent_sessions_created",
  agentMessagesRouted: "discord_agent_messages_routed",
  mediaProcessed: "discord_media_processed",
  customCommandsExecuted: "discord_custom_commands_executed",
  watchesTriggered: "discord_watches_triggered",
  inboundRouted: "discord_inbound_routed",
  digestSent: "discord_digest_sent",
  workflowsExecuted: "discord_workflows_executed",
  budgetWarningsSent: "discord_budget_warnings_sent",
} as const;

export const ROLE_WEIGHTS: Record<string, number> = {
  admin: 5,
  administrator: 5,
  mod: 5,
  moderator: 5,
  maintainer: 5,
  contributor: 3,
  cliptributor: 3,
};
export const DEFAULT_ROLE_WEIGHT = 1;

export const BACKFILL_MAX_MESSAGES_PER_CHANNEL = 5000;
export const BACKFILL_PAGE_DELAY_MS = 500;
export const BACKFILL_DEFAULT_DAYS = 90;
export const BACKFILL_SIGNAL_CAP = 200;

export const ESCALATION_TIMEOUT_MS = 30 * 60 * 1000;
export const ESCALATION_CHECK_INTERVAL_CRON = "*/5 * * * *";

export const BUDGET_ALERT_THRESHOLD = 0.8; // 80%
export const BUDGET_CHECK_INTERVAL_CRON = "*/5 * * * *";

export const MAX_AGENTS_PER_THREAD = 5;
export const MAX_CONVERSATION_TURNS = 50;
export const DISCUSSION_STALE_MS = 5 * 60 * 1000;

export const ACP_PLUGIN_EVENT_PREFIX = "plugin.paperclip-plugin-acp";
export const DISCORD_PLUGIN_EVENT_PREFIX = "plugin.paperclip-plugin-discord";
