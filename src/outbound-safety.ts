import { normalizeText } from "./text-safety.js";

// ---------------------------------------------------------------------------
// Outbound safety: every message the bot sends (public threads and private
// staff channels) is cleaned here, or refused with a reason the agent or a
// moderator can act on. The bot sits on a public server, so a reply must never
// ping anyone, leak internal IDs or hosts, or carry a link a member could be
// tricked by. OutboundLimiter caps how much the bot says and stops loops.
// ---------------------------------------------------------------------------

export interface OutboundPolicy {
  /** Lower-case hostnames links may point at; a subdomain of a listed host is allowed too. */
  allowedLinkHosts: readonly string[];
  /** Task identifier prefixes to refuse (e.g. ["FOG"]): "FOG-12" anywhere, any letter case. */
  taskPrefixes: readonly string[];
  /** Hostnames that are always internal (the Paperclip host, etc.); refused even if also allowed. */
  internalHosts: readonly string[];
  /** The Discord server whose thread links (https://discord.com/channels/<guildId>/<id>[/<id>]) may appear. null = no Discord links. */
  guildId: string | null;
  /** Longest text accepted after cleaning. Default 1800. */
  maxLength?: number;
  /** Channel IDs whose `<#id>` mention is kept. Every other channel, user and role mention is removed. */
  channelMentions?: readonly string[];
}

export type CleanResult = { ok: true; text: string } | { ok: false; reason: string };

/** Discord message flag that hides link previews. */
export const SUPPRESS_EMBEDS_FLAG = 4;

const DEFAULT_MAX_LENGTH = 1800;

/** User, nickname, role and channel mentions. */
const MENTION_RE = /([ \t]*)<(@[!&]?|#)(\d+)>([ \t]*)/g;
/** @everyone / @here, however many "@" lead them. */
const MASS_MENTION_RE = /@+(everyone|here)/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
/** Any "](": the join of a Markdown masked link, whatever its label or target. */
const MASKED_LINK_RE = /\]\(/;
/** A "scheme://" that is not http(s). */
const OTHER_SCHEME_RE = /([a-z][a-z0-9+.-]*):\/\//gi;
/**
 * http(s) URLs as Discord auto-links them: no whitespace or "<", and the last
 * character is not trailing punctuation. ">" ends the URL so "<url>" (already
 * wrapped) is recognised. No word boundary: Discord links "1https://..." too.
 */
const URL_RE = /https?:\/\/[^\s<>]*[^\s<>.,:;"')\]]/gi;
/** Bare names under the suffixes reserved for private networks, e.g. "paperclip.local". */
const INTERNAL_SUFFIX_RE = /(?<![\w.-])(?:[a-z0-9-]+\.)+(?:local|internal|lan|home|localhost)(?![\w-]|\.[a-z0-9])/i;
const LOCALHOST_RE = /\blocalhost\b/i;
/** Bare IPv4 addresses; only private/loopback ones or ones with a port count as internal (a 4-part version number is not an address). */
const BARE_IPV4_RE = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d{1,5})?(?![\w]|\.\d)/g;
const INTERNAL_SUFFIXES = [".local", ".internal", ".lan", ".home", ".localhost"];
const INTERNAL_PATH_RE = /\/(?:issues|agents|api)(?:\/|$)/i;
const DISCORD_HOSTS = ["discord.com", "discordapp.com"];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isHostOrSubdomain(host: string, base: string): boolean {
  return host === base || host.endsWith(`.${base}`);
}

/** Whether a URL hostname (lower case) points at a private or internal machine. */
function isInternalHost(host: string, internalHosts: readonly string[]): boolean {
  if (internalHosts.some((h) => isHostOrSubdomain(host, h))) return true;
  if (host === "localhost" || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host)) return true;
  // A single-label name ("http://paperclip:3100") only resolves on a private network.
  return !host.includes(".");
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Remove mentions until none are left but the kept channel mentions (removing
 * one can join the halves of another).
 */
function removeMentions(text: string, keptChannels: ReadonlySet<string> | null): string {
  let previous: string;
  let current = text;
  do {
    previous = current;
    current = current
      .replace(MENTION_RE, (match, before: string, sigil: string, id: string, after: string) =>
        sigil === "#" && keptChannels?.has(id) ? match : before && after ? " " : "",
      )
      .replace(MASS_MENTION_RE, "$1");
  } while (current !== previous);
  return current;
}

/** The first reason `text` must not be posted, or null. */
function refusal(text: string, policy: OutboundPolicy): string | null {
  for (const prefix of policy.taskPrefixes) {
    if (!prefix) continue;
    const match = new RegExp(`(?<![a-z0-9])${escapeRegExp(prefix)}[-\u2010-\u2015]\\d+(?![0-9])`, "i").exec(text);
    if (match) return `The reply mentions the internal task ID ${match[0]}. Remove it.`;
  }
  if (UUID_RE.test(text)) return "The reply contains an internal ID (a UUID). Remove it.";
  if (MASKED_LINK_RE.test(text)) {
    return "The reply has a link hidden behind text, like [label](link). Write the link out in full instead, or remove it.";
  }

  for (const m of text.matchAll(OTHER_SCHEME_RE)) {
    const scheme = m[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      return `The reply has a ${scheme}:// link. Only https links to allowed sites may be posted. Remove the link.`;
    }
  }

  const internalHosts = policy.internalHosts.map((h) => h.toLowerCase());
  const allowedHosts = policy.allowedLinkHosts.map((h) => h.toLowerCase());
  for (const [raw] of text.matchAll(URL_RE)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return `The reply has a link that could not be read (${raw}). Remove it.`;
    }
    const host = url.hostname.toLowerCase();
    if (isInternalHost(host, internalHosts)) {
      return `The reply links to ${host}, which is internal. Remove the link.`;
    }
    if (DISCORD_HOSTS.some((h) => isHostOrSubdomain(host, h))) {
      const guild = policy.guildId;
      const channelLink =
        guild !== null &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        new RegExp(`^/channels/${escapeRegExp(guild)}/\\d+(?:/\\d+)?/?$`).test(url.pathname);
      if (!channelLink) {
        return "The reply has a Discord link that is not a link to a thread or channel on this server. Remove the link.";
      }
      continue;
    }
    if (!allowedHosts.some((h) => isHostOrSubdomain(host, h))) {
      return `The reply links to ${host}, which is not on the list of allowed sites. Remove the link.`;
    }
    if (INTERNAL_PATH_RE.test(url.pathname) || raw.toLowerCase().includes("paperclip")) {
      return `The reply has a link that looks like it points into an internal system (${raw}). Remove the link.`;
    }
  }

  // Bare (not linked) internal names: still a leak even though Discord does not link them.
  if (LOCALHOST_RE.test(text)) return "The reply mentions localhost, which is internal. Remove it.";
  const suffixMatch = INTERNAL_SUFFIX_RE.exec(text);
  if (suffixMatch) return `The reply mentions ${suffixMatch[0]}, which is internal. Remove it.`;
  for (const host of policy.internalHosts) {
    // A single-label host ("paperclip") is an ordinary word outside a link.
    if (!host.includes(".")) continue;
    const match = new RegExp(`(?<![\\w.-])(?:[a-z0-9-]+\\.)*${escapeRegExp(host)}(?![\\w-]|\\.[a-z0-9])`, "i").exec(text);
    if (match) return `The reply mentions ${match[0]}, which is internal. Remove it.`;
  }
  for (const m of text.matchAll(BARE_IPV4_RE)) {
    const octets = m.slice(1, 5).map(Number);
    if (octets.every((o) => o <= 255) && (m[5] || isPrivateIpv4(octets))) {
      return `The reply mentions the address ${m[0]}, which is internal. Remove it.`;
    }
  }

  const maxLength = policy.maxLength ?? DEFAULT_MAX_LENGTH;
  if (text.length > maxLength) {
    return `The reply is ${text.length} characters long; the most allowed is ${maxLength}. Shorten it.`;
  }
  return null;
}

