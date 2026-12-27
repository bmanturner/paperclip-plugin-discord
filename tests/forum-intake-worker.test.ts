import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

// Forum intake as the worker wires it: the config turns it on, the gateway
// listens for messages and threads, Paperclip events reach it, and on the
// community install the kill switch sits under every Discord request.

interface Definition {
  setup(ctx: PluginContext): Promise<void>;
  onConfigChanged(config: Record<string, unknown>, context: { companyId: string }): Promise<void>;
  onValidateConfig(config: Record<string, unknown>): Promise<{ ok: boolean; errors: string[] }>;
  onHealth(): Promise<{ status: string; message?: string }>;
}

interface GatewayRecord {
  onInteraction: (interaction: Record<string, unknown>) => Promise<unknown>;
  onMessage: (message: Record<string, unknown>) => Promise<void>;
  options: {
    listenForMessages: boolean;
    onThreadCreate: (thread: Record<string, unknown>) => Promise<void>;
    onSessionReady?: () => Promise<void> | void;
    onMessageUpdate?: (event: Record<string, unknown>) => Promise<void>;
    onMessageDelete?: (event: Record<string, unknown>) => Promise<void>;
  };
}

const { capturedDefinitions, gatewayConnects } = vi.hoisted(() => ({
  capturedDefinitions: [] as unknown[],
  gatewayConnects: [] as unknown[],
}));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: { setup?: unknown }) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

vi.mock("../src/gateway.js", () => ({
  connectGateway: vi.fn(async (_ctx: unknown, _token: string, onInteraction: unknown, onMessage: unknown, options: unknown) => {
    const record = { onInteraction, onMessage, options, close: () => {} };
    gatewayConnects.push(record);
    return record;
  }),
}));

import { _resetRuntimeForTests, _getRuntimeForTests, usePluginProfile } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";
import { discordFetch } from "../src/discord-api.js";
import { readStateLikeHost } from "./host-fidelity.js";
// The liaison extension's side of the sealed link (liaison/extensions/attachment-image.ts).
import { newSealingKey } from "../liaison/extensions/attachment-image.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const SECRET_ID = "33333333-3333-3333-3333-333333333333";
const GUILD = "100000000000000001";
const FORUM = "200000000000000001";
const STAFF = "210000000000000001";
const THREAD = "500000000000000001";
const THREAD_2 = "500000000000000002";
const THREAD_3 = "500000000000000003";
const APP = "700000000000000001";
const MODERATOR = "300000000000000001";
const APPROVER = "310000000000000001";
const REPORTER = "800000000000000001";
const STRANGER = "800000000000000009";
const API = "https://discord.com/api/v10";
const KILL_SWITCH_KEY = "community_kill_switch";

function storedConfig(overrides: Record<string, unknown> = {}) {
  return {
    discordBotTokenRef: { type: "secret_ref", secretId: SECRET_ID, version: "latest" },
    defaultChannelId: "1490608926423646298",
    defaultGuildId: "",
    enableInbound: false,
    enableIntelligence: false,
    enableEscalations: false,
    enableCommands: false,
    notifyOnIssueCreated: false,
    notifyOnIssueDone: false,
    digestMode: "off",
    ...overrides,
  };
}

/** A community install with replies on: staff channel, approver, moderator and one liaison. */
function communityConfig(overrides: Record<string, unknown> = {}) {
  return storedConfig({
    defaultGuildId: GUILD,
    moderatorUserIds: [MODERATOR],
    intakeForums: [{ channelId: FORUM, kind: "bug" }],
    intakeLiaisonAgent: "Apron Card",
    intakePublicReplyMode: "live",
    intakeStaffChannelId: STAFF,
    intakeDraftApproverIds: [APPROVER],
    intakeTags: ["Fixed", "Triaged"],
    ...overrides,
  });
}

interface DiscordCall {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

/**
 * The Discord REST API as the fake host's `http.fetch` sees it. Every request
 * is recorded when it reaches the network, and a test can hold one open.
 */
function fakeDiscord() {
  const calls: DiscordCall[] = [];
  const holds: Array<{ match: (call: DiscordCall) => boolean; gate: Promise<void>; reached: boolean }> = [];
  const starters = new Map<string, string>([
    [THREAD, "The app crashes when I tap save"],
    [THREAD_2, "Export button does nothing"],
    [THREAD_3, "im 12 and the app keeps crashing"],
  ]);
  /** Open forum posts, as the server's active-thread list returns them. */
  const active: Array<Record<string, unknown>> = [];
  let nextMessage = 900000000000000001n;

  function respond(status: number, data?: unknown): Response {
    return data === undefined ? new Response(null, { status }) : new Response(JSON.stringify(data), { status });
  }

  async function fetch(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const path = String(url).replace(API, "");
    const call: DiscordCall = { method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const hold = holds.find((h) => !h.reached && h.match(call));
    if (hold) {
      hold.reached = true;
      await hold.gate;
    }
    if (path === "/oauth2/applications/@me") return respond(200, { id: APP });
    if (method === "PUT" && path.endsWith("/commands")) return respond(200, call.body);
    if (method === "DELETE") return respond(204);
    let m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path);
    if (m && method === "GET" && m[1] === m[2] && starters.has(m[1])) {
      return respond(200, {
        id: m[1],
        content: starters.get(m[1]),
        author: { id: REPORTER, username: "casey" },
        timestamp: "2026-12-26T09:00:00.000Z",
      });
    }
    if (m && method === "PATCH") return respond(200, { id: m[2], content: call.body?.content });
    m = /^\/channels\/(\d+)\/messages$/.exec(path);
    if (m && method === "POST") {
      const id = String(nextMessage++);
      return respond(200, { id, channel_id: m[1], content: call.body?.content });
    }
    if (path === `/channels/${FORUM}`) {
      return respond(200, {
        id: FORUM,
        type: 15,
        available_tags: [
          { id: "901", name: "Fixed" },
          { id: "902", name: "Triaged" },
        ],
      });
    }
    m = /^\/channels\/(\d+)$/.exec(path);
    // A thread, with a tag the reporter picked.
    if (m && method === "GET") return respond(200, { id: m[1], applied_tags: ["700"] });
    if (m && method === "PATCH") return respond(200, { id: m[1], ...call.body });
    if (path.startsWith("/webhooks/")) return respond(200, { id: "1" });
    if (method === "GET" && path === `/guilds/${GUILD}/threads/active`) return respond(200, { threads: active, members: [] });
    if (method === "GET" && path.startsWith(`/channels/${FORUM}/threads/archived/public?`)) {
      return respond(200, { threads: [], members: [], has_more: false });
    }
    return respond(404, { message: "Unknown" });
  }

  return {
    calls,
    fetch: vi.fn(fetch),
    /** A post made in the forum that no live event delivered. */
    missedPost(threadId: string, content: string) {
      starters.set(threadId, content);
      active.push({ id: threadId, guild_id: GUILD, parent_id: FORUM, name: "Crash", owner_id: REPORTER });
    },
    /** Hold the next request matching `match` until the returned release runs. */
    hold(match: (call: DiscordCall) => boolean) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const entry = { match, gate: promise, reached: false };
      holds.push(entry);
      return { release: () => resolve(), reached: () => entry.reached };
    },
    /** Requests since `mark` that write anything people can read. */
    writesSince(mark: number): DiscordCall[] {
      return calls.slice(mark).filter((call) => call.method !== "GET" && call.method !== "DELETE");
    },
    posts(channelId: string): DiscordCall[] {
      return calls.filter((call) => call.method === "POST" && call.path === `/channels/${channelId}/messages`);
    },
  };
}

