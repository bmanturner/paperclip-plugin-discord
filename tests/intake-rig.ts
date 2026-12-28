/**
 * A forum intake on fake Discord and a fake host, for the gate and catch-up
 * tests. Discord answers through the runtime's fetch (stub it with
 * `discord.fetch`); the host keeps state the way the real one hands it back.
 */
import { vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { ForumIntake, parseIntakeSettings } from "../src/forum-intake.js";
import { readStateLikeHost } from "./host-fidelity.js";

export const COMPANY = "11111111-1111-1111-1111-111111111111";
export const SKILLSHOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const LIAISON = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const GUILD = "100000000000000001";
export const BUG_FORUM = "200000000000000001";
export const STAFF = "600000000000000001";
export const REPORTER = { id: "300000000000000001", username: "casey", global_name: "Casey" };
export const INTAKE_ORIGIN = "plugin:paperclip-plugin-discord:forum-intake";
export const UNTRUSTED_LABEL = "bf658b12-8b0d-4a98-976c-6c312e7bda6b";

type Json = Record<string, any>;

const DISCORD_EPOCH = 1_420_070_400_000n;
let increment = 0n;

/** A snowflake for a moment: what Discord would give an object made then. */
export function snowflakeAt(ms: number): string {
  increment += 1n;
  return String(((BigInt(ms) - DISCORD_EPOCH) << 22n) | (increment & 0xfffn));
}

function respond(status: number, data: unknown): Response {
  return new Response(data === null ? null : JSON.stringify(data), { status });
}

/** Discord's REST API, as far as filing, replies and the catch-up use it. */
export class FakeDiscord {
  starters = new Map<string, Json>();
  threads = new Map<string, Json>();
  /** Messages in each thread after its starter, oldest first. */
  messages = new Map<string, Json[]>();
  posts: Array<{ channelId: string; id: string; body: Json }> = [];
  reactions: Array<{ channelId: string; messageId: string }> = [];
  /** Requests waiting on a test, by path. */
  private holds: Array<{ match: RegExp; until: Promise<void> }> = [];

  /** Make requests whose path matches wait until the returned function is called. */
  hold(match: RegExp): () => void {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    this.holds.push({ match, until });
    return () => {
      this.holds = this.holds.filter((h) => h.until !== until);
      release();
    };
  }

  fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const full = url.replace("https://discord.com/api/v10", "");
    const [path, query = ""] = full.split("?");
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Json) : {};
    for (const hold of this.holds) if (hold.match.test(path!)) await hold.until;
    let match: RegExpMatchArray | null;

    if ((match = path!.match(/^\/guilds\/(\d+)\/threads\/active$/))) {
      return respond(200, { threads: [...this.threads.values()].filter((t) => t.guild_id === match![1]), members: [] });
    }
    if ((match = path!.match(/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/[^/]+\/@me$/)) && method === "PUT") {
      this.reactions.push({ channelId: match[1]!, messageId: match[2]! });
      return respond(204, null);
    }
    if ((match = path!.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && method === "GET") {
      const starter = this.starters.get(match[2]!);
      return starter ? respond(200, starter) : respond(404, { message: "Unknown Message" });
    }
    if ((match = path!.match(/^\/channels\/(\d+)\/messages$/))) {
      const channelId = match[1]!;
      if (method === "POST") {
        const id = snowflakeAt(Date.now());
        this.posts.push({ channelId, id, body });
        return respond(200, { id });
      }
      const params = new URLSearchParams(query);
      const after = BigInt(params.get("after") ?? "0");
      const limit = Number(params.get("limit") ?? "50");
      const newer = (this.messages.get(channelId) ?? []).filter((m) => BigInt(m.id) > after).slice(0, limit);
      // Discord lists newest first.
      return respond(200, [...newer].reverse());
    }
    if ((match = path!.match(/^\/channels\/(\d+)$/))) {
      const id = match[1]!;
      if (id === BUG_FORUM) return respond(200, { id, type: 15, available_tags: [] });
      const thread = this.threads.get(id);
      if (!thread) return respond(404, { message: "Unknown Channel" });
      if (method === "PATCH") Object.assign(thread, body);
      const ids = [id, ...(this.messages.get(id) ?? []).map((m) => m.id), ...this.posts.filter((p) => p.channelId === id).map((p) => p.id)];
      const last = ids.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a));
      return respond(200, { ...thread, last_message_id: last, thread_metadata: { archived: false } });
    }
    return respond(404, { message: `unhandled ${method} ${path}` });
  });

  /** A forum post made at `at`: its thread, starter message and THREAD_CREATE payload. */
  newPost(at = Date.now(), opts: { forum?: string; title?: string; content?: string } = {}): Json {
    const id = snowflakeAt(at);
    const thread = {
      id,
      guild_id: GUILD,
      parent_id: opts.forum ?? BUG_FORUM,
      name: opts.title ?? "Crash on settings",
      owner_id: REPORTER.id,
      type: 11,
    };
    this.threads.set(id, thread);
    this.starters.set(id, {
      id,
      channel_id: id,
      content: opts.content ?? "The app crashes when I open settings.",
      author: REPORTER,
      attachments: [],
      type: 0,
    });
    return { ...thread, newly_created: true };
  }

  /** A person's message in a thread, posted at `at`: the MESSAGE_CREATE payload. */
  say(threadId: string, content: string, at = Date.now(), author: Json = REPORTER): Json {
    const message = { id: snowflakeAt(at), channel_id: threadId, content, author, attachments: [], type: 0 };
    const list = this.messages.get(threadId) ?? [];
    list.push(message);
    this.messages.set(threadId, list);
    return { ...message, guild_id: GUILD };
  }
}

