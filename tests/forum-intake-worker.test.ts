import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Forum intake as the worker wires it: the config turns it on, the gateway
// listens for messages and threads, and Paperclip events reach it.

const { capturedDefinitions, gatewayConnects } = vi.hoisted(() => ({
  capturedDefinitions: [] as any[],
  gatewayConnects: [] as any[],
}));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: any) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

vi.mock("../src/gateway.js", () => ({
  connectGateway: vi.fn(async (_ctx: any, _token: string, _onInteraction: any, onMessage: any, options: any) => {
    const record = { onMessage, options, close: () => {} };
    gatewayConnects.push(record);
    return record;
  }),
}));

import { _resetRuntimeForTests, _getRuntimeForTests } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const SECRET_ID = "33333333-3333-3333-3333-333333333333";
const FORUM = "200000000000000001";
const THREAD = "500000000000000001";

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

function buildHost() {
  const eventHandlers = new Map<string, any[]>();
  const state = new Map<string, unknown>();
  const ctx = {
    config: { get: vi.fn(async () => storedConfig()) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: any) => state.get(`${key.scopeId}:${key.stateKey}`) ?? null),
      set: vi.fn(async (key: any, value: unknown) => void state.set(`${key.scopeId}:${key.stateKey}`, value)),
    },
    metrics: { write: vi.fn() },
    activity: { log: vi.fn() },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: {
      on: vi.fn((name: string, handler: any) => {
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
    },
    issues: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => ({ id: "issue-1", status: "todo", assigneeAgentId: "agent-1" })),
      create: vi.fn(async (input: any) => ({ ...input, id: "issue-1", identifier: "FOG-1" })),
      listComments: vi.fn(async () => []),
      createComment: vi.fn(async () => ({ id: "c" })),
      requestWakeup: vi.fn(async () => ({ queued: true })),
    },
    http: {
      fetch: vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () =>
          url.endsWith(`/messages/${THREAD}`)
            ? { id: THREAD, content: "it broke", author: { id: "u1", username: "casey" } }
            : url.endsWith(`/channels/${FORUM}`)
              ? { id: FORUM, available_tags: [{ id: "901", name: "Fixed" }] }
              : // The thread, with a tag the reporter picked.
                { id: THREAD, applied_tags: ["700"] },
        text: async () => "",
      })),
    },
  } as any;
  return {
    ctx,
    async emit(name: string, event: Record<string, unknown>) {
      for (const handler of eventHandlers.get(name) ?? []) {
        await handler({ eventId: `evt-${Math.random()}`, companyId: COMPANY, eventType: name, ...event });
      }
    },
  };
}

function definition(): any {
  return capturedDefinitions[capturedDefinitions.length - 1];
}