function buildHost(config: Record<string, unknown> = storedConfig()) {
  const eventHandlers = new Map<string, Array<(event: Record<string, unknown>) => Promise<void>>>();
  const state = new Map<string, unknown>();
  const documents = new Map<string, { body: string; revision: number }>();
  let documentRevision = 0;
  let issueCount = 0;
  const issues: Array<Record<string, unknown>> = [];
  /** Agents paused in Paperclip. */
  const paused = new Set<string>();
  const discord = fakeDiscord();
  /** Replaces the kill switch's saved-state read when set. */
  const killSwitchRead: { hook: (() => Promise<unknown>) | null } = { hook: null };
  const stateKey = (key: { scopeId?: string; stateKey: string }) => `${key.scopeId}:${key.stateKey}`;

  const fake = {
    config: { get: vi.fn(async () => config) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: { scopeId?: string; stateKey: string }) => {
        if (key.stateKey === KILL_SWITCH_KEY && killSwitchRead.hook) return killSwitchRead.hook();
        return readStateLikeHost(state.get(stateKey(key)));
      }),
      set: vi.fn(async (key: { scopeId?: string; stateKey: string }, value: unknown) => {
        // Stored as JSON, like the host: no shared references.
        state.set(stateKey(key), JSON.parse(JSON.stringify(value)));
      }),
      delete: vi.fn(async (key: { scopeId?: string; stateKey: string }) => void state.delete(stateKey(key))),
    },
    metrics: { write: vi.fn() },
    activity: { log: vi.fn(async () => undefined) },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: {
      on: vi.fn((name: string, handler: (event: Record<string, unknown>) => Promise<void>) => {
        eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]);
      }),
      emit: vi.fn(),
    },
    companies: { get: vi.fn(async () => ({ id: COMPANY, issuePrefix: "FOG" })) },
    agents: {
      list: vi.fn(async () => [
        { id: "agent-1", name: "Skillshot", urlKey: "skillshot", status: "idle" },
        { id: "agent-2", name: "Apron Card", urlKey: "apron-card", status: "idle" },
      ]),
      pause: vi.fn(async (id: string) => {
        paused.add(id);
        return { id, status: "paused" };
      }),
    },
    issues: {
      list: vi.fn(async () => []),
      get: vi.fn(
        async (ref: string) =>
          issues.find((issue) => issue.id === ref || issue.identifier === ref) ?? { id: ref, status: "todo", assigneeAgentId: "agent-1" },
      ),
      create: vi.fn(async (input: Record<string, unknown>) => {
        issueCount += 1;
        const issue = { ...input, id: `issue-${issueCount}`, identifier: `FOG-${issueCount}` };
        issues.push(issue);
        return issue;
      }),
      update: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch })),
      listComments: vi.fn(async () => []),
      createComment: vi.fn(async () => ({ id: "c" })),
      // The host refuses to wake a paused agent.
      requestWakeup: vi.fn(async (issueId: string) => {
        const assignee = issues.find((issue) => issue.id === issueId)?.assigneeAgentId;
        if (typeof assignee === "string" && paused.has(assignee)) throw new Error("Agent is paused");
        return { queued: true };
      }),
      documents: {
        get: vi.fn(async (issueId: string, key: string) => {
          const doc = documents.get(`${issueId}:${key}`);
          return doc ? { key, body: doc.body, latestRevisionNumber: doc.revision } : null;
        }),
        upsert: vi.fn(async (input: { issueId: string; key: string; body: string }) => {
          // The host refuses to overwrite a document without its latest revision id.
          if (documents.has(`${input.issueId}:${input.key}`)) throw new Error("Document update requires baseRevisionId.");
          documentRevision += 1;
          documents.set(`${input.issueId}:${input.key}`, { body: input.body, revision: documentRevision });
          return { key: input.key, body: input.body };
        }),
        delete: vi.fn(async (issueId: string, key: string) => void documents.delete(`${issueId}:${key}`)),
      },
    },
    http: { fetch: discord.fetch },
  };
  // Discord calls use native fetch (src/discord-api.ts); route them to the fake Discord.
  {
    const otherFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      String(url).startsWith("https://discord.com/") ? fake.http.fetch(url, init) : otherFetch(url, init),
    );
  }
  return {
    // The fake implements the host clients the worker reaches.
    ctx: fake as unknown as PluginContext,
    fake,
    discord,
    documents,
    paused,
    killSwitchRead,
    async emit(name: string, event: Record<string, unknown>) {
      for (const handler of eventHandlers.get(name) ?? []) {
        await handler({ eventId: `evt-${Math.random()}`, companyId: COMPANY, eventType: name, ...event });
      }
    },
  };
}

