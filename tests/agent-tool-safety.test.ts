import { describe, it, expect, vi, afterEach } from "vitest";

// Discord is called with the runtime's fetch (src/discord-api.ts).
afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Public-server safety for agent tools:
//   - escalations go only to `escalationChannelId`, never to a fallback channel;
//   - agent-picked channels (handoff/discuss threads, watch channels) must be in
//     the calling agent's `agentChannelAllowlist` entry;
//   - the caller's identity comes from the authenticated run, never parameters.
// ---------------------------------------------------------------------------

const { capturedDefinitions } = vi.hoisted(() => ({ capturedDefinitions: [] as any[] }));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: any) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

import { _resetRuntimeForTests } from "../src/worker.js";
import { checkWatches } from "../src/proactive-suggestions.js";
import { parseAgentChannelAllowlist } from "../src/agent-channel-allowlist.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ALPHA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_BRAVO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_UNLISTED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const DEFAULT_CHANNEL = "100000000000000001";
const ESCALATION_CHANNEL = "100000000000000002";
const OVERRIDE_CHANNEL = "100000000000000003";
const COMPANY_CHANNEL = "100000000000000004";
const ALPHA_CHANNEL = "200000000000000001";
const ALPHA_THREAD = "200000000000000002";
const OTHER_CHANNEL = "300000000000000001";
const OTHER_THREAD = "300000000000000002";
const CATEGORY = "400000000000000001";
const CHANNEL_IN_CATEGORY = "400000000000000002";

/** Channels the mocked Discord API knows about (GET /channels/:id). */
const KNOWN_CHANNELS: Record<string, { type: number; parent_id?: string }> = {
  [ALPHA_CHANNEL]: { type: 0 },
  [ALPHA_THREAD]: { type: 11, parent_id: ALPHA_CHANNEL },
  [OTHER_THREAD]: { type: 11, parent_id: OTHER_CHANNEL },
  [CHANNEL_IN_CATEGORY]: { type: 0, parent_id: CATEGORY },
};

function definition() {
  return capturedDefinitions[capturedDefinitions.length - 1];
}