/**
 * Clean text for Discord, or refuse it. Steps, in order:
 * 1. normalizeText: invisible/bidi chars stripped, look-alikes folded.
 * 2. Mentions removed (except channel mentions in policy.channelMentions);
 *    @everyone / @here lose the "@".
 * 3. Whitespace tidied. Empty → refuse.
 * 4. Refuse task IDs, UUIDs, masked links, internal hosts and paths, links to
 *    sites not allowed (Discord only as channel links for policy.guildId), and
 *    text over maxLength (measured on the final text).
 * 5. Link previews suppressed: every bare http(s) URL wrapped in <...>.
 * Idempotent: cleaning a cleaned text returns it unchanged.
 */
export function cleanOutboundText(text: string, policy: OutboundPolicy): CleanResult {
  const keptChannels = policy.channelMentions?.length ? new Set(policy.channelMentions) : null;
  const cleaned = removeMentions(normalizeText(text), keptChannels)
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned === "") return { ok: false, reason: "The reply is empty after cleaning. Write the reply text." };

  const wrapped = cleaned.replace(URL_RE, (url, offset: number, whole: string) =>
    whole[offset - 1] === "<" && whole[offset + url.length] === ">" ? url : `<${url}>`,
  );
  const reason = refusal(wrapped, policy);
  return reason ? { ok: false, reason } : { ok: true, text: wrapped };
}