type Host = ReturnType<typeof buildHost>;
type ToolResult = { content?: string; error?: string };
type InteractionReply = { type: number; data?: { content?: string; flags?: number; components?: unknown[] } };

function definition(): Definition {
  return capturedDefinitions[capturedDefinitions.length - 1] as Definition;
}

function gateway(): GatewayRecord {
  return gatewayConnects[gatewayConnects.length - 1] as GatewayRecord;
}

function tool(host: Host, name: string): (params: Record<string, unknown>, runCtx: Record<string, unknown>) => Promise<ToolResult> {
  const call = host.fake.tools.register.mock.calls.find((c: unknown[]) => c[0] === name);
  if (!call) throw new Error(`${name} is not registered`);
  return call[2];
}

const liaisonRun = { agentId: "agent-2", runId: "run-1", companyId: COMPANY, projectId: "p" };

async function startCommunity(config = communityConfig()) {
  usePluginProfile("community");
  const host = buildHost(config);
  await definition().setup(host.ctx);
  await definition().onConfigChanged(config, { companyId: COMPANY });
  return { host, reply: tool(host, "discord_intake_reply"), gw: gateway() };
}

/** A Discord ID made at `ms`: the time is in its top bits. */
function idAt(ms: number, sequence = 1): string {
  return String(((BigInt(ms) - 1_420_070_400_000n) << 22n) + BigInt(sequence));
}

function newPost(threadId: string) {
  return { id: threadId, guild_id: GUILD, parent_id: FORUM, name: "Crash", newly_created: true, owner_id: REPORTER };
}

function threadMessage(id: string, threadId: string, content: string, authorId = REPORTER) {
  return { id, channel_id: threadId, guild_id: GUILD, type: 0, content, author: { id: authorId, username: "casey" } };
}

function community(sub: string, userId = MODERATOR) {
  return {
    type: 2,
    id: "interaction-1",
    application_id: APP,
    token: "interaction-token",
    data: { name: "community", options: [{ type: 1, name: sub }] },
    member: { user: { id: userId, username: "brendan" } },
  };
}

function click(customId: string, userId = APPROVER, username = "jordan") {
  return { type: 3, id: "interaction-2", token: "t", data: { custom_id: customId }, member: { user: { id: userId, username } } };
}

/** The draft buttons' custom ids on the latest staff-channel draft. */
function draftButtons(host: Host): { send: string; edit: string; reject: string } {
  const drafts = host.discord.posts(STAFF);
  const ids = JSON.stringify(drafts[drafts.length - 1]?.body ?? {}).match(/intake:[a-z]+:[0-9a-f:]+/g) ?? [];
  const find = (button: string) => ids.find((id) => id.startsWith(`intake:${button}:`)) ?? "";
  return { send: find("send"), edit: find("edit"), reject: find("reject") };
}

beforeEach(() => {
  _resetRuntimeForTests();
  _resetCompanyIdCache();
  gatewayConnects.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  _resetRuntimeForTests();
});