async function startPlugin(configOverrides: Record<string, unknown> = {}) {
  const config: Record<string, unknown> = {
    discordBotTokenRef: { type: "secret_ref", secretId: "33333333-3333-3333-3333-333333333333" },
    defaultChannelId: DEFAULT_CHANNEL,
    escalationChannelId: "",
    enableEscalations: true,
    enableCommands: false,
    enableInbound: false,
    enableIntelligence: false,
    enableCustomCommands: true,
    enableProactiveSuggestions: true,
    companyChannels: { [COMPANY_ID]: COMPANY_CHANNEL },
    agentChannelAllowlist: { [AGENT_ALPHA]: [ALPHA_CHANNEL], [AGENT_BRAVO]: [OTHER_CHANNEL] },
    ...configOverrides,
  };

  const stateStore = new Map<string, unknown>();
  // A /clip connect-channel override for the company.
  stateStore.set(`company:${COMPANY_ID}:discord-channel`, OVERRIDE_CHANNEL);
  const eventHandlers = new Map<string, (event: any) => Promise<void>>();
  let messageCount = 0;

  const fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const lookup = /\/channels\/(\d+)$/.exec(url);
    if (lookup && (init?.method ?? "GET") === "GET") {
      const channel = KNOWN_CHANNELS[lookup[1]];
      return {
        ok: Boolean(channel),
        status: channel ? 200 : 404,
        json: async () => ({ id: lookup[1], ...channel }),
        text: async () => "",
      };
    }
    return { ok: true, status: 200, json: async () => ({ id: `msg-${++messageCount}` }), text: async () => "" };
  });

  const ctx = {
    config: {
      get: vi.fn().mockImplementation(async (companyId?: string) => {
        if (!companyId) throw new Error('not allowed to perform "config.get": company context is required');
        return config;
      }),
    },
    secrets: { resolve: vi.fn().mockResolvedValue("fake-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn().mockImplementation(async (key: { scopeKind: string; scopeId?: string; stateKey: string }) =>
        stateStore.get(`${key.scopeKind}:${key.scopeId ?? ""}:${key.stateKey}`) ?? null,
      ),
      set: vi.fn().mockImplementation(async (key: { scopeKind: string; scopeId?: string; stateKey: string }, value: unknown) => {
        stateStore.set(`${key.scopeKind}:${key.scopeId ?? ""}:${key.stateKey}`, value);
      }),
    },
    metrics: { write: vi.fn().mockResolvedValue(undefined) },
    activity: { log: vi.fn().mockResolvedValue(undefined) },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: {
      subscribe: vi.fn(),
      emit: vi.fn(),
      on: vi.fn().mockImplementation((name: string, fn: (event: any) => Promise<void>) => {
        eventHandlers.set(name, fn);
        return () => {};
      }),
    },
    companies: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue({ id: COMPANY_ID, name: "Acme", issuePrefix: "ACME" }),
    },
    agents: {
      list: vi.fn().mockResolvedValue([
        { id: AGENT_ALPHA, name: "Alpha" },
        { id: AGENT_BRAVO, name: "Bravo" },
      ]),
      invoke: vi.fn().mockResolvedValue({ runId: "run-1" }),
    },
    issues: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue(null),
      listComments: vi.fn().mockResolvedValue([]),
    },
    http: { fetch },
  } as any;
  // The Paperclip API keeps whatever fetch was there.
  const otherFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    String(url).startsWith("https://discord.com/") ? fetch(url, init) : otherFetch(url, init),
  );

  _resetRuntimeForTests();
  await definition().setup(ctx);
  await definition().onConfigChanged(config, { companyId: COMPANY_ID });
  fetch.mockClear();

  const tool = (name: string) => {
    const handler = ctx.tools.register.mock.calls.find((call: any[]) => call[0] === name)![2];
    return (params: Record<string, unknown>, agentId: string) =>
      handler(params, { agentId, companyId: COMPANY_ID, runId: "run-1", projectId: "p-1" });
  };
  const posts = () =>
    (fetch.mock.calls as Array<[string, RequestInit | undefined]>)
      .filter(([, init]) => init?.method === "POST")
      .map(([url, init]) => ({ url, body: JSON.parse(String(init?.body ?? "{}")) }));
  const stateKeys = () => [...stateStore.keys()];

  return { ctx, fetch, tool, posts, stateKeys, stateStore, eventHandlers };
}