/** A host with state (read back as the real host does), issues, comments, wakes and documents. */
export function buildHost() {
  const discord = new FakeDiscord();
  const state = new Map<string, unknown>();
  const issues: Json[] = [];
  const comments: Array<{ issueId: string; body: string }> = [];
  const wakes: Array<{ issueId: string; idempotencyKey: string }> = [];
  const docs = new Map<string, Json>();
  let seq = 0;
  const key = (k: Json) => `${k.scopeKind}:${k.scopeId}:${k.stateKey}`;
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    http: { fetch: vi.fn(async () => { throw new Error("Discord must not be called through the host"); }) },
    state: {
      get: vi.fn(async (k: Json) => readStateLikeHost(state.get(key(k)))),
      set: vi.fn(async (k: Json, value: unknown) => void state.set(key(k), structuredClone(value))),
      delete: vi.fn(async (k: Json) => void state.delete(key(k))),
    },
    activity: { log: vi.fn(async () => {}) },
    agents: {
      list: vi.fn(async () => [
        { id: SKILLSHOT, name: "Skillshot", urlKey: "skillshot", status: "idle" },
        { id: LIAISON, name: "Apron Card", urlKey: "apron-card", status: "idle" },
      ]),
    },
    issues: {
      create: vi.fn(async (input: Json) => {
        seq += 1;
        const issue = { ...input, id: `issue-${seq}`, identifier: `FOG-${seq}`, status: input.status ?? "todo" };
        issues.push(issue);
        return issue;
      }),
      list: vi.fn(async (input: Json) =>
        issues.filter((i) => i.originKind === input.originKind && (input.originId === undefined || i.originId === input.originId)),
      ),
      get: vi.fn(async (ref: string) => issues.find((i) => i.id === ref || i.identifier === ref) ?? null),
      update: vi.fn(async (issueId: string, patch: Json) => Object.assign(issues.find((i) => i.id === issueId) ?? {}, patch)),
      createComment: vi.fn(async (issueId: string, body: string) => {
        comments.push({ issueId, body });
        return { id: `c-${comments.length}`, issueId, body };
      }),
      requestWakeup: vi.fn(async (issueId: string, _companyId: string, options: Json) => {
        wakes.push({ issueId, idempotencyKey: options.idempotencyKey });
        return { queued: true, runId: null };
      }),
      documents: {
        get: vi.fn(async (issueId: string, k: string) => docs.get(`${issueId}/${k}`) ?? null),
        list: vi.fn(async (issueId: string) => [...docs.values()].filter((d) => d.issueId === issueId)),
        upsert: vi.fn(async (input: Json) => {
          const doc = { issueId: input.issueId, key: input.key, title: input.title, body: input.body };
          docs.set(`${input.issueId}/${input.key}`, doc);
          return doc;
        }),
        delete: vi.fn(async (issueId: string, k: string) => void docs.delete(`${issueId}/${k}`)),
      },
    },
  };
  return {
    ctx,
    discord,
    issues,
    comments,
    wakes,
    /** The stored transcript document of a task. */
    transcript: (issueId: string) => (docs.get(`${issueId}/discord-thread`)?.body as string | undefined) ?? null,
  };
}
export type Host = ReturnType<typeof buildHost>;

/** The bug forum, replies live from Apron Card, wakes without a cooldown. */
export function makeIntake(ctx: PluginContext, config: Json = {}, now: () => number = Date.now): ForumIntake {
  const { settings, errors } = parseIntakeSettings({
    intakeForums: [{ channelId: BUG_FORUM, kind: "bug" }],
    intakeLiaisonAgent: "Apron Card",
    intakePublicReplyMode: "live",
    intakeStaffChannelId: STAFF,
    intakeDraftApproverIds: ["700000000000000001"],
    intakeWakeCooldownMinutes: 0,
    ...config,
  });
  if (errors.length || !settings) throw new Error(errors.join("; "));
  return new ForumIntake({
    ctx,
    companyId: COMPANY,
    pluginId: "paperclip-plugin-discord",
    token: "bot-token",
    settings,
    killSwitch: null,
    issuePrefix: "FOG",
    internalHosts: ["paperclip.example.com"],
    guildId: GUILD,
    untrustedInputLabel: async () => UNTRUSTED_LABEL,
    now,
    sleep: async () => {},
  });
}