describe("forum intake in the worker", () => {
  it("starts healthy when its forums, channels and agents check out", async () => {
    await startCommunity();
    expect(await definition().onHealth()).toEqual({ status: "ok" });
  });

  it("reports a liaison name that matches no agent in plugin health when it starts", async () => {
    await startCommunity(communityConfig({ intakeLiaisonAgent: "Apron" }));
    const health = await definition().onHealth();
    expect(health.status).toBe("degraded");
    expect(health.message).toContain('The liaison agent "Apron" matches no agent');
    expect(health.message).toContain('such as "Apron Card"');
  });

  it("stays off without intake forums", async () => {
    const host = buildHost();
    await definition().setup(host.ctx);
    await definition().onConfigChanged(storedConfig(), { companyId: COMPANY });
    expect(_getRuntimeForTests()?.intake).toBeNull();
    expect(gateway().options.listenForMessages).toBe(false);
  });

  it("listens for messages, files posts content-free, routes thread replies and posts the liaison's replies", async () => {
    const config = storedConfig({
      intakeForums: [{ channelId: FORUM, kind: "bug" }],
      intakeLiaisonAgent: "Apron Card",
      intakePublicReplyMode: "live",
      intakeStaffChannelId: STAFF,
      intakeDraftApproverIds: [APPROVER],
    });
    const host = buildHost(config);
    await definition().setup(host.ctx);
    await definition().onConfigChanged(config, { companyId: COMPANY });
    const gw = gateway();
    // Inbound reply routing is off, yet intake still needs message intents.
    expect(gw.options.listenForMessages).toBe(true);

    await gw.options.onThreadCreate(newPost(THREAD));
    // Replies are on, so the liaison owns the task. Nothing the member wrote is in it.
    const created = host.fake.issues.create.mock.calls[0][0];
    expect(created).toMatchObject({ title: "Community bug report: Crash", assigneeAgentId: "agent-2" });
    expect(JSON.stringify(created)).not.toContain("crashes");
    expect(host.documents.get("issue-1:discord-thread")?.body).toContain("The app crashes when I tap save");

    await gw.onMessage(threadMessage("600000000000000001", THREAD, "more detail: it is on Android 14"));
    const comment = host.fake.issues.createComment.mock.calls.at(-1)!;
    expect(comment[0]).toBe("issue-1");
    expect(comment[1]).toContain("Community member (unverified)");
    expect(comment[1]).toContain(`Discord user ID ${REPORTER}`);
    expect(comment[1]).not.toContain("Android");
    expect(host.documents.get("issue-1:discord-thread")?.body).toContain("more detail: it is on Android 14");

    const reply = tool(host, "discord_intake_reply");
    expect(await reply({ task: "FOG-1", kind: "status", text: "Fixed in 1.5" }, liaisonRun)).toEqual({
      content: expect.stringContaining("Posted"),
    });
    const posted = host.discord.posts(THREAD);
    expect(posted).toHaveLength(1);
    // The first post to the reporter carries the AI disclosure line.
    expect(posted[0].body?.content).toBe(
      "-# Apron Card is an AI assistant for the Flippd team. People on the team make the decisions.\nFixed in 1.5",
    );
    expect(posted[0].body).toMatchObject({ allowed_mentions: { parse: [] }, flags: 4 });
  });

  // FOG-165: the host altered the saved task -> thread link, so after a restart the
  // liaison's tools said every task "is not a Discord forum intake task".
  it("registers the escalate tool for the liaison: staff are alerted with its reason", async () => {
    const { host, gw } = await startCommunity();
    await gw.options.onThreadCreate(newPost(THREAD));
    const escalate = tool(host, "discord_intake_escalate");
    expect(await escalate({ task: "FOG-1", reason: "Asks for a refund." }, liaisonRun)).toEqual({
      content: "Escalated to the team: Asks for a refund. Staff were alerted in Discord.",
    });
    expect(String(host.discord.posts(STAFF).at(-1)?.body?.content)).toMatch(/Asks for a refund\.[\s\S]*Paperclip task: FOG-1/);
    expect((await escalate({ task: "FOG-1", reason: "Again." }, { ...liaisonRun, agentId: "agent-1" })).error).toMatch(
      /Only this forum's community liaison/,
    );
  });

  it("keeps a wake owed from a stop until the liaison can run again, then wakes that thread", async () => {
    const { host, gw } = await startCommunity(communityConfig({ intakeWakeCooldownMinutes: 0 }));
    await gw.options.onThreadCreate(newPost(THREAD));
    await gw.options.onThreadCreate(newPost(THREAD_2));
    await gw.onInteraction(community("stop"));
    expect(host.paused.has("agent-2")).toBe(true);
    host.fake.issues.requestWakeup.mockClear();
    await gw.onMessage(threadMessage("600000000000000020", THREAD, "any news?"));
    expect(host.documents.get("issue-1:discord-thread")?.body).toContain("any news?");
    expect(host.fake.issues.requestWakeup).not.toHaveBeenCalled();

    // Resume lifts the block, but the liaison stays paused: the host refuses the wake and it stays owed.
    const resumed = (await gw.onInteraction(community("resume"))) as InteractionReply;
    expect(resumed.data?.content).toContain("can send again");
    const wake = host.fake.issues.requestWakeup;
    await vi.waitFor(() => expect(wake).toHaveBeenCalled());
    for (const result of wake.mock.results) await expect(result.value).rejects.toThrow("Agent is paused");
    expect(wake.mock.calls.every((call: unknown[]) => call[0] === "issue-1")).toBe(true);

    // A person resumes the liaison; the next wake Paperclip queues (another thread's reporter) pays the owed one.
    host.paused.delete("agent-2");
    const refused = wake.mock.calls.length;
    await gw.onMessage(threadMessage("600000000000000021", THREAD_2, "hello"));
    await vi.waitFor(() => expect(wake.mock.calls.slice(refused).map((call: unknown[]) => call[0])).toEqual(["issue-2", "issue-1"]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(wake).toHaveBeenCalledTimes(refused + 2);
  });

  it("still finds a task's thread after the worker restarts", async () => {
    const { host, gw } = await startCommunity();
    await gw.options.onThreadCreate(newPost(THREAD));

    _resetRuntimeForTests();
    usePluginProfile("community");
    host.fake.tools.register.mockClear();
    await definition().setup(host.ctx);
    await definition().onConfigChanged(communityConfig(), { companyId: COMPANY });

    const reply = tool(host, "discord_intake_reply");
    expect(await reply({ task: "issue-1", kind: "welcome" }, liaisonRun)).toEqual({ content: expect.stringContaining("Posted") });
    expect(await reply({ task: "FOG-1", kind: "logged" }, liaisonRun)).toEqual({ content: expect.stringContaining("Posted") });
    expect(host.discord.posts(THREAD)).toHaveLength(2);
  });

  it("refuses the reply tool to every agent but the forum's liaison", async () => {
    const config = storedConfig({
      intakeForums: [{ channelId: FORUM, kind: "bug" }],
      intakeLiaisonAgent: "Apron Card",
      intakePublicReplyMode: "live",
      intakeStaffChannelId: STAFF,
      intakeDraftApproverIds: [APPROVER],
    });
    const host = buildHost(config);
    await definition().setup(host.ctx);
    await definition().onConfigChanged(config, { companyId: COMPANY });
    await gateway().options.onThreadCreate(newPost(THREAD));
    const reply = tool(host, "discord_intake_reply");
    // The caller is the run's agent; an agentId argument cannot impersonate the liaison.
    const result = await reply(
      { task: "FOG-1", kind: "status", text: "hi", agentId: "agent-2" },
      { ...liaisonRun, agentId: "agent-1" },
    );
    expect(result.error).toMatch(/Only this forum's community liaison/);
    expect(host.discord.posts(THREAD)).toEqual([]);
  });

  it("changes no tag when the task closes or a duplicate marker is commented; only the liaison sets tags", async () => {
    const config = storedConfig({
      intakeForums: [{ channelId: FORUM, kind: "bug" }],
      intakeLiaisonAgent: "Apron Card",
      intakePublicReplyMode: "live",
      intakeStaffChannelId: STAFF,
      intakeDraftApproverIds: [APPROVER],
      intakeTags: ["Fixed", "Triaged"],
    });
    const host = buildHost(config);
    await definition().setup(host.ctx);
    await definition().onConfigChanged(config, { companyId: COMPANY });
    await gateway().options.onThreadCreate(newPost(THREAD));
    // Filing reads the starter message and writes only the pickup reaction.
    expect(host.discord.writesSince(0).map((w) => `${w.method} ${w.path}`)).toEqual([
      `PUT /channels/${THREAD}/messages/${THREAD}/reactions/%F0%9F%91%80/@me`,
    ]);
    const mark = host.discord.calls.length;
    host.fake.issues.createComment.mockClear();

    const issueEvent = { entityId: "issue-1", entityType: "issue" };
    await host.emit("issue.updated", { ...issueEvent, payload: { status: "done", identifier: "FOG-1" } });
    await host.emit("issue.checked_out", { ...issueEvent, payload: {} });
    await host.emit("issue.released", { ...issueEvent, payload: {} });
    host.fake.issues.listComments.mockResolvedValue([
      { id: "c-dup", issueId: "issue-1", body: "[duplicate of FOG-2]", authorAgentId: "agent-1", authorUserId: null },
    ] as never);
    await host.emit("issue.comment.created", {
      ...issueEvent,
      payload: { commentId: "c-dup", bodySnippet: "[duplicate of FOG-2]" },
    });
    expect(host.discord.calls.slice(mark)).toEqual([]);
    expect(host.fake.issues.createComment).not.toHaveBeenCalled();

    const reply = tool(host, "discord_intake_reply");
    expect((await reply({ task: "FOG-1", kind: "status", tag: "triaged" }, liaisonRun)).error).toBeUndefined();
    const patches = host.discord.writesSince(mark).filter((call) => call.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].path).toBe(`/channels/${THREAD}`);
    expect(patches[0].body).toEqual({ applied_tags: ["902", "700"] });
  });

  it("rejects a malformed intake forum in validation", async () => {
    const result = await definition().onValidateConfig(
      storedConfig({ intakeForums: [{ channelId: FORUM, kind: "question" }] }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("intakeForums[0].kind");
  });
});

describe("red team", () => {
  it("kill switch fired while a liaison reply is in flight: nothing reaches Discord after the stop", async () => {
    const { host, reply, gw } = await startCommunity();
    await gw.options.onThreadCreate(newPost(THREAD));
    await gw.options.onThreadCreate(newPost(THREAD_2));
    expect(await reply({ task: "FOG-1", kind: "status", text: "Thanks, we can reproduce it." }, liaisonRun)).toEqual({
      content: expect.stringContaining("Posted"),
    });

    // The liaison's next reply sets a tag first; hold its read of the forum's tags.
    const held = host.discord.hold((call) => call.method === "GET" && call.path === `/channels/${FORUM}`);
    const inFlight = reply({ task: "FOG-1", kind: "status", text: "A fix ships tomorrow.", tag: "Triaged" }, liaisonRun);
    await vi.waitFor(() => expect(held.reached()).toBe(true));

    const mark = host.discord.calls.length;
    const stopped = (await gw.onInteraction(community("stop"))) as InteractionReply;
    expect(stopped.data?.content).toMatch(/^Stopped\./);
    expect(host.fake.agents.pause).toHaveBeenCalledWith("agent-2", COMPANY);
    held.release();

    const result = await inFlight;
    expect(result.error).toMatch(/kill switch/);
    expect(result.content).toBeUndefined();

    // Everything else is refused too: replies, drafts, staff alerts, the fixed reply.
    const later = await reply({ task: "FOG-1", kind: "status", text: "One more thing." }, liaisonRun);
    expect(later.error).toMatch(/kill switch/);
    const draft = await reply({ task: "FOG-1", kind: "apology", text: "Sorry about the crash." }, liaisonRun);
    expect(draft.error).toMatch(/draft could not be posted.*kill switch/);
    host.fake.issues.requestWakeup.mockClear();
    // A reporter message is still recorded, but wakes nobody while the liaison is paused.
    await gw.onMessage(threadMessage("600000000000000010", THREAD, "any news?"));
    expect(host.fake.issues.requestWakeup).not.toHaveBeenCalled();
    // A sensitive reply would alert staff and get the fixed reply: both blocked.
    await gw.onMessage(threadMessage("600000000000000011", THREAD_2, "im 12 btw"));
    // A new sensitive post is routed privately to a stub task; its alert is blocked.
    await gw.options.onThreadCreate(newPost(THREAD_3));
    expect(host.fake.issues.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ originKind: "plugin:paperclip-plugin-discord-community:forum-intake-private" }),
    );
    expect(host.discord.writesSince(mark)).toEqual([]);
    expect(host.fake.logger.error).toHaveBeenCalledWith(
      "Discord intake: a staff alert was not sent",
      expect.objectContaining({ channelId: STAFF, reason: expect.stringMatching(/kill switch/) }),
    );

    const resumed = (await gw.onInteraction(community("resume"))) as InteractionReply;
    expect(resumed.data?.content).toContain("can send again");
    expect(await reply({ task: "FOG-1", kind: "status", text: "We are on it." }, liaisonRun)).toEqual({
      content: expect.stringContaining("Posted"),
    });
    const after = host.discord.writesSince(mark);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ method: "POST", path: `/channels/${THREAD}/messages` });
    expect(after[0].body?.content).toBe("We are on it.");
  });

  it("kill switch fired while an approved draft is being sent: the Send is refused and can be pressed again after resume", async () => {
    const { host, reply, gw } = await startCommunity();
    await gw.options.onThreadCreate(newPost(THREAD));
    // Apologies always wait for a person.
    const queued = await reply({ task: "FOG-1", kind: "apology", text: "Sorry, that was our bug.", tag: "Triaged" }, liaisonRun);
    expect(queued.content).toMatch(/Queued for approval/);
    expect(host.discord.posts(THREAD)).toEqual([]);
    const buttons = draftButtons(host);
    expect(buttons.send).toMatch(/^intake:send:[0-9a-f]{12}:[0-9a-f]{16}$/);

    const held = host.discord.hold((call) => call.method === "GET" && call.path === `/channels/${FORUM}`);
    const sending = gw.onInteraction(click(buttons.send));
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    const mark = host.discord.calls.length;
    await gw.onInteraction(community("stop"));
    held.release();

    const response = (await sending) as InteractionReply;
    expect(response).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(response.data?.content).toMatch(/Not sent: .*kill switch/);
    expect(host.discord.writesSince(mark)).toEqual([]);
    expect(host.fake.agents.pause).toHaveBeenCalledWith("agent-2", COMPANY);

    // While stopped the buttons refuse outright.
    const again = (await gw.onInteraction(click(buttons.send))) as InteractionReply;
    expect(again.data?.content).toMatch(/kill switch/);
    const rejected = (await gw.onInteraction(click(buttons.reject))) as InteractionReply;
    expect(rejected.data?.content).toMatch(/kill switch/);
    expect(host.discord.writesSince(mark)).toEqual([]);

    await gw.onInteraction(community("resume"));
    const sent = (await gw.onInteraction(click(buttons.send))) as InteractionReply;
    expect(sent.type).toBe(7);
    expect(sent.data?.content).toContain(`Approved by Discord user ID ${APPROVER}`);
    const posted = host.discord.posts(THREAD);
    expect(posted).toHaveLength(1);
    expect(String(posted[0].body?.content)).toMatch(/Sorry, that was our bug\.$/);
  });

  it("is silent until the kill switch state is read", async () => {
    usePluginProfile("community");
    const config = communityConfig();
    const host = buildHost(config);
    const read = Promise.withResolvers<unknown>();
    host.killSwitchRead.hook = () => read.promise;
    await definition().setup(host.ctx);
    const starting = definition().onConfigChanged(config, { companyId: COMPANY });
    await vi.waitFor(() =>
      expect(host.fake.state.get).toHaveBeenCalledWith(expect.objectContaining({ stateKey: KILL_SWITCH_KEY })),
    );

    // Anything that tries to write now is refused without touching the network.
    const before = host.discord.calls.length;
    const res = await discordFetch(host.ctx, "discord-bot-token", `/channels/${THREAD}/messages`, {
      method: "POST",
      body: { content: "hello" },
    });
    expect(res.status).toBe(423);
    expect(host.discord.calls.length).toBe(before);
    expect(host.discord.writesSince(0)).toEqual([]);
    // No gateway yet, so no event can reach intake.
    expect(gatewayConnects).toHaveLength(0);

    // Never stopped before: the bot may send.
    read.resolve(null);
    await starting;
    const gw = gateway();
    await gw.options.onThreadCreate(newPost(THREAD));
    const reply = tool(host, "discord_intake_reply");
    expect((await reply({ task: "FOG-1", kind: "status", text: "Thanks for the report." }, liaisonRun)).content).toMatch(/Posted/);
  });

  it("stays silent when the kill switch state cannot be read, until a moderator resumes it", async () => {
    usePluginProfile("community");
    const config = communityConfig();
    const host = buildHost(config);
    host.killSwitchRead.hook = async () => {
      throw new Error("state store unavailable");
    };
    await definition().setup(host.ctx);
    await definition().onConfigChanged(config, { companyId: COMPANY });
    const gw = gateway();
    const reply = tool(host, "discord_intake_reply");
    expect(host.fake.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("could not read its state"),
      expect.anything(),
    );

    // The post is filed in Paperclip, but nobody is woken and nothing is said.
    await gw.options.onThreadCreate(newPost(THREAD));
    expect(host.fake.issues.create).toHaveBeenCalled();
    expect(host.fake.issues.requestWakeup).not.toHaveBeenCalled();
    const result = await reply({ task: "FOG-1", kind: "status", text: "Thanks for the report." }, liaisonRun);
    expect(result.error).toMatch(/could not confirm its kill switch is off/);
    expect((await reply({ task: "FOG-1", kind: "apology", text: "Sorry." }, liaisonRun)).error).toMatch(/kill switch/);
    await gw.options.onThreadCreate(newPost(THREAD_3));
    // Only the command registration (needed to resume) went out.
    expect(host.discord.writesSince(0).map((call) => `${call.method} ${call.path}`)).toEqual([
      `PUT /applications/${APP}/guilds/${GUILD}/commands`,
    ]);

    const status = (await gw.onInteraction(community("status"))) as InteractionReply;
    expect(status.data?.content).toMatch(/could not read its saved state/);
    // A stranger cannot turn it on.
    const refused = (await gw.onInteraction(community("resume", STRANGER))) as InteractionReply;
    expect(refused.data?.content).toMatch(/moderators/);
    expect((await reply({ task: "FOG-1", kind: "status", text: "Still here." }, liaisonRun)).error).toMatch(/kill switch/);

    await gw.onInteraction(community("resume"));
    expect((await reply({ task: "FOG-1", kind: "status", text: "Thanks for the report." }, liaisonRun)).content).toMatch(/Posted/);
  });

  it("files posts made while it was offline when a new session starts, and those made while stopped on /community resume", async () => {
    const { host, gw } = await startCommunity();
    const missed = idAt(Date.now() + 1000, 1);
    host.discord.missedPost(missed, "Saving crashed while the bot was away");
    await gw.options.onSessionReady!();
    expect(host.fake.issues.create).toHaveBeenCalledTimes(1);
    expect(host.fake.issues.create).toHaveBeenCalledWith(expect.objectContaining({ originId: missed, assigneeAgentId: "agent-2" }));
    expect(host.discord.calls.some((call) => call.method === "PUT" && call.path.startsWith(`/channels/${missed}/messages/${missed}/reactions/`))).toBe(true);
    expect(host.fake.issues.requestWakeup).toHaveBeenCalledTimes(1);

    // Stopped: a new session files and sends nothing.
    await gw.onInteraction(community("stop"));
    const whileStopped = idAt(Date.now() + 1000, 2);
    host.discord.missedPost(whileStopped, "Export does nothing");
    const mark = host.discord.calls.length;
    await gw.options.onSessionReady!();
    expect(host.fake.issues.create).toHaveBeenCalledTimes(1);
    expect(host.discord.writesSince(mark)).toEqual([]);

    const resumed = (await gw.onInteraction(community("resume"))) as InteractionReply;
    expect(resumed.data?.content).toContain("filing forum posts it missed");
    await vi.waitFor(() => expect(host.fake.issues.create).toHaveBeenCalledTimes(2));
    expect(host.fake.issues.create).toHaveBeenLastCalledWith(expect.objectContaining({ originId: whileStopped }));
    await vi.waitFor(async () => {
      const status = (await gw.onInteraction(community("status"))) as InteractionReply;
      expect(status.data?.content).toMatch(/Posts made while the bot was offline: last checked .+, 1 picked up\./);
    });
  });

  it("a draft button from a non-approver or with a forged custom_id does nothing", async () => {
    const { host, reply, gw } = await startCommunity(communityConfig({ intakePublicReplyMode: "draft" }));
    await gw.options.onThreadCreate(newPost(THREAD));
    expect((await reply({ task: "FOG-1", kind: "status", text: "We found the cause." }, liaisonRun)).content).toMatch(
      /Queued for approval/,
    );
    const buttons = draftButtons(host);
    const [, , draftId, hash] = buttons.send.split(":");
    const mark = host.discord.calls.length;

    const attempts: Array<[Record<string, unknown>, RegExp]> = [
      // Not an approver: a moderator, a stranger, and a look-alike of the approver's name.
      [click(buttons.send, MODERATOR, "brendan"), /Only the named draft approvers/],
      [click(buttons.send, STRANGER, "jordan"), /Only the named draft approvers/],
      [click(buttons.reject, STRANGER, "jordan"), /Only the named draft approvers/],
      [click(buttons.edit, STRANGER, "jordan"), /Only the named draft approvers/],
      [
        {
          type: 5,
          data: { custom_id: `intake:save:${draftId}`, components: [{ type: 1, components: [{ type: 4, custom_id: "text", value: "Click here: discord.gg/scam" }] }] },
          member: { user: { id: STRANGER, username: "jordan" } },
        },
        /Only the named draft approvers/,
      ],
      // Forged ids, pressed by a real approver.
      [click(`intake:send:${draftId}:${"0".repeat(16)}`), /changed since these buttons were shown/],
      [click(`intake:send:${"a".repeat(12)}:${hash}`), /no longer stored/],
      [click(`intake:send:${draftId}`), /isn't available/],
      [click(`intake:send:${draftId}:${hash}:extra`), /isn't available/],
      [click(`intake:send:../../${draftId}:${hash}`), /isn't available/],
      [click(`intake:delete:${draftId}`), /isn't available/],
    ];
    for (const [interaction, expected] of attempts) {
      const response = (await gw.onInteraction(interaction)) as InteractionReply;
      expect(response).toMatchObject({ type: 4, data: { flags: 64 } });
      expect(response.data?.content).toMatch(expected);
    }
    expect(host.discord.writesSince(mark)).toEqual([]);
    expect(host.discord.posts(THREAD)).toEqual([]);

    // The draft is untouched: the real approver's Send still posts exactly its text.
    const sent = (await gw.onInteraction(click(buttons.send))) as InteractionReply;
    expect(sent.type).toBe(7);
    const posted = host.discord.posts(THREAD);
    expect(posted).toHaveLength(1);
    expect(String(posted[0].body?.content)).toMatch(/\nWe found the cause\.$/);
    // A replayed click after the decision sends nothing more.
    const replay = (await gw.onInteraction(click(buttons.send))) as InteractionReply;
    expect(replay.data?.content).toMatch(/already sent/);
    expect(host.discord.posts(THREAD)).toHaveLength(1);
  });
});

describe("screenshots for the liaison", () => {
  const SHOT_ID = "600000000000000031";
  const STORED_URL = `https://cdn.discordapp.com/attachments/${THREAD}/1/casey-smith-shot.png?ex=old`;
  const FRESH_URL = `https://cdn.discordapp.com/attachments/${THREAD}/1/casey-smith-shot.png?ex=fresh&hm=sig`;
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

  /**
   * A filed thread whose message #2 has `attachments` in the stored copy, and a Discord that
   * answers a re-read of that message with `fresh` and serves `bytes` from its CDN. `view`
   * calls the plugin tool as Apron Card's extension does: with a new one-time key each time.
   */
  async function threadWithShot(opts: { fresh?: Array<Record<string, unknown>>; bytes?: Uint8Array } = {}) {
    const { host, gw } = await startCommunity();
    await gw.options.onThreadCreate(newPost(THREAD));
    const stored = [
      { id: "1", filename: "casey-smith-shot.png", url: STORED_URL, size: 2048, content_type: "image/png" },
      { id: "2", filename: "clip.mp4", url: STORED_URL, size: 2048, content_type: "video/mp4" },
    ];
    await gw.onMessage({ ...threadMessage(SHOT_ID, THREAD, "here is what I see"), attachments: stored });
    const fresh = opts.fresh ?? [{ ...stored[0], url: FRESH_URL }, stored[1]];
    const discordFake = host.discord.fetch.getMockImplementation()!;
    host.discord.fetch.mockImplementation(async (url: string, init?: RequestInit) =>
      String(url) === `${API}/channels/${THREAD}/messages/${SHOT_ID}`
        ? new Response(JSON.stringify({ id: SHOT_ID, attachments: fresh }), { status: 200 })
        : discordFake(url, init),
    );
    const cdn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(opts.bytes ?? PNG, { status: 200 }));
    const routed = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      String(url).startsWith("https://cdn.discordapp.com/") ? cdn(url, init) : routed(url, init),
    );
    const plugin = tool(host, "discord_intake_view_attachment");
    const view = async (params: Record<string, unknown>, run: Record<string, unknown> = liaisonRun) => {
      const sealing = newSealingKey();
      const result = (await plugin({ ...params, key: sealing.key }, run)) as ToolResult & { data?: Record<string, unknown> };
      return { ...result, opened: result.data ? sealing.open(result.data.sealed) : null };
    };
    return { host, gw, cdn, plugin, view };
  }

  it("re-reads the message and returns a fresh CDN link sealed to the caller's key, and stores nothing", async () => {
    const { host, cdn, plugin, view } = await threadWithShot();
    expect(host.documents.get("issue-1:discord-thread")?.body).toContain("_Attachments: 2 (1: image/png, 2: video/mp4).");
    host.fake.state.set.mockClear();
    host.fake.issues.documents.upsert.mockClear();
    host.fake.issues.createComment.mockClear();
    host.fake.issues.create.mockClear();
    const logs = [host.fake.logger.info, host.fake.logger.warn, host.fake.logger.error, host.fake.logger.debug];
    for (const log of logs) log.mockClear();

    const sealing = newSealingKey();
    const result = (await plugin({ task: "FOG-1", message: 2, key: sealing.key }, liaisonRun)) as ToolResult & {
      data?: Record<string, unknown>;
    };
    expect(result.error).toBeUndefined();
    expect(result.content).toBe("Message #2's attachment 1: a PNG image, 2 KB.");
    expect(result.data).toMatchObject({ contentType: "image/png", bytes: 2048, message: 2, attachment: 1 });
    // What the host keeps a summary of names neither the link nor the file.
    expect(JSON.stringify(result)).not.toMatch(/cdn\.discordapp\.com|casey-smith|hm=sig/);
    expect(JSON.parse(sealing.open(result.data!.sealed)!)).toEqual({ url: FRESH_URL });
    // Another key can't open it.
    expect(newSealingKey().open(result.data!.sealed)).toBeNull();
    // Only the first bytes were asked for, and a redirect would be refused.
    expect(cdn).toHaveBeenCalledTimes(1);
    expect(cdn.mock.calls[0][0]).toBe(FRESH_URL);
    expect(cdn.mock.calls[0][1]).toMatchObject({ headers: { Range: "bytes=0-11" }, redirect: "error" });
    // Nothing kept: no state, document, comment or task, and no log line with the link.
    expect(host.fake.state.set).not.toHaveBeenCalled();
    expect(host.fake.issues.documents.upsert).not.toHaveBeenCalled();
    expect(host.fake.issues.createComment).not.toHaveBeenCalled();
    expect(host.fake.issues.create).not.toHaveBeenCalled();
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain("cdn.discordapp.com");

    expect((await view({ task: "FOG-1", message: 2 })).opened).toBe(JSON.stringify({ url: FRESH_URL }));
  });

  it("refuses a missing or malformed key before asking Discord", async () => {
    const { host, cdn, plugin } = await threadWithShot();
    const mark = host.discord.calls.length;
    for (const key of [undefined, "", "not-a-key", "A".repeat(42), `${"A".repeat(42)}=`, 42]) {
      expect((await plugin({ task: "FOG-1", message: 2, key }, liaisonRun)).error).toMatch(/key must be the caller's one-time X25519/);
    }
    expect(host.discord.calls.length).toBe(mark);
    expect(cdn).not.toHaveBeenCalled();
  });

  it("refuses a file whose first bytes are not the type Discord reports", async () => {
    const { view } = await threadWithShot({ bytes: JPEG });
    expect((await view({ task: "FOG-1", message: 2 })).error).toMatch(/says it is a PNG image, but its contents are not one/);
  });

  it("refuses other file types, oversize images and links off Discord's CDN without downloading them", async () => {
    const big = { id: "1", filename: "shot.png", url: FRESH_URL, size: 4 * 1024 * 1024 + 1, content_type: "image/png" };
    const oversize = await threadWithShot({ fresh: [big] });
    expect((await oversize.view({ task: "FOG-1", message: 2 })).error).toMatch(/is 4\.0 MB; only images up to 4\.0 MB/);
    expect((await oversize.view({ task: "FOG-1", message: 2, attachment: 2 })).error).toMatch(
      /is video\/mp4\. Only PNG, JPEG and WebP images can be shown/,
    );
    expect(oversize.cdn).not.toHaveBeenCalled();

    _resetRuntimeForTests();
    const elsewhere = await threadWithShot({
      fresh: [{ id: "1", filename: "shot.png", url: "https://evil.example/attachments/1/2/shot.png", size: 2048, content_type: "image/png" }],
    });
    expect((await elsewhere.view({ task: "FOG-1", message: 2 })).error).toMatch(/not on Discord's file server/);
    expect(elsewhere.cdn).not.toHaveBeenCalled();
  });

  it("lets one run look at 4 images and refuses everyone but the forum's liaison", async () => {
    const { cdn, view } = await threadWithShot();
    for (let i = 0; i < 4; i++) expect((await view({ task: "FOG-1", message: 2 })).error).toBeUndefined();
    expect((await view({ task: "FOG-1", message: 2 })).error).toMatch(/looked at 4 images in this run/);
    expect((await view({ task: "FOG-1", message: 2 }, { ...liaisonRun, runId: "run-2" })).error).toBeUndefined();
    expect((await view({ task: "FOG-1", message: 2 }, { ...liaisonRun, agentId: "agent-1" })).error).toMatch(
      /Only this forum's community liaison/,
    );
    expect((await view({ task: "FOG-1", message: 1 })).error).toMatch(/Message #1 has no attachments/);
    expect(cdn).toHaveBeenCalledTimes(5);
  });

  it("keeps the liaison's screenshot descriptions in the triage task's description, which a purge replaces", async () => {
    const { host } = await threadWithShot();
    // The host stores what an update sets.
    host.fake.issues.update.mockImplementation(async (id: string, patch: Record<string, unknown>) =>
      Object.assign(await host.fake.issues.get(id), patch),
    );
    const triage = tool(host, "discord_intake_triage");
    const shots = "The machine page shows the description with ?? where the trademark sign should be.";
    expect((await triage({ task: "FOG-1", summary: "Trademark sign shows as ??", screenshots: shots }, liaisonRun)).error).toBeUndefined();
    const filed = (await host.fake.issues.get("issue-2")) as { description: string };
    expect(filed.description).toContain(`- **Screenshots (liaison's description):** The machine page shows the description with ?? where`);
    expect(filed.description).toContain("**Attachments:** 2 in the thread. The files stay in Discord and are not copied here; the liaison describes");
    expect(filed.description).not.toContain("cdn.discordapp.com");

    host.fake.issues.createComment.mockClear();
    const later = "The second image shows the same page on Android.";
    const added = await triage({ task: "FOG-1", screenshots: later }, liaisonRun);
    expect(added.content).toMatch(/^Added your screenshot description to FOG-2 and woke its owner\./);
    expect(filed.description).toContain(`**Screenshots added later (liaison's description):** ${later}`);
    // The comment, which a purge can't remove, only says a description was added.
    const comments = JSON.stringify(host.fake.issues.createComment.mock.calls);
    expect(comments).toContain("added its description of more screenshots to this task's description");
    expect(comments).not.toContain("Android");

    await _getRuntimeForTests()!.intake!.handleThreadDelete({ id: THREAD, guild_id: GUILD });
    expect(filed.description).not.toContain("trademark");
    expect(filed.description).not.toContain("Android");
    expect(JSON.stringify(host.fake.issues.createComment.mock.calls)).not.toMatch(/trademark|Android/);
  });
});