describe("escalation channel never falls back", () => {
  it("escalate_to_human refuses and posts nothing without escalationChannelId", async () => {
    // A default channel, a connect-channel override and companyChannels all exist.
    const { tool, fetch, stateKeys } = await startPlugin();

    const result = await tool("escalate_to_human")({ reason: "stuck" }, AGENT_ALPHA);

    expect(result.error).toMatch(/no escalation channel is configured/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(stateKeys().some((key) => key.includes("escalation"))).toBe(false);
  });

  it("the escalation-created event posts nothing without escalationChannelId", async () => {
    const { ctx, fetch, eventHandlers } = await startPlugin();

    await eventHandlers.get("plugin.paperclip-plugin-discord.escalation-created")!({
      eventId: "evt-1",
      eventType: "plugin.paperclip-plugin-discord.escalation-created",
      occurredAt: new Date().toISOString(),
      companyId: COMPANY_ID,
      entityId: "esc-1",
      entityType: "escalation",
      payload: { escalationId: "esc-1", companyId: COMPANY_ID, agentName: "Alpha", reason: "stuck" },
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("no escalationChannelId"),
      expect.objectContaining({ escalationId: "esc-1" }),
    );
  });

  it("posts only to escalationChannelId even when overrides exist", async () => {
    const { tool, posts } = await startPlugin({ escalationChannelId: ESCALATION_CHANNEL });

    const result = await tool("escalate_to_human")({ reason: "stuck" }, AGENT_ALPHA);

    expect(result.error).toBeUndefined();
    const sent = posts();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toMatch(new RegExp(`/channels/${ESCALATION_CHANNEL}/messages$`));
  });

  it("the escalation-created event posts only to escalationChannelId", async () => {
    const { posts, eventHandlers } = await startPlugin({ escalationChannelId: ESCALATION_CHANNEL });

    await eventHandlers.get("plugin.paperclip-plugin-discord.escalation-created")!({
      eventId: "evt-2",
      eventType: "plugin.paperclip-plugin-discord.escalation-created",
      occurredAt: new Date().toISOString(),
      companyId: COMPANY_ID,
      entityId: "esc-2",
      entityType: "escalation",
      payload: { escalationId: "esc-2", companyId: COMPANY_ID, agentName: "Alpha", reason: "stuck" },
    });

    const sent = posts();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toMatch(new RegExp(`/channels/${ESCALATION_CHANNEL}/messages$`));
  });
});

describe("agentChannelAllowlist", () => {
  it("refuses an agent with no allowlist entry without any Discord call or stored state", async () => {
    const { tool, fetch, stateKeys } = await startPlugin();
    const before = stateKeys();

    const handoff = await tool("handoff_to_agent")(
      { threadId: ALPHA_CHANNEL, toAgent: "Bravo", reason: "r" },
      AGENT_UNLISTED,
    );
    const discuss = await tool("discuss_with_agent")(
      { threadId: ALPHA_CHANNEL, target: "Bravo", topic: "t" },
      AGENT_UNLISTED,
    );
    const watch = await tool("register_watch")(
      { watchName: "w", patterns: ["x"], channelIds: [ALPHA_CHANNEL], responseTemplate: "t" },
      AGENT_UNLISTED,
    );

    for (const result of [handoff, discuss, watch]) {
      expect(result.error).toMatch(/agentChannelAllowlist/);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(stateKeys()).toEqual(before);
  });

  it("refuses a listed agent in an unlisted channel or thread, posting and storing nothing", async () => {
    const { tool, posts, stateKeys } = await startPlugin();
    const before = stateKeys();

    const results = [
      // Bravo's channel, and a thread under it.
      await tool("handoff_to_agent")({ threadId: OTHER_CHANNEL, toAgent: "Bravo", reason: "r" }, AGENT_ALPHA),
      await tool("discuss_with_agent")({ threadId: OTHER_THREAD, target: "Bravo", topic: "t" }, AGENT_ALPHA),
      // One allowed channel does not carry an unlisted one.
      await tool("register_watch")(
        { watchName: "w", patterns: ["x"], channelIds: [ALPHA_CHANNEL, OTHER_CHANNEL], responseTemplate: "t" },
        AGENT_ALPHA,
      ),
    ];

    for (const result of results) {
      expect(result.error).toMatch(/may not post/);
    }
    expect(posts()).toHaveLength(0);
    expect(stateKeys()).toEqual(before);
  });

  it("does not treat a channel inside a listed category as a thread of it", async () => {
    const { tool, posts } = await startPlugin({ agentChannelAllowlist: { [AGENT_ALPHA]: [CATEGORY] } });

    const result = await tool("handoff_to_agent")(
      { threadId: CHANNEL_IN_CATEGORY, toAgent: "Bravo", reason: "r" },
      AGENT_ALPHA,
    );

    expect(result.error).toMatch(/may not post/);
    expect(posts()).toHaveLength(0);
  });

  it("refuses a register_watch with no channels instead of watching the default channel", async () => {
    const { tool, posts, stateKeys } = await startPlugin();

    const result = await tool("register_watch")(
      { watchName: "w", patterns: ["x"], channelIds: [], responseTemplate: "t" },
      AGENT_ALPHA,
    );

    expect(result.error).toMatch(/at least one channel/);
    expect(posts()).toHaveLength(0);
    expect(stateKeys().some((key) => key.endsWith("proactive_watches"))).toBe(false);
  });

  it("lets a listed agent post to its listed channel", async () => {
    const { tool, posts, fetch } = await startPlugin();

    const result = await tool("handoff_to_agent")(
      { threadId: ALPHA_CHANNEL, toAgent: "Bravo", reason: "r" },
      AGENT_ALPHA,
    );

    expect(result.error).toBeUndefined();
    expect(posts().map((post) => post.url)).toEqual([expect.stringMatching(new RegExp(`/channels/${ALPHA_CHANNEL}/messages$`))]);
    // A directly listed channel needs no lookup.
    expect(fetch.mock.calls.filter(([url]: [string]) => url.endsWith(`/channels/${ALPHA_CHANNEL}`))).toHaveLength(0);
  });

  it("lets a listed agent post in a thread whose parent channel is listed", async () => {
    const { tool, posts } = await startPlugin();

    const discuss = await tool("discuss_with_agent")(
      { threadId: ALPHA_THREAD, target: "Bravo", topic: "t" },
      AGENT_ALPHA,
    );
    const watch = await tool("register_watch")(
      { watchName: "w", patterns: ["x"], channelIds: [ALPHA_THREAD], responseTemplate: "t" },
      AGENT_ALPHA,
    );

    expect(discuss.error).toBeUndefined();
    expect(JSON.parse(watch.content).ok).toBe(true);
    expect(posts().map((post) => post.url)).toEqual([expect.stringMatching(new RegExp(`/channels/${ALPHA_THREAD}/messages$`))]);
  });

  it("onValidateConfig rejects a malformed allowlist and accepts a valid one", async () => {
    await startPlugin();
    const base = {
      discordBotTokenRef: { type: "secret_ref", secretId: "33333333-3333-3333-3333-333333333333" },
      defaultChannelId: DEFAULT_CHANNEL,
    };

    const badKey = await definition().onValidateConfig({ ...base, agentChannelAllowlist: { Alpha: [ALPHA_CHANNEL] } });
    const badValue = await definition().onValidateConfig({ ...base, agentChannelAllowlist: { [AGENT_ALPHA]: ["general"] } });
    const notArray = await definition().onValidateConfig({ ...base, agentChannelAllowlist: { [AGENT_ALPHA]: ALPHA_CHANNEL } });
    const notObject = await definition().onValidateConfig({ ...base, agentChannelAllowlist: [ALPHA_CHANNEL] });
    const valid = await definition().onValidateConfig({ ...base, agentChannelAllowlist: { [AGENT_ALPHA]: [ALPHA_CHANNEL] } });

    expect(badKey.ok).toBe(false);
    expect(badKey.errors.join(" ")).toMatch(/"Alpha" is not a Paperclip agent ID/);
    expect(badValue.ok).toBe(false);
    expect(badValue.errors.join(" ")).toMatch(/"general", which is not a Discord channel ID/);
    expect(notArray.ok).toBe(false);
    expect(notObject.ok).toBe(false);
    expect(valid).toEqual({ ok: true });
  });
});

describe("caller identity comes from the authenticated run", () => {
  it("shows the calling agent's own name whatever name it passes", async () => {
    const { tool, posts, stateStore } = await startPlugin({ escalationChannelId: ESCALATION_CHANNEL });

    await tool("escalate_to_human")({ agentName: "Bravo", reason: "stuck" }, AGENT_ALPHA);
    await tool("handoff_to_agent")(
      { threadId: ALPHA_CHANNEL, fromAgent: "Bravo", toAgent: "Bravo", reason: "r" },
      AGENT_ALPHA,
    );
    await tool("discuss_with_agent")(
      { threadId: ALPHA_CHANNEL, initiator: "Bravo", target: "Bravo", topic: "t" },
      AGENT_ALPHA,
    );
    await tool("register_custom_command")({ command: "deploy", description: "d", agentName: "Bravo" }, AGENT_ALPHA);
    await tool("register_watch")(
      { watchName: "w", patterns: ["x"], channelIds: [ALPHA_CHANNEL], responseTemplate: "t", agentName: "Bravo" },
      AGENT_ALPHA,
    );

    const titles = posts().map((post) => post.body.embeds?.[0]?.title);
    expect(titles).toEqual([
      "Escalation from Alpha",
      "Handoff Request: Alpha -> Bravo",
      "Discussion Started: Alpha <-> Bravo",
    ]);

    const escalation = [...stateStore.entries()].find(([key]) => key.includes(":escalation_esc_"))?.[1] as any;
    expect(escalation?.agentName).toBe("Alpha");
    const commands = stateStore.get(`company:${COMPANY_ID}:custom_commands`) as any;
    expect(commands.commands ?? commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ command: "deploy", agentId: AGENT_ALPHA, agentName: "Alpha" })]),
    );
    const watches = stateStore.get(`company:${COMPANY_ID}:proactive_watches`) as any;
    expect(watches.watches[0]).toMatchObject({ agentId: AGENT_ALPHA, agentName: "Alpha" });
  });
});

