/**
 * `/community`: the moderators' controls on the community bot.
 *
 * - stop: the kill switch. Nothing more reaches Discord and the liaison agents
 *   are paused, which cancels their in-flight runs.
 * - resume: sending is back on, and forum posts made while the bot was stopped
 *   are picked up. Paused agents stay paused until a person resumes them in
 *   Paperclip.
 * - status: whether the bot is running, what its last check for posts made
 *   while it was offline found, any setup problems found when it started, and
 *   each open forum post's status reaction.
 * - forget: a deletion request. Purges everything stored from one Discord user
 *   and reports what a read-back found.
 * - release: a privately routed thread was a false alarm; file it normally.
 *
 * Only Discord user IDs on the moderator list may use it; Discord also hides it
 * from members without Manage Messages. Every reply is visible to the
 * moderator alone and never pings anyone.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch } from "./discord-api.js";
import type { CatchUpReport, ForumIntake } from "./forum-intake.js";
import type { KillSwitch } from "./kill-switch.js";
import { POST_STATUSES } from "./post-status.js";

/** Discord's Manage Messages permission: who sees the command by default. */
const MANAGE_MESSAGES = "8192";
const SNOWFLAKE = /^\d{17,20}$/;
/** Open posts /community status lists before "…and N more", to stay inside one Discord message. */
const MAX_LISTED_POSTS = 20;

export const COMMUNITY_COMMAND = {
  name: "community",
  description: "Moderator controls for the community bot",
  default_member_permissions: MANAGE_MESSAGES,
  dm_permission: false,
  options: [
    { type: 1, name: "stop", description: "Kill switch: stop every message from the bot and pause the liaison" },
    { type: 1, name: "resume", description: "Let the bot send again (paused agents stay paused)" },
    { type: 1, name: "status", description: "Is the community bot running, and where does each open post stand?" },
    {
      type: 1,
      name: "forget",
      description: "Deletion request: purge everything stored from one member",
      options: [{ type: 6, name: "user", description: "The member whose data to purge", required: true }],
    },
    {
      type: 1,
      name: "release",
      description: "File a privately routed thread as a normal report (false alarm)",
      options: [{ type: 7, name: "thread", description: "The paused forum thread", required: true }],
    },
  ],
};

export interface CommunityCommandDeps {
  ctx: PluginContext;
  companyId: string;
  token: string;
  killSwitch: KillSwitch;
  intake: ForumIntake | null;
  moderatorIds: ReadonlySet<string>;
}

export interface CommunityInteraction {
  type: number;
  application_id?: string;
  token?: string;
  channel_id?: string;
  data?: { name?: string; options?: Array<{ name?: string; type?: number; options?: Array<{ name?: string; value?: unknown }> }> };
  member?: { user?: { id?: string } };
  user?: { id?: string };
}

function reply(content: string): unknown {
  return { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } };
}

export function isCommunityCommand(interaction: CommunityInteraction): boolean {
  return interaction.type === 2 && interaction.data?.name === COMMUNITY_COMMAND.name;
}

