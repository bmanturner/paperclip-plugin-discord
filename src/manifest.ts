import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import {
  DEFAULT_CONFIG,
  EXPORT_NAMES,
  INTAKE_DEFAULTS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  SLOT_IDS,
  WEBHOOK_KEYS,
} from "./constants.js";
import { ROUTINE_KINDS } from "./community-templates.js";
import {
  INTAKE_ESCALATE_TOOL,
  INTAKE_REPLY_TOOL,
  INTAKE_SWEEP_JOB,
  INTAKE_TRIAGE_TOOL,
  INTAKE_VIEW_ATTACHMENT_TOOL,
} from "./intake-tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Discord Bot",
  description:
    "Bidirectional Discord integration: push notifications on agent events, receive slash commands, gather community intelligence, multi-agent sessions, custom commands, and proactive suggestions.",
  author: "mvanhorn",
  categories: ["connector", "automation"],
  capabilities: [
    "companies.read",
    "projects.read",
    "issues.read",
    "issue.comments.read",
    "issue.comments.create",
    "issues.create",
    "issues.update",
    "issues.wakeup",
    "agents.read",
    "agent.sessions.create",
    "agent.sessions.send",
    "agent.sessions.close",
    "agents.invoke",
    "events.subscribe",
    "plugin.state.read",
    "plugin.state.write",
    "http.outbound",
    "secrets.read-ref",
    "webhooks.receive",
    "activity.log.write",
    "metrics.write",
    "agent.tools.register",
    "issue.documents.read",
    "issue.documents.write",
    "jobs.schedule",
    "events.emit",
    "database.namespace.read",
    "database.namespace.migrate",
  ],
  // Read-only access to heartbeat runs: the model-mismatch alert reads the model
  // and responsible user a run recorded. The plugin keeps no tables of its own,
  // so the migrations directory is empty.
  database: {
    migrationsDir: "migrations",
    coreReadTables: ["heartbeat_runs"],
  },
  entrypoints: {
    worker: "./dist/worker.js",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      // Secret-ref fields accept BOTH shapes the host can store:
      //   - the object binding written by the settings secret picker
      //     ({ type: "secret_ref", secretId, version }), and
      //   - a bare secret UUID string from an older hand-written config.
      // The schema must therefore declare `["string", "object"]`: the host
      // validates config with Ajv against this schema BEFORE its secret-ref
      // extractor runs, and that extractor rejects bare UUID strings on every
      // `format: "secret-ref"` path — a `type: "string"` field can no longer be
      // saved at all. No `default` either: an empty-string default fails the
      // same extractor on a fresh install.
      discordBotTokenRef: {
        type: ["string", "object"],
        format: "secret-ref",
        title: "Discord Bot Token (secret reference)",
        description:
          "Your Discord bot token, stored as a secret. Create the secret in Settings → Secrets, then pick it here with the secret picker.",
      },
      paperclipBoardApiKeyRef: {
        type: ["string", "object"],
        format: "secret-ref",
        title: "Paperclip Board API Key (secret reference)",
        description:
          "Optional. A Paperclip board API key, stored as a secret. Required when Paperclip is deployed in `authenticated` mode so that plugin-originated calls (approve/reject buttons, workflow steps, inbound reply routing) can satisfy server-side board-auth checks. Create a board API key in Settings → API Keys, store it as a secret, then pick it here. Leave empty for `local_trusted` deployments.",
      },
      defaultGuildId: {
        type: "string",
        title: "Default Guild (Server) ID",
        description: "The Discord server ID to post notifications to.",
        default: DEFAULT_CONFIG.defaultGuildId,
      },
      defaultChannelId: {
        type: "string",
        title: "Default Channel ID",
        description: "Channel ID to post notifications to.",
        default: DEFAULT_CONFIG.defaultChannelId,
      },
      approvalsChannelId: {
        type: "string",
        title: "Approvals Channel ID",
        description: "Channel ID for approval requests. Falls back to default channel.",
        default: DEFAULT_CONFIG.approvalsChannelId,
      },
      companyChannels: {
        type: "object",
        title: "Per-company channel overrides",
        description:
          "Route notifications per Paperclip company. Keys are company UUIDs, values are Discord channel IDs. Applied to every event type that does not have a more specific map. Falls through to the default/global channel when a company is not listed.",
        additionalProperties: { type: "string" },
        default: DEFAULT_CONFIG.companyChannels,
      },
      approvalsChannels: {
        type: "object",
        title: "Per-company approvals channel overrides",
        description:
          "Route approval.created events to a specific channel per company. Keys are company UUIDs, values are Discord channel IDs. Checked before companyChannels; falls through to approvalsChannelId (global) when unset.",
        additionalProperties: { type: "string" },
        default: DEFAULT_CONFIG.approvalsChannels,
      },
      agentChannelAllowlist: {
        type: "object",
        title: "Agent channel allowlist",
        description:
          "Which Discord channels each agent may post to when the agent picks the channel (handoff_to_agent, discuss_with_agent, register_watch). Keys are Paperclip agent IDs (UUIDs), values are lists of Discord channel IDs. A thread counts as allowed when it or its parent channel is listed. An agent with no entry may not post anywhere through these tools.",
        additionalProperties: { type: "array", items: { type: "string" } },
        default: DEFAULT_CONFIG.agentChannelAllowlist,
      },
      errorsChannelId: {
        type: "string",
        title: "Errors Channel ID",
        description: "Channel ID for agent error notifications. Falls back to default channel.",
        default: DEFAULT_CONFIG.errorsChannelId,
      },
      bdPipelineChannelId: {
        type: "string",
        title: "BD Pipeline Channel ID",
        description: "Channel ID for agent run lifecycle events. Falls back to default channel.",
        default: DEFAULT_CONFIG.bdPipelineChannelId,
      },
      notifyOnIssueCreated: {
        type: "boolean",
        title: "Notify on issue created",
        default: DEFAULT_CONFIG.notifyOnIssueCreated,
      },
      notifyOnIssueDone: {
        type: "boolean",
        title: "Notify on issue completed",
        default: DEFAULT_CONFIG.notifyOnIssueDone,
      },
      notifyOnApprovalCreated: {
        type: "boolean",
        title: "Notify on approval requested",
        default: DEFAULT_CONFIG.notifyOnApprovalCreated,
      },
      notifyOnAgentError: {
        type: "boolean",
        title: "Notify on agent error",
        default: DEFAULT_CONFIG.notifyOnAgentError,
      },
      notifyOnAgentRun: {
        type: "boolean",
        title: "Notify on agent run started/finished",
        default: DEFAULT_CONFIG.notifyOnAgentRun,
      },
      alertOnModelMismatch: {
        type: "boolean",
        title: "Alert on model mismatch",
        description:
          "When an agent's run used a model other than the one pinned in its settings, file a Paperclip task for the run's responsible user (further mismatches are added to it while it is open). The team bot also posts to the errors channel.",
        default: DEFAULT_CONFIG.alertOnModelMismatch,
      },
      enableIntelligence: {
        type: "boolean",
        title: "Enable community intelligence",
        description:
          "Periodically scan Discord channels for community signals (feature requests, pain points). Results are queryable by agents.",
        default: DEFAULT_CONFIG.enableIntelligence,
      },
      intelligenceChannelIds: {
        type: "array",
        items: { type: "string" },
        title: "Intelligence channels",
        description: "Channel IDs to scan for community signals.",
        default: DEFAULT_CONFIG.intelligenceChannelIds,
      },
      backfillDays: {
        type: "number",
        title: "Backfill history (days)",
        description:
          "How many days of Discord message history to scan on first install. Set to 0 to skip backfill.",
        default: 90,
        minimum: 0,
        maximum: 365,
      },
      paperclipBaseUrl: {
        type: "string",
        title: "Paperclip Base URL",
        description: "Base URL for Paperclip dashboard links and API calls",
        default: "http://localhost:3100",
      },
      intelligenceRetentionDays: {
        type: "number",
        title: "Intelligence retention (days)",
        description: "How many days to retain intelligence signals before expiry.",
        default: 30,
        minimum: 1,
        maximum: 365,
      },
      escalationChannelId: {
        type: "string",
        title: "Escalation Channel ID",
        description:
          "Channel ID for human-in-the-loop escalation messages. Escalations go only here; when unset, escalations are refused and nothing is posted.",
        default: "",
      },
      enableEscalations: {
        type: "boolean",
        title: "Enable escalation support",
        description:
          "Allow agents to escalate conversations to humans via Discord with actionable buttons.",
        default: true,
      },
      escalationTimeoutMinutes: {
        type: "number",
        title: "Escalation timeout (minutes)",
        description:
          "How long to wait for a human response before marking an escalation as timed out.",
        default: 30,
        minimum: 5,
        maximum: 1440,
      },
      maxAgentsPerThread: {
        type: "number",
        title: "Max agents per thread",
        description:
          "Maximum number of concurrent agent sessions allowed in a single Discord thread.",
        default: 5,
        minimum: 1,
        maximum: 10,
      },
      enableCustomCommands: {
        type: "boolean",
        title: "Enable custom commands (Phase 4)",
        description:
          "Allow agents to register custom slash-style commands that Discord users can invoke.",
        default: false,
      },
      enableProactiveSuggestions: {
        type: "boolean",
        title: "Enable proactive suggestions (Phase 5)",
        description:
          "Allow agents to register watch conditions that fire proactive suggestions when matched.",
        default: false,
      },
      proactiveScanIntervalMinutes: {
        type: "number",
        title: "Proactive scan interval (minutes)",
        description: "How often to check registered watches for new matches.",
        default: 15,
        minimum: 5,
        maximum: 60,
      },
      enableCommands: {
        type: "boolean",
        title: "Enable slash commands",
        description: "Allow Discord users to invoke /clip and /acp slash commands.",
        default: DEFAULT_CONFIG.enableCommands,
      },
      moderatorUserIds: {
        type: "array",
        items: { type: "string" },
        title: "Moderator Discord user IDs",
        description:
          "Discord user IDs (not usernames) allowed to run slash commands, press approval/escalation/workflow buttons, and answer escalations or issues by replying. Everyone else is refused. Empty = nobody.",
        default: DEFAULT_CONFIG.moderatorUserIds,
      },
      discordPublicKey: {
        type: "string",
        title: "Discord application public key",
        description:
          "The application's public key from the Discord Developer Portal (General Information). Used to verify the signature on every request to the interactions webhook; while it is empty, the webhook refuses everything. Not needed when interactions arrive over the gateway.",
        default: DEFAULT_CONFIG.discordPublicKey,
      },
      enableInbound: {
        type: "boolean",
        title: "Enable inbound reply routing",
        description:
          "Route Discord replies to bot notifications back to Paperclip as issue comments or escalation responses.",
        default: DEFAULT_CONFIG.enableInbound,
      },
      topicRouting: {
        type: "boolean",
        title: "Enable topic/channel routing",
        description:
          "Route notifications to specific Discord channels based on project-to-channel mappings set via /clip connect-channel.",
        default: DEFAULT_CONFIG.topicRouting,
      },
      digestMode: {
        type: "string",
        enum: ["off", "daily", "bidaily", "tridaily"],
        title: "Digest mode",
        description: "How often to send a summary digest to mapped channels.",
        default: DEFAULT_CONFIG.digestMode,
      },
      dailyDigestTime: {
        type: "string",
        title: "Daily digest time (HH:MM UTC)",
        description: "Time to send the daily digest in UTC.",
        default: DEFAULT_CONFIG.dailyDigestTime,
      },
      bidailySecondTime: {
        type: "string",
        title: "Second digest time for bidaily mode (HH:MM UTC)",
        default: DEFAULT_CONFIG.bidailySecondTime,
      },
      tridailyTimes: {
        type: "string",
        title: "Digest times for tridaily mode (comma-separated HH:MM UTC)",
        default: DEFAULT_CONFIG.tridailyTimes,
      },
      intakeForums: {
        type: "array",
        title: "Forum intake: forums",
        description:
          "Discord forum channels whose new posts become Paperclip triage tasks. Each entry needs the forum's channel ID and a kind (bug or feature). Leave empty to keep forum intake off. See the README's Forum intake section.",
        items: {
          type: "object",
          properties: {
            channelId: { type: "string", title: "Forum channel ID" },
            kind: { type: "string", enum: ["bug", "feature"], title: "Kind" },
            ownerAgent: {
              type: "string",
              title: "Owner agent",
              description: "Agent ID, name or URL key that triages this forum. Defaults to the intake owner agent below.",
            },
            projectId: {
              type: "string",
              title: "Project ID",
              description: "Project for this forum's triage tasks, and its intake tasks when no liaison replies. Defaults to the intake project below.",
            },
            liaisonAgent: {
              type: "string",
              title: "Liaison agent",
              description:
                "Agent ID, name or URL key of the only agent that may reply in this forum's threads. Defaults to the intake liaison agent below.",
            },
            publicReplyMode: {
              type: "string",
              enum: ["off", "draft", "templates", "live"],
              title: "Public replies",
              description: "Overrides the intake public-reply mode below for this forum.",
            },
          },
          required: ["channelId", "kind"],
        },
        default: [],
      },
      intakeProjectId: {
        type: "string",
        title: "Forum intake: project ID",
        description: "Paperclip project for triage tasks, and for intake tasks when no liaison replies. Intake tasks the liaison owns get no project, so no workspace. Leave empty to file without a project.",
        default: "",
      },
      intakeOwnerAgent: {
        type: "string",
        title: "Forum intake: owner agent",
        description: "Agent ID, name or URL key that intake tasks are assigned to unless a forum names its own.",
        default: INTAKE_DEFAULTS.ownerAgent,
      },
      intakeLiaisonAgent: {
        type: "string",
        title: "Forum intake: liaison agent",
        description:
          "Agent ID, name or URL key of the only agent that may reply in intake threads (with the discord_intake_reply tool), unless a forum names its own. Separate from the owner, who triages. Empty = no agent can reply.",
        default: "",
      },
      intakePublicReplyMode: {
        type: "string",
        enum: ["off", "draft", "templates", "live"],
        title: "Forum intake: public replies",
        description:
          "off: nothing reaches Discord. draft: every liaison reply and tag change waits for an approver in the staff channel. templates: the template kinds listed below send on their own from fixed slots; everything else is a draft. live: routine replies send on their own. Won't-do, apology, safety and other replies need an approver unless the setting below is off. Anything but off needs a staff channel (for drafts and sensitive-content alerts) and, if drafts can happen, approvers.",
        default: INTAKE_DEFAULTS.publicReplyMode,
      },
      intakeApproveSensitiveReplies: {
        type: "boolean",
        title: "Forum intake: approve won't-do, apology, safety and free-text replies",
        description:
          "On: these replies wait for an approver in the staff channel, whatever the mode. Off: in live mode they post on their own like every other reply, after the same outbound safety checks, so nobody approves anything and no approvers are needed. Draft and templates modes still make drafts.",
        default: INTAKE_DEFAULTS.approveSensitiveReplies,
      },
      intakeStaffChannelId: {
        type: "string",
        title: "Forum intake: staff channel ID",
        description:
          "Private Discord channel where drafts wait for approval (Send, Edit, Reject) and sensitive-content alerts go. Required unless public replies are off.",
        default: "",
      },
      intakePrivateAlertChannelId: {
        type: "string",
        title: "Forum intake: private alert channel ID",
        description: "Optional second private channel that also gets sensitive-content alerts (for example the people on safety duty).",
        default: "",
      },
      intakeDraftApproverIds: {
        type: "array",
        title: "Forum intake: draft approver Discord user IDs",
        description:
          "The only Discord user IDs whose Send, Edit and Reject clicks count on drafts. Empty = nobody can approve. Not needed in live mode with sensitive-reply approval off.",
        items: { type: "string" },
        default: [],
      },
      intakeTemplateKinds: {
        type: "array",
        title: "Forum intake: routine kinds that send on their own",
        description: `In templates mode, these kinds send without approval: missing_details as the liaison's own questions, the others from their fixed templates. Choose from: ${ROUTINE_KINDS.join(", ")}.`,
        items: { type: "string", enum: [...ROUTINE_KINDS] },
        default: [...INTAKE_DEFAULTS.templateKinds],
      },
      intakeAllowedLinkHosts: {
        type: "array",
        title: "Forum intake: link hosts the bot may link to",
        description:
          "Sites the liaison's replies may link to (https only). Every other link in anything the bot sends is refused, as are task IDs and internal links. Links to threads on this server are always allowed. The approved fixed replies need nothing here.",
        items: { type: "string" },
        default: [],
      },
      intakeTeamUserIds: {
        type: "array",
        title: "Forum intake: team user IDs",
        description:
          "Paperclip user IDs whose \"Verdict:\", \"Public reason:\" and \"Question for reporter:\" comments on a triage task count, besides the forum's owner agent. A verdict or question from one of them wakes the liaison, and status updates quote the latest public reason.",
        items: { type: "string" },
        default: [],
      },
      intakeStaffNames: {
        type: "array",
        title: "Forum intake: staff names",
        description:
          "Names a community member must not imitate (for example your own and your moderators'). Look-alikes are flagged on the task. The liaison's name and words like admin, moderator and staff are always covered.",
        items: { type: "string" },
        default: [],
      },
      intakeWakeCooldownMinutes: {
        type: "number",
        title: "Forum intake: minutes between wakes per thread",
        description: "Only the reporter and moderators wake the task's owner, at most once per thread in this many minutes.",
        default: INTAKE_DEFAULTS.wakeCooldownMinutes,
        minimum: 0,
      },
      intakeMaxWakesPerThreadPerDay: {
        type: "number",
        title: "Forum intake: wakes per thread per day",
        description: "0 means no limit.",
        default: INTAKE_DEFAULTS.maxWakesPerThreadPerDay,
        minimum: 0,
      },
      intakeArchiveAfterDays: {
        type: "number",
        title: "Forum intake: archive finished threads after days",
        description:
          "A thread tagged Fixed, Won't do or Duplicate with no new message for this many days is archived, not locked: any reply reopens it. Needs the server ID (defaultGuildId). 0 turns archiving off.",
        default: INTAKE_DEFAULTS.archiveAfterDays,
        minimum: 0,
      },
      intakeMaxBotMessagesPerChannelPerHour: {
        type: "number",
        title: "Forum intake: bot messages per channel per hour",
        description: "Applies to threads and the staff channel alike (safety alerts are exempt). 0 means no limit.",
        default: INTAKE_DEFAULTS.maxBotMessagesPerChannelPerHour,
        minimum: 0,
      },
      intakeMaxBotMessagesPerHour: {
        type: "number",
        title: "Forum intake: bot messages per hour",
        description: "Across every channel. 0 means no limit.",
        default: INTAKE_DEFAULTS.maxBotMessagesPerHour,
        minimum: 0,
      },
      intakeMaxBotRepliesInARow: {
        type: "number",
        title: "Forum intake: bot replies in a row",
        description: "Bot posts in one thread with no human message in between, before it stops. 0 means no limit.",
        default: INTAKE_DEFAULTS.maxBotRepliesInARow,
        minimum: 0,
      },
      intakeTags: {
        type: "array",
        title: "Forum intake: tags",
        description:
          "Forum tag names the liaison agent may set on a thread with discord_intake_reply. Task status never changes tags. The plugin only swaps these tags on a thread; tags the reporter picked stay.",
        items: { type: "string", maxLength: 20 },
        default: [...INTAKE_DEFAULTS.tags],
      },
      intakeCreateMissingTags: {
        type: "boolean",
        title: "Forum intake: create missing tags",
        description:
          "Create any of the intake tags the forum lacks. Needs the Manage Channels permission; turn off to manage the tags yourself.",
        default: true,
      },
      intakeMaxPostsPerUserPerHour: {
        type: "number",
        title: "Forum intake: posts per user per hour",
        description: "New posts one person can turn into tasks per hour. 0 means no limit.",
        default: INTAKE_DEFAULTS.maxPostsPerUserPerHour,
        minimum: 0,
      },
      intakeMaxRepliesPerUserPerHour: {
        type: "number",
        title: "Forum intake: replies per user per hour",
        description: "Thread replies from one person recorded as comments per hour. 0 means no limit.",
        default: INTAKE_DEFAULTS.maxRepliesPerUserPerHour,
        minimum: 0,
      },
    },
    required: ["discordBotTokenRef", "defaultChannelId"],
  },
  jobs: [
    {
      jobKey: "discord-intelligence-scan",
      displayName: "Discord Intelligence Scan",
      description:
        "Periodically scan configured Discord channels for community signals.",
      schedule: "0 */6 * * *",
    },
    {
      jobKey: "check-escalation-timeouts",
      displayName: "Escalation Timeout Check",
      description:
        "Periodically check for escalations that have exceeded the configured timeout.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "check-watches",
      displayName: "Proactive Watch Check",
      description:
        "Periodically evaluate registered watch conditions and post proactive suggestions.",
      schedule: "*/15 * * * *",
    },
    {
      jobKey: "check-budget-thresholds",
      displayName: "Budget Threshold Check",
      description:
        "Periodically check agent budgets and alert when crossing the 80% usage threshold.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "discord-daily-digest",
      displayName: "Discord Daily Digest",
      description:
        "Hourly job that checks if the current UTC hour matches configured digest times and sends a summary.",
      schedule: "0 * * * *",
    },
    INTAKE_SWEEP_JOB,
  ],
  tools: [
    {
      name: "discord_signals",
      displayName: "Discord Signals",
      description:
        "Query recent community signals from Discord (feature requests, pain points, maintainer directives).",
      parametersSchema: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: ["feature_wish", "pain_point", "maintainer_directive", "sentiment"],
            description: "Filter signals by category (optional)",
          },
        },
      },
    },
    {
      name: "escalate_to_human",
      displayName: "Escalate to Human",
      description:
        "Escalate a conversation to a human operator in the configured Discord escalation channel, with interactive buttons. Fails when no escalation channel is configured.",
      parametersSchema: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Why the agent is escalating" },
          confidenceScore: { type: "number", description: "Confidence score (0-1)" },
          agentReasoning: { type: "string", description: "Internal reasoning" },
          conversationHistory: {
            type: "array",
            items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } } },
            description: "Last N messages (max 5 shown)",
          },
          suggestedReply: { type: "string", description: "Optional suggested reply" },
        },
        required: ["reason"],
      },
    },
    {
      name: "handoff_to_agent",
      displayName: "Handoff to Agent",
      description: "Hand off a conversation to another agent. Requires human approval.",
      parametersSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description: "Discord thread ID; it or its parent channel must be in this agent's agentChannelAllowlist entry",
          },
          toAgent: { type: "string", description: "Target agent name" },
          reason: { type: "string", description: "Reason for the handoff" },
          context: { type: "string", description: "Context to pass to target agent" },
        },
        required: ["threadId", "toAgent", "reason"],
      },
    },
    {
      name: "discuss_with_agent",
      displayName: "Discuss with Agent",
      description: "Start a multi-turn discussion between two agents with human checkpoints.",
      parametersSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description: "Discord thread ID; it or its parent channel must be in this agent's agentChannelAllowlist entry",
          },
          target: { type: "string", description: "Agent to discuss with" },
          topic: { type: "string", description: "Topic or question" },
          maxTurns: { type: "number", description: "Max turns (default 10, max 50)" },
          humanCheckpointInterval: { type: "number", description: "Pause every N turns (0 = none)" },
        },
        required: ["threadId", "target", "topic"],
      },
    },
    {
      name: "register_custom_command",
      displayName: "Register Custom Command",
      description: "Register a custom command that Discord users can invoke via !command.",
      parametersSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command name (without leading !)" },
          description: { type: "string", description: "Description of the command" },
          parameters: {
            type: "array",
            items: { type: "object", properties: { name: { type: "string" }, description: { type: "string" }, required: { type: "boolean" } } },
            description: "Command parameters",
          },
        },
        required: ["command", "description"],
      },
    },
    {
      name: "register_watch",
      displayName: "Register Watch",
      description: "Register a watch condition that fires proactive suggestions when matched.",
      parametersSchema: {
        type: "object",
        properties: {
          watchName: { type: "string", description: "Watch name" },
          patterns: { type: "array", items: { type: "string" }, description: "Regex patterns to match" },
          channelIds: {
            type: "array",
            items: { type: "string" },
            description: "Channel IDs to watch and post suggestions in; each must be in this agent's agentChannelAllowlist entry",
          },
          responseTemplate: { type: "string", description: "Template for the suggestion message" },
          cooldownMinutes: { type: "number", description: "Min minutes between triggers (default 60)" },
        },
        required: ["watchName", "patterns", "channelIds", "responseTemplate"],
      },
    },
    INTAKE_REPLY_TOOL,
    INTAKE_TRIAGE_TOOL,
    INTAKE_ESCALATE_TOOL,
    INTAKE_VIEW_ATTACHMENT_TOOL,
  ],
  webhooks: [
    {
      endpointKey: WEBHOOK_KEYS.discordInteractions,
      displayName: "Discord Interactions",
      description: "Receives Discord slash command and button interaction payloads.",
    },
  ],
};

export default manifest;
