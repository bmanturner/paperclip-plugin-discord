import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import fullManifest from "./manifest.js";
import { COMMUNITY_PLUGIN_ID } from "./constants.js";
import { COMMUNITY_REGISTRATIONS } from "./profile.js";

/**
 * Manifest of the community install: the bot that sits on a public server.
 *
 * It is a separate plugin (its own id, so it installs next to the team bot)
 * built from the same code with the `community` profile. It asks for only the
 * host capabilities forum intake needs, offers only the intake settings, and
 * declares no webhook, only the intake sweep job and only the liaison's reply,
 * triage, escalate and view-attachment tools.
 */

const CAPABILITIES: PaperclipPluginManifestV1["capabilities"] = [
  "companies.read",
  "issues.read",
  "issues.create",
  "issues.update",
  "issue.comments.read",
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
  "jobs.schedule",
  "database.namespace.read",
  "database.namespace.migrate",
];

const fullSchema = fullManifest.instanceConfigSchema as {
  properties: Record<string, Record<string, unknown>>;
};

/** Settings the community install offers: the bot token, its guild, moderators and forum intake. */
const properties = Object.fromEntries(
  Object.entries(fullSchema.properties).filter(
    ([key]) =>
      key === "discordBotTokenRef" ||
      key === "defaultGuildId" ||
      key === "moderatorUserIds" ||
      key === "alertOnModelMismatch" ||
      key.startsWith("intake"),
  ),
);
properties.defaultGuildId = {
  ...properties.defaultGuildId,
  description:
    "The community server's ID. The bot registers its one slash command there, the moderators' /community (stop, resume, status, forget, release), and replaces any other commands registered earlier.",
};

const manifest: PaperclipPluginManifestV1 = {
  ...fullManifest,
  id: COMMUNITY_PLUGIN_ID,
  displayName: "Discord Community Bot",
  description:
    "Community-facing Discord bot for a public server: forum posts become triage tasks, and only the configured liaison agent can answer in their threads, with drafts approved by people and a moderator kill switch (/community). It also files a Paperclip task when an agent runs on a model other than its pinned one. No other slash commands, Discord notifications or direct messages.",
  categories: ["connector"],
  capabilities: CAPABILITIES,
  entrypoints: { worker: "./worker.js" },
  instanceConfigSchema: {
    type: "object",
    properties,
    required: ["discordBotTokenRef"],
  },
  jobs: (fullManifest.jobs ?? []).filter((job) => COMMUNITY_REGISTRATIONS.jobs.has(job.jobKey)),
  tools: (fullManifest.tools ?? []).filter((tool) => COMMUNITY_REGISTRATIONS.tools.has(tool.name)),
  webhooks: [],
};

export default manifest;