export interface OutboundLimits {
  /** Bot messages per channel (thread or staff channel) per rolling hour. 0 = no limit. */
  perChannelPerHour: number;
  /** Bot messages across all channels per rolling hour. 0 = no limit. */
  perHour: number;
  /** Bot posts in one thread with no human message in between. 0 = no limit. */
  maxInARow: number;
  /** The same text (by hash) is refused in the same channel within this window. Default 24h. */
  repeatWindowMs?: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_REPEAT_WINDOW_MS = 24 * HOUR_MS;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describeWindow(ms: number): string {
  if (ms % HOUR_MS === 0) return ms === HOUR_MS ? "hour" : `${ms / HOUR_MS} hours`;
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes === 1 ? "minute" : `${minutes} minutes`;
}

interface ChannelState {
  /** Send times in the last hour, oldest first. */
  sent: number[];
  /** Text hash -> last send time. */
  hashes: Map<string, number>;
  /**
   * Bot posts since the last human message. A run ends when its last post is
   * an hour old: the limit stops fast loops, not status updates days apart.
   */
  inARow: number;
  /** When the bot last posted here. */
  lastSentAt: number;
}

/** In-memory send budget and loop detector. A restart forgives everything. */
export class OutboundLimiter {
  private limits: OutboundLimits;
  private readonly now: () => number;
  private readonly channels = new Map<string, ChannelState>();
  /** Send times across all channels in the last hour, oldest first. */
  private readonly sent: number[] = [];
  /** When idle channels were last swept out of memory. */
  private lastSweep = 0;

  constructor(limits: OutboundLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  setLimits(limits: OutboundLimits): void {
    this.limits = limits;
  }

  /** Why a message to `channelId` with this text hash must not go out now, or null. Does not record anything. */
  check(channelId: string, hash: string): string | null {
    const now = this.now();
    this.prune(now);
    const { perChannelPerHour, perHour, maxInARow } = this.limits;
    const repeatWindow = this.limits.repeatWindowMs ?? DEFAULT_REPEAT_WINDOW_MS;
    const channel = this.channels.get(channelId);
    if (channel) this.pruneChannel(channel, now);

    const lastSame = channel?.hashes.get(hash);
    if (lastSame !== undefined && now - lastSame < repeatWindow) {
      return `The bot already sent this exact text in this channel in the last ${describeWindow(repeatWindow)}. Write something different or do not send it.`;
    }
    if (maxInARow > 0 && channel && channel.inARow >= maxInARow && now - channel.lastSentAt < HOUR_MS) {
      return `This thread has had ${plural(channel.inARow, "bot reply", "bot replies")} in a row with no answer; wait for the member to reply.`;
    }
    if (perChannelPerHour > 0 && channel && channel.sent.length >= perChannelPerHour) {
      return `The bot has sent ${plural(channel.sent.length, "message", "messages")} in this channel in the last hour.`;
    }
    if (perHour > 0 && this.sent.length >= perHour) {
      return `The bot has sent ${plural(this.sent.length, "message", "messages")} across all channels in the last hour.`;
    }
    return null;
  }

  /** Record a message the bot actually sent. */
  record(channelId: string, hash: string): void {
    const now = this.now();
    this.prune(now);
    let channel = this.channels.get(channelId);
    if (channel) {
      this.pruneChannel(channel, now);
    } else {
      channel = { sent: [], hashes: new Map(), inARow: 0, lastSentAt: now };
      this.channels.set(channelId, channel);
    }
    if (now - channel.lastSentAt >= HOUR_MS) channel.inARow = 0;
    channel.sent.push(now);
    channel.hashes.set(hash, now);
    channel.inARow += 1;
    channel.lastSentAt = now;
    this.sent.push(now);
  }

  /** A person spoke in the channel: resets its in-a-row count. */
  noteHumanMessage(channelId: string): void {
    const channel = this.channels.get(channelId);
    if (channel) channel.inARow = 0;
  }

  /**
   * Forget global sends older than the hour. Once an hour, also prune every
   * channel and drop the idle ones, so memory follows recent activity only.
   */
  private prune(now: number): void {
    while (this.sent.length > 0 && this.sent[0] <= now - HOUR_MS) this.sent.shift();
    if (now - this.lastSweep < HOUR_MS) return;
    this.lastSweep = now;
    for (const [id, channel] of this.channels) {
      this.pruneChannel(channel, now);
      const runOver = channel.inARow === 0 || now - channel.lastSentAt >= HOUR_MS;
      if (channel.sent.length === 0 && channel.hashes.size === 0 && runOver) this.channels.delete(id);
    }
  }

  /** Forget a channel's sends older than the hour and hashes older than the repeat window. */
  private pruneChannel(channel: ChannelState, now: number): void {
    const repeatWindow = this.limits.repeatWindowMs ?? DEFAULT_REPEAT_WINDOW_MS;
    while (channel.sent.length > 0 && channel.sent[0] <= now - HOUR_MS) channel.sent.shift();
    for (const [hash, at] of channel.hashes) {
      if (now - at >= repeatWindow) channel.hashes.delete(hash);
    }
  }
}
