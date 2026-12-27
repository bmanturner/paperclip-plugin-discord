/**
 * The one door forum intake sends through.
 *
 * Every message the intake feature writes to Discord — liaison replies, the
 * bot's fixed notices, staff-channel drafts and alerts — passes here, in this
 * order:
 * 1. the kill switch (src/kill-switch.ts): stopped means nothing goes out;
 * 2. outbound safety (src/outbound-safety.ts): invisible and look-alike
 *    characters stripped, mentions removed, internal links and task IDs
 *    refused, link previews off;
 * 3. the send budget and loop detector: per channel and per hour caps, and no
 *    endless bot-to-bot or repeat replies;
 * 4. the audit log: every message sent, edited or deleted is recorded with its
 *    channel, kind, text hash, approver and time (never the text itself).
 * Mentions never ping (`allowed_mentions: { parse: [] }`), whatever the text.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch } from "./discord-api.js";
import type { KillSwitch } from "./kill-switch.js";
import {
  cleanOutboundText,
  OutboundLimiter,
  SUPPRESS_EMBEDS_FLAG,
  type CleanResult,
  type OutboundPolicy,
} from "./outbound-safety.js";
import { throwOnRetryableStatus, withRetry } from "./retry.js";
import { textHash } from "./text-safety.js";

export interface DiscordResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}

/** A Discord REST call that never throws: failures come back as `ok: false` and are logged. */
export async function discordRequest<T>(
  ctx: PluginContext,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<DiscordResult<T>> {
  try {
    const response = await withRetry(async () => {
      const res = await discordFetch(ctx, token, path, { method, body });
      throwOnRetryableStatus(res);
      return res;
    });
    if (!response.ok) {
      ctx.logger.warn("Discord intake: Discord API request failed", {
        method,
        path,
        status: response.status,
        body: await response.text().catch(() => ""),
      });
      return { ok: false, status: response.status, data: null };
    }
    const data = response.status === 204 ? null : ((await response.json()) as T);
    return { ok: true, status: response.status, data };
  } catch (error) {
    // A status here is Discord's own answer (429, 5xx) that retrying could not
    // get past in time; the request itself was refused, so nothing was sent.
    const status = (error as { status?: unknown } | null)?.status;
    ctx.logger.warn("Discord intake: Discord API request errored", {
      method,
      path,
      status: typeof status === "number" ? status : null,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: typeof status === "number" ? status : 0, data: null };
  }
}

export type OutboxResult = { ok: true; messageId: string; text: string; hash: string } | { ok: false; reason: string };

export interface OutboxMessage {
  channelId: string;
  text: string;
  /** Reply kind or the bot's own message kind, for the audit log. */
  kind: string;
  /** The intake task the message belongs to, for the audit log. */
  issueId?: string | null;
  threadId?: string | null;
  /** Discord user ID of the person who approved the text. */
  approverId?: string | null;
  components?: unknown[];
  /** Refuse instead of sending when cleaning would change the text (an approved draft must go out exactly). */
  exact?: boolean;
  /** Safety alerts skip the send budget. The kill switch still applies. */
  critical?: boolean;
  /**
   * A post in a staff channel. Nobody answers drafts and alerts with a message
   * there, so the in-a-row loop detector (meant for threads) does not count
   * them; the channel and hourly caps still do.
   */
  staffChannel?: boolean;
}

/** The bot's own reaction on a message, for react and unreact. */
export type ReactionMessage = Omit<OutboxMessage, "text"> & { messageId: string; emoji: string };

export interface OutboxOptions {
  ctx: PluginContext;
  companyId: string;
  token: string;
  /** Null on the team bot, which has no community kill switch. */
  killSwitch: KillSwitch | null;
  policy: OutboundPolicy;
  limiter: OutboundLimiter;
  now?: () => number;
}

export class CommunityOutbox {
  private ctx: PluginContext;
  private companyId: string;
  private token: string;
  private killSwitch: KillSwitch | null;
  private policy: OutboundPolicy;
  readonly limiter: OutboundLimiter;
  private readonly now: () => number;

  constructor(options: OutboxOptions) {
    this.ctx = options.ctx;
    this.companyId = options.companyId;
    this.token = options.token;
    this.killSwitch = options.killSwitch;
    this.policy = options.policy;
    this.limiter = options.limiter;
    this.now = options.now ?? Date.now;
  }

  reconfigure(options: Pick<OutboxOptions, "ctx" | "token" | "policy" | "killSwitch">): void {
    this.ctx = options.ctx;
    this.token = options.token;
    this.policy = options.policy;
    this.killSwitch = options.killSwitch;
  }

  /** Clean text the way a send would, without sending. */
  clean(text: string): CleanResult {
    return cleanOutboundText(text, this.policy);
  }

  /** Why nothing may be sent right now, or null. */
  blocked(): string | null {
    return this.killSwitch?.blockReason() ?? null;
  }

  async send(message: OutboxMessage): Promise<OutboxResult> {
    const prepared = this.prepare(message);
    if (!prepared.ok) return prepared;
    const result = await discordRequest<{ id: string }>(
      this.ctx,
      this.token,
      "POST",
      `/channels/${message.channelId}/messages`,
      this.payload(prepared.text, message.components),
    );
    if (!result.ok || !result.data?.id) return { ok: false, reason: refusal(result.status) };
    return this.sent("sent", message, result.data.id, prepared.text, prepared.hash);
  }

  /** Replace the text of one of the bot's own messages. */
  async edit(message: OutboxMessage & { messageId: string }): Promise<OutboxResult> {
    const prepared = this.prepare(message);
    if (!prepared.ok) return prepared;
    const result = await discordRequest<{ id: string }>(
      this.ctx,
      this.token,
      "PATCH",
      `/channels/${message.channelId}/messages/${message.messageId}`,
      this.payload(prepared.text, message.components),
    );
    if (!result.ok) return { ok: false, reason: refusal(result.status) };
    return this.sent("edited", message, message.messageId, prepared.text, prepared.hash);
  }

  /** Delete one of the bot's own messages. Allowed even while the bot is stopped. */
  async remove(message: Omit<OutboxMessage, "text"> & { messageId: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const result = await discordRequest(
      this.ctx,
      this.token,
      "DELETE",
      `/channels/${message.channelId}/messages/${message.messageId}`,
    );
    // Already gone counts as done.
    if (!result.ok && result.status !== 404) return { ok: false, reason: refusal(result.status) };
    await this.audit("deleted", { ...message, text: "" }, message.messageId, null);
    return { ok: true };
  }

  /** Add the bot's own reaction to a message. Refused while the bot is stopped. Audited like a send, without text. */
  react(message: ReactionMessage): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.reaction("PUT", "reacted", message);
  }

  /**
   * Remove the bot's own reaction from a message. Unlike deleting a post, this
   * changes what the community sees, so it is refused while the bot is stopped
   * too.
   */
  unreact(message: ReactionMessage): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.reaction("DELETE", "unreacted", message);
  }

  private async reaction(
    method: "PUT" | "DELETE",
    action: "reacted" | "unreacted",
    message: ReactionMessage,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const stopped = this.blocked();
    if (stopped) return { ok: false, reason: stopped };
    const result = await discordRequest(
      this.ctx,
      this.token,
      method,
      `/channels/${message.channelId}/messages/${message.messageId}/reactions/${encodeURIComponent(message.emoji)}/@me`,
    );
    if (!result.ok) return { ok: false, reason: refusal(result.status) };
    await this.audit(action, { ...message, text: "" }, message.messageId, null);
    return { ok: true };
  }

  /**
   * Archive a thread (never lock it: anyone can still reply, which reopens it).
   * Refused while the bot is stopped; audited like a send, without text.
   */
  async archive(message: Omit<OutboxMessage, "text">): Promise<{ ok: true } | { ok: false; reason: string }> {
    const stopped = this.blocked();
    if (stopped) return { ok: false, reason: stopped };
    const result = await discordRequest(this.ctx, this.token, "PATCH", `/channels/${message.channelId}`, { archived: true });
    if (!result.ok) return { ok: false, reason: refusal(result.status) };
    await this.audit("archived", { ...message, text: "" }, message.channelId, null);
    return { ok: true };
  }

  private prepare(message: OutboxMessage): { ok: true; text: string; hash: string } | { ok: false; reason: string } {
    const stopped = this.blocked();
    if (stopped) return { ok: false, reason: stopped };
    const cleaned = this.clean(message.text);
    if (!cleaned.ok) return cleaned;
    if (message.exact && cleaned.text !== message.text) {
      return { ok: false, reason: "The approved text no longer passes the safety filter unchanged, so it was not sent. Ask for a new draft." };
    }
    const hash = textHash(cleaned.text);
    if (!message.critical) {
      const over = this.limiter.check(message.channelId, hash);
      if (over) return { ok: false, reason: over };
    }
    return { ok: true, text: cleaned.text, hash };
  }

  private payload(content: string, components?: unknown[]): Record<string, unknown> {
    return {
      content,
      // Nothing the bot says ever pings @everyone, a role or a person.
      allowed_mentions: { parse: [] },
      flags: SUPPRESS_EMBEDS_FLAG,
      ...(components ? { components } : {}),
    };
  }

  private async sent(
    action: "sent" | "edited",
    message: OutboxMessage,
    messageId: string,
    text: string,
    hash: string,
  ): Promise<OutboxResult> {
    this.limiter.record(message.channelId, hash);
    if (message.staffChannel) this.limiter.noteHumanMessage(message.channelId);
    await this.audit(action, message, messageId, hash);
    return { ok: true, messageId, text, hash };
  }

  private async audit(
    action: "sent" | "edited" | "deleted" | "reacted" | "unreacted" | "archived",
    message: OutboxMessage,
    messageId: string,
    hash: string | null,
  ): Promise<void> {
    const entry = {
      action,
      kind: message.kind,
      channelId: message.channelId,
      threadId: message.threadId ?? null,
      messageId,
      textHash: hash,
      approverDiscordUserId: message.approverId ?? null,
      at: new Date(this.now()).toISOString(),
    };
    this.ctx.logger.info(`Discord community bot ${action} a message`, entry);
    try {
      await this.ctx.activity.log({
        companyId: this.companyId,
        message: `discord.community_message.${action}`,
        ...(message.issueId ? { entityType: "issue", entityId: message.issueId } : {}),
        metadata: entry,
      });
    } catch (error) {
      this.ctx.logger.error("Discord community bot: could not write the audit log entry", {
        ...entry,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function refusal(status: number): string {
  if (status === 423) return "The community bot is stopped (kill switch). Nothing was sent to Discord.";
  if (status === 403) return "Discord refused: the bot lacks permission in that channel.";
  if (status === 404) return "Discord could not find that channel or message.";
  if (status === 429) return "Discord is rate limiting the bot right now, so nothing was sent to Discord.";
  return "Discord did not accept the message. Check the plugin logs before retrying.";
}
