import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import fullManifest from "./manifest.js";
import { COMMUNITY_BOT_PERMISSIONS, COMMUNITY_DEFAULTS, COMMUNITY_PLUGIN_ID, INTAKE_DEFAULTS } from "./constants.js";
import { COMMUNITY_REGISTRATIONS } from "./profile.js";

/**
 * Manifest of the community install: the bot that sits on a public server.
 *
 * It is a separate plugin (its own id, so it installs next to the team bot)
 * built from the same code with the `community` profile. It asks for only the
 * host capabilities forum intake needs, offers only the intake settings, and
 * declares no jobs, no webhook and only the liaison's reply and triage tools.
 */

const CAPABILITIES: PaperclipPluginManifestV1["capabilities"] = [
  "companies.read",
  "issues.read",
  "issues.create",
  "issues.update",
  "issue.comments.create",
  "issue.documents.read",
  "issue.documents.write",
  "issues.wakeup",
  "agents.read",
  "agents.pause",
  "activity.log.write",
  "events.subscribe",
  "plugin.state.read",
  "plugin.state.write",
  "http.outbound",
  "secrets.read-ref",
  "metrics.write",
  "agent.tools.register",
];

const fullSchema = fullManifest.instanceConfigSchema as {
  properties: Record<string, Record<string, unknown>>;
};

/** Settings the community install offers: the bot token, its guild, moderators and forum intake. */
const properties = Object.fromEntries(
  Object.entries(fullSchema.properties).filter(
    ([key]) =>
      key === "discordBotTokenRef" || key === "defaultGuildId" || key === "moderatorUserIds" || key.startsWith("intake"),
  ),
);
/**
 * The community bot needs only its token: every other setting says what the
 * bot does when it is left empty (src/community-setup.ts).
 */
const DESCRIPTIONS: Record<string, string> = {
  discordBotTokenRef:
    `Required. The community bot's token, stored as a secret: create it in Settings → Secrets, then pick it here. Invite the bot with the scopes bot and applications.commands and the permissions ${COMMUNITY_BOT_PERMISSIONS}. Everything else can stay empty.`,
  defaultGuildId:
    "The community server's ID. Empty = the one server the bot is in (plugin health shows an invite link when it is in none, and asks for this when it is in several). The bot registers its one slash command there, the moderators' /community (stop, resume, status, forget, release), and replaces any other commands registered earlier.",
  moderatorUserIds:
    "Discord user IDs (not usernames) of the moderators: they run /community, are marked verified in transcripts and can wake the agents working on a thread. Empty = the server owner.",
  intakeForums: `Forum channels whose new posts become Paperclip triage tasks, each with its channel ID and kind (bug or feature). Empty = the forums named "${COMMUNITY_DEFAULTS.forumNames.bug}" (bug) and "${COMMUNITY_DEFAULTS.forumNames.feature}" (feature), created when missing (needs Manage Channels and a Community server; plugin health says when that fails).`,
  intakeProjectId: "Paperclip project that intake tasks are filed in. Empty = no project.",
  intakeOwnerAgent: `Agent ID, name or URL key that intake tasks are assigned to unless a forum names its own. Empty = ${INTAKE_DEFAULTS.ownerAgent}.`,
  intakeLiaisonAgent: `Agent ID, name or URL key of the only agent that may reply in intake threads (with the discord_intake_reply tool), unless a forum names its own. Separate from the owner, who triages. Empty = ${COMMUNITY_DEFAULTS.liaisonAgent}.`,
  intakePublicReplyMode:
    "off: nothing reaches Discord. draft: every liaison reply and tag change waits for an approver in the staff channel. templates: the template kinds below send on their own from fixed slots; everything else is a draft. live: routine replies send on their own. Won't-do, apology, safety and other replies always need an approver. Empty = off. Anything but off needs a private staff channel.",
  intakeStaffChannelId: `Private channel where drafts wait for approval (Send, Edit, Reject) and sensitive-content alerts go. Empty = the text channel "${COMMUNITY_DEFAULTS.staffChannelName}", created when missing so only the bot, the moderators and the approvers can see it. A "${COMMUNITY_DEFAULTS.staffChannelName}" that @everyone can see is refused, and public replies stay off.`,
  intakePrivateAlertChannelId:
    "A second private channel that also gets sensitive-content alerts (for example the people on safety duty). Empty = alerts go to the staff channel only.",
  intakeDraftApproverIds:
    "The only Discord user IDs whose Send, Edit and Reject clicks count on drafts. Empty = the moderators.",
  intakeTemplateKinds: `In templates mode, these kinds send without approval. Defaults to ${INTAKE_DEFAULTS.templateKinds.join(", ")}; an empty list makes every reply a draft.`,
  intakeAllowedLinkHosts:
    "Sites the liaison's replies may link to (https only). Every other link in anything the bot sends is refused, as are task IDs and internal links. Links to threads on this server are always allowed. Empty = no other sites.",
  intakeStaffNames: `Names a community member must not imitate. Look-alikes are flagged on the task. The server owner's names, the liaison's name and words like admin, moderator and staff are always covered. Empty = ${COMMUNITY_DEFAULTS.staffNames.join(", ")}.`,
  intakeTags: `Forum tags the liaison may set on a thread, created on the forum when missing. Defaults to ${INTAKE_DEFAULTS.tags.join(", ")}; an empty list means it sets none.`,
};
for (const [key, description] of Object.entries(DESCRIPTIONS)) {
  properties[key] = { ...properties[key], description };
}
// The limits: empty means the default.
for (const [key, property] of Object.entries(properties)) {
  if (property.type === "number" && property.default !== undefined) {
    properties[key] = { ...property, description: `${String(property.description ?? "")} Empty = ${property.default}.`.trim() };
  }
}
properties.intakeLiaisonAgent = { ...properties.intakeLiaisonAgent, default: COMMUNITY_DEFAULTS.liaisonAgent };
properties.intakeStaffNames = { ...properties.intakeStaffNames, default: [...COMMUNITY_DEFAULTS.staffNames] };

const manifest: PaperclipPluginManifestV1 = {
  ...fullManifest,
  id: COMMUNITY_PLUGIN_ID,
  displayName: "Discord Community Bot",
  description:
    "Community-facing Discord bot for a public server: forum posts become triage tasks, and only the configured liaison agent can answer in their threads, with drafts approved by people and a moderator kill switch (/community). No other slash commands, notifications or direct messages.",
  categories: ["connector"],
  capabilities: CAPABILITIES,
  entrypoints: { worker: "./worker.js" },
  instanceConfigSchema: {
    type: "object",
    properties,
    required: ["discordBotTokenRef"],
  },
  jobs: [],
  tools: (fullManifest.tools ?? []).filter((tool) => COMMUNITY_REGISTRATIONS.tools.has(tool.name)),
  webhooks: [],
};

export default manifest;