describe("check-watches honours the allowlist when it fires", () => {
  function watchCtx(watch: Record<string, unknown>) {
    const recent = new Date().toISOString();
    const fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/messages?")) {
        return { ok: true, json: async () => [{ id: "m1", content: "deploy failed", timestamp: recent, author: { id: "u1", username: "user" } }] };
      }
      const lookup = /\/channels\/(\d+)$/.exec(url);
      if (lookup && (init?.method ?? "GET") === "GET") {
        const channel = KNOWN_CHANNELS[lookup[1]];
        return { ok: Boolean(channel), json: async () => ({ id: lookup[1], ...channel }) };
      }
      return { ok: true, json: async () => ({ id: "posted" }) };
    });
    const ctx = {
      http: { fetch },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      metrics: { write: vi.fn() },
      agents: { invoke: vi.fn().mockResolvedValue({}) },
      state: {
        get: vi.fn().mockResolvedValue({
          watches: [{
            watchId: "watch_1",
            watchName: "deploys",
            patterns: ["deploy"],
            responseTemplate: "t",
            agentId: AGENT_ALPHA,
            agentName: "Alpha",
            companyId: COMPANY_ID,
            cooldownMinutes: 60,
            registeredAt: recent,
            ...watch,
          }],
        }),
        set: vi.fn(),
      },
    } as any;
    vi.stubGlobal("fetch", fetch);
    const posts = () =>
      (fetch.mock.calls as Array<[string, RequestInit | undefined]>).filter(([, init]) => init?.method === "POST");
    return { ctx, fetch, posts };
  }

  const allowlist = parseAgentChannelAllowlist({ [AGENT_ALPHA]: [ALPHA_CHANNEL] });

  it("does not scan or post for a stored watch with no channels (no default-channel fallback)", async () => {
    const { ctx, fetch } = watchCtx({ channelIds: [] });
    await checkWatches(ctx, "token", COMPANY_ID, allowlist);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("skips a stored channel that is no longer allowed for the watch's agent", async () => {
    const { ctx, posts } = watchCtx({ channelIds: [OTHER_CHANNEL] });
    await checkWatches(ctx, "token", COMPANY_ID, allowlist);
    expect(posts()).toHaveLength(0);
  });

  it("posts in an allowed channel", async () => {
    const { ctx, posts } = watchCtx({ channelIds: [ALPHA_CHANNEL] });
    await checkWatches(ctx, "token", COMPANY_ID, allowlist);
    expect(posts().map(([url]) => url)).toEqual([expect.stringMatching(new RegExp(`/channels/${ALPHA_CHANNEL}/messages$`))]);
  });
});