beforeEach(() => {
  _resetRuntimeForTests();
  _resetCompanyIdCache();
  gatewayConnects.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("forum intake in the worker", () => {
  it("stays off without intake forums", async () => {
    const host = buildHost();
    await definition().setup(host.ctx);
    await definition().onConfigChanged(storedConfig(), { companyId: COMPANY });
    expect(_getRuntimeForTests()?.intake).toBeNull();
    expect(gatewayConnects[0].options.listenForMessages).toBe(false);
  });

  it("listens for messages, files posts, routes thread replies and posts the liaison's replies", async () => {
    const host = buildHost();
    await definition().setup(host.ctx);
    await definition().onConfigChanged(
      storedConfig({
        intakeForums: [{ channelId: FORUM, kind: "bug" }],
        intakeLiaisonAgent: "Apron Card",
        intakePublicReplyMode: "live",
      }),
      { companyId: COMPANY },
    );
    const gateway = gatewayConnects[0];
    // Inbound reply routing is off, yet intake still needs message intents.
    expect(gateway.options.listenForMessages).toBe(true);

    await gateway.options.onThreadCreate({
      id: THREAD,
      guild_id: "100000000000000001",
      parent_id: FORUM,
      name: "Crash",
      newly_created: true,
    });
    expect(host.ctx.issues.create).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Bug: Crash", assigneeAgentId: "agent-1" }),
    );

    await gateway.onMessage({
      id: "600000000000000001",
      channel_id: THREAD,
      guild_id: "100000000000000001",
      type: 0,
      content: "more detail",
      author: { id: "u1", username: "casey" },
    });
    expect(host.ctx.issues.createComment).toHaveBeenCalledWith("issue-1", expect.stringContaining("more detail"), COMPANY);

    const reply = host.ctx.tools.register.mock.calls.find((call: any[]) => call[0] === "discord_intake_reply")![2];
    const runCtx = { agentId: "agent-2", runId: "run-1", companyId: COMPANY, projectId: "p" };
    expect(await reply({ task: "FOG-1", text: "Fixed in 1.5" }, runCtx)).toEqual({
      content: expect.stringContaining("Posted"),
    });
    const posted = host.ctx.http.fetch.mock.calls.find(
      ([url, init]: any[]) => String(url).endsWith(`/channels/${THREAD}/messages`) && init?.method === "POST",
    );
    expect(JSON.parse(posted[1].body).content).toBe("Fixed in 1.5");
  });

  it("changes no tag when the task closes or a duplicate marker is commented; only the liaison sets tags", async () => {
    const host = buildHost();
    await definition().setup(host.ctx);
    await definition().onConfigChanged(
      storedConfig({
        intakeForums: [{ channelId: FORUM, kind: "bug" }],
        intakeLiaisonAgent: "Apron Card",
        intakePublicReplyMode: "live",
        intakeTags: ["Fixed"],
      }),
      { companyId: COMPANY },
    );
    await gatewayConnects[0].options.onThreadCreate({
      id: THREAD,
      guild_id: "100000000000000001",
      parent_id: FORUM,
      name: "Crash",
      newly_created: true,
    });
    const discordCalls = () =>
      host.ctx.http.fetch.mock.calls.filter(([url]: [string]) => String(url).startsWith("https://discord.com/"));
    // Filing reads the starter message and writes nothing to Discord.
    expect(discordCalls().every(([, init]: [string, RequestInit | undefined]) => (init?.method ?? "GET") === "GET")).toBe(true);
    host.ctx.http.fetch.mockClear();
    host.ctx.issues.createComment.mockClear();

    const issueEvent = { entityId: "issue-1", entityType: "issue" };
    await host.emit("issue.updated", { ...issueEvent, payload: { status: "done", identifier: "FOG-1" } });
    await host.emit("issue.checked_out", { ...issueEvent, payload: {} });
    await host.emit("issue.released", { ...issueEvent, payload: {} });
    host.ctx.issues.listComments.mockResolvedValue([
      { id: "c-dup", issueId: "issue-1", body: "[duplicate of FOG-2]", authorAgentId: "agent-1", authorUserId: null },
    ]);
    await host.emit("issue.comment.created", {
      ...issueEvent,
      payload: { commentId: "c-dup", bodySnippet: "[duplicate of FOG-2]" },
    });
    expect(discordCalls()).toEqual([]);
    expect(host.ctx.issues.createComment).not.toHaveBeenCalled();

    const reply = host.ctx.tools.register.mock.calls.find((call: unknown[]) => call[0] === "discord_intake_reply")![2];
    const runCtx = { agentId: "agent-2", runId: "run-1", companyId: COMPANY, projectId: "p" };
    expect((await reply({ task: "FOG-1", tag: "fixed" }, runCtx)).error).toBeUndefined();
    const patches = discordCalls().filter(([, init]: [string, RequestInit | undefined]) => init?.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0][0]).toBe(`https://discord.com/api/v10/channels/${THREAD}`);
    expect(JSON.parse(String(patches[0][1].body))).toEqual({ applied_tags: ["901", "700"] });
  });

  it("rejects a malformed intake forum in validation", async () => {
    const result = await definition().onValidateConfig(
      storedConfig({ intakeForums: [{ channelId: FORUM, kind: "question" }] }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("intakeForums[0].kind");
  });
});