export async function handleCommunityCommand(deps: CommunityCommandDeps, interaction: CommunityInteraction): Promise<unknown> {
  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
  const sub = interaction.data?.options?.[0];
  if (!userId || !deps.moderatorIds.has(userId)) {
    deps.ctx.logger.warn("Community command: refused, the user is not a moderator", {
      subcommand: sub?.name ?? null,
      userId,
      moderatorCount: deps.moderatorIds.size,
    });
    return reply("Only the community bot's moderators (by Discord user ID) can use /community.");
  }
  deps.ctx.logger.info("Community command received", { subcommand: sub?.name ?? null, userId });
  const option = (name: string) => sub?.options?.find((o) => o.name === name)?.value;
  switch (sub?.name) {
    case "stop":
      return stop(deps, userId);
    case "resume": {
      const saved = await deps.killSwitch.resume(deps.ctx, deps.companyId, userId);
      if (!saved) return reply("Could not save the resume, so the bot stays stopped. Try again, and check the plugin logs.");
      // Not awaited: the moderator's answer must not wait on host calls. Neither ever rejects.
      if (deps.intake) {
        void deps.intake.wakeOwedThreads();
        void deps.intake.catchUp();
      }
      const catchingUp = deps.intake ? " It is also filing forum posts it missed while stopped or offline." : "";
      return reply(
        `The community bot can send again.${catchingUp} The liaison agent stays paused: resume it in Paperclip when you're ready, ideally one stage lower.`,
      );
    }
    case "status": {
      const change = deps.killSwitch.lastChange;
      const state = deps.killSwitch.current;
      const since = change ? ` Last changed ${change.at} by Discord user ID ${change.by}.` : "";
      const problems = deps.intake?.setupProblems ?? [];
      const setup = problems.length
        ? `\nSetup problems found when the bot started:\n${problems.map((problem) => `- ${problem}`).join("\n")}`
        : "";
      const missed = deps.intake ? catchUpStatus(deps.intake.lastCatchUp) : "";
      const posts = deps.intake ? await openPostsSummary(deps) : "";
      if (state === "running") return reply(`The community bot is running.${since}${missed}${setup}${posts}`);
      if (state === "stopped") {
        return reply(`The community bot is stopped: nothing reaches Discord.${since}${missed}${setup}${posts}`);
      }
      return reply(
        `The community bot could not read its saved state, so it stays silent. /community resume starts it.${missed}${setup}${posts}`,
      );
    }
    case "forget": {
      const target = option("user");
      if (typeof target !== "string" || !SNOWFLAKE.test(target)) return reply("Pick the member whose data to purge.");
      if (!deps.intake) return reply("Forum intake is off, so nothing is stored for anyone.");
      return defer(deps, interaction, async () => {
        const report = await deps.intake!.forgetUser(target);
        const lines = [
          `Deletion request for Discord user ID ${target}: ${report.threads} thread${report.threads === 1 ? "" : "s"} checked, ${report.threadsPurged} of their posts purged whole, ${report.messagesRemoved} other message${report.messagesRemoved === 1 ? "" : "s"} purged.`,
        ];
        lines.push(
          report.verified
            ? "Confirmed: reading everything back found no stored copy left in plugin state or task documents."
            : `Not confirmed. A read-back still found: ${report.problems.join("; ")}. Check the plugin logs and run it again.`,
        );
        lines.push(
          "Not covered here: the member's messages in Discord itself, and anything an agent copied into its own comments or run logs.",
        );
        return lines.join("\n");
      });
    }
    case "release": {
      const thread = option("thread");
      if (typeof thread !== "string" || !SNOWFLAKE.test(thread)) return reply("Pick the paused forum thread.");
      if (!deps.intake) return reply("Forum intake is off.");
      return defer(deps, interaction, () => deps.intake!.releaseThread(thread));
    }
    default:
      return reply("Unknown /community command.");
  }
}

/** The status lines about posts made while the bot was offline. */
function catchUpStatus(report: CatchUpReport | null): string {
  if (!report) return "\nPosts made while the bot was offline: not checked yet since it started.";
  const lines = [
    `Posts made while the bot was offline: last checked ${report.at}, ${report.pickedUp} picked up.`,
  ];
  if (report.waiting) {
    lines.push(
      `${report.waiting} more ${report.waiting === 1 ? "is" : "are"} waiting: the next check files ${report.waiting === 1 ? "it" : "them"}, after the bot reconnects or a moderator runs /community resume.`,
    );
  }
  if (report.problems.length) {
    lines.push(`Problems in that check:\n${report.problems.map((problem) => `- ${problem}`).join("\n")}`);
  }
  return `\n${lines.join("\n")}`;
}

