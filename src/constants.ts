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
  wakeCooldownMinutes: 10,
  maxWakesPerThreadPerDay: 6,
  maxBotMessagesPerChannelPerHour: 10,
  maxBotMessagesPerHour: 60,
  maxBotRepliesInARow: 3,
} as const;

/**
 * What the community install (src/profile.ts) works out for itself when its
 * settings are left empty (src/community-setup.ts). Public replies stay off by
 * default: `INTAKE_DEFAULTS.publicReplyMode`.
 */
export const COMMUNITY_DEFAULTS = {
  /** The only agent that may reply in intake threads when `intakeLiaisonAgent` is empty. */
  liaisonAgent: "Apron Card",
  /** Names members must not imitate when `intakeStaffNames` is empty. The server owner's names are always added. */
  staffNames: ["Brendan", "PhelpsGG", "Flippd"] as readonly string[],
  /** Forum channels (type 15) found by name, case-insensitively, or created, when `intakeForums` is empty. */
  forumNames: { bug: "bug-reports", feature: "feature-requests" },
  /** Private text channel found by name or created when `intakeStaffChannelId` is empty. */
  staffChannelName: "liaison-drafts",
} as const;

/** Discord permission bits the community bot uses (https://discord.com/developers/docs/topics/permissions). */
export const DISCORD_PERMISSION = {
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_THREADS: 1n << 34n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
} as const;

/**
 * Permissions the community bot asks for in its invite link: 292057844752.
 *
 * View Channel, Send Messages, Send Messages in Threads and Read Message
 * History to read forum posts and answer in their threads and the staff
 * channel; Manage Threads to set forum tags and reopen threads; Manage
 * Channels to create the intake forums, their tags and the private staff
 * channel. Nothing it sends carries an embed, so no Embed Links.
 */
export const COMMUNITY_BOT_PERMISSIONS = (
  DISCORD_PERMISSION.VIEW_CHANNEL |
  DISCORD_PERMISSION.SEND_MESSAGES |
  DISCORD_PERMISSION.SEND_MESSAGES_IN_THREADS |
  DISCORD_PERMISSION.READ_MESSAGE_HISTORY |
  DISCORD_PERMISSION.MANAGE_THREADS |
  DISCORD_PERMISSION.MANAGE_CHANNELS
).toString();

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