/** Each open forum post with its status reaction, as thread links (which never ping). */
async function openPostsSummary(deps: CommunityCommandDeps): Promise<string> {
  let posts;
  try {
    posts = await deps.intake!.openPosts();
  } catch (error) {
    deps.ctx.logger.error("Community command: could not read the open posts", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return "\n\nCould not read the open posts' statuses; check the plugin logs.";
  }
  if (!posts.length) return "\n\nNo open forum posts are tracked.";
  const lines = posts.slice(0, MAX_LISTED_POSTS).map((post) => {
    const { emoji, label } = POST_STATUSES[post.status];
    const since = Date.parse(post.at);
    return `${emoji} ${label}: <#${post.threadId}>${Number.isNaN(since) ? "" : ` since <t:${Math.floor(since / 1000)}:R>`}`;
  });
  if (posts.length > MAX_LISTED_POSTS) lines.push(`…and ${posts.length - MAX_LISTED_POSTS} more.`);
  return `\n\nOpen forum posts (${posts.length}):\n${lines.join("\n")}`;
}

async function stop(deps: CommunityCommandDeps, userId: string): Promise<unknown> {
  // `stop` blocks sends in memory before its first await, so sends racing this
  // command are already refused. Pausing does not wait for the save.
  const [saved, paused] = await Promise.all([
    deps.killSwitch.stop(deps.ctx, deps.companyId, userId),
    pauseLiaisons(deps),
  ]);
  deps.ctx.logger.info("Community kill switch: stopped", {
    by: userId,
    saved,
    pausedAgents: paused?.agents.length ?? null,
    failedAgents: paused?.failed.length ?? null,
  });
  const lines = ["Stopped. Nothing more from the community bot reaches Discord."];
  if (!saved) lines.push("Warning: the stop could not be saved, so a plugin restart would start the bot again. Run /community stop again.");
  if (paused === null) {
    lines.push("Warning: could not look up the liaison agents to pause them. Pause them in Paperclip now to cancel their runs.");
  } else if (paused.agents.length === 0) {
    lines.push("No liaison agent is configured to pause.");
  } else if (paused.failed.length === 0) {
    lines.push(`Paused the liaison agent${paused.agents.length === 1 ? "" : "s"}, which cancels any run in progress.`);
  } else {
    lines.push("Warning: the liaison agent could not be paused. Pause it in Paperclip now to cancel its runs.");
  }
  lines.push("Next: keep the transcript, and have a person post any correction in the thread. /community resume starts the bot again.");
  return reply(lines.join("\n"));
}

/** Pause every liaison agent, which cancels their in-flight runs. Null when they could not be looked up. */
async function pauseLiaisons(deps: CommunityCommandDeps): Promise<{ agents: string[]; failed: string[] } | null> {
  if (!deps.intake) return { agents: [], failed: [] };
  let agents: string[];
  try {
    agents = await deps.intake.liaisonAgentIds();
  } catch (error) {
    deps.ctx.logger.error("Community kill switch: could not look up the liaison agents to pause", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const failed: string[] = [];
  for (const agentId of agents) {
    try {
      await deps.ctx.agents.pause(agentId, deps.companyId);
    } catch (error) {
      failed.push(agentId);
      deps.ctx.logger.error("Community kill switch: could not pause a liaison agent", {
        agentId,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { agents, failed };
}

/**
 * Discord wants an answer within 3 seconds, and a purge can take longer: answer
 * "thinking" now and edit in the result. The follow-up edits the moderator's
 * own private reply, which the kill switch allows.
 */
function defer(deps: CommunityCommandDeps, interaction: CommunityInteraction, work: () => Promise<string>): unknown {
  const appId = interaction.application_id;
  const token = interaction.token;
  if (!appId || !token) return work().then(reply);
  void (async () => {
    let content: string;
    try {
      content = await work();
    } catch (error) {
      content = `Failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    const res = await discordFetch(deps.ctx, deps.token, `/webhooks/${appId}/${token}/messages/@original`, {
      method: "PATCH",
      body: { content, allowed_mentions: { parse: [] } },
    }).catch(() => null);
    if (!res?.ok) deps.ctx.logger.warn("Community command: could not deliver the result to the moderator", { status: res?.status });
  })();
  return { type: 5, data: { flags: 64 } };
}
