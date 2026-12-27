import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

// The community bot answers a person's direct message with the approved
// pointer to its forums, once per person, through the community send path.

interface GatewayRecord {
  onMessage: (message: Record<string, unknown>) => Promise<void>;
  options: { listenForMessages: boolean; listenForDirectMessages?: boolean };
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

import { _resetRuntimeForTests, usePluginProfile } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";
import { dmRedirect } from "../src/approved-texts.js";

interface Definition {
  setup(ctx: PluginContext): Promise<void>;
  onConfigChanged(config: Record<string, unknown>, context: { companyId: string }): Promise<void>;
}

const COMPANY = "11111111-1111-1111-1111-111111111111";
const SECRET_ID = "33333333-3333-3333-3333-333333333333";
const GUILD = "100000000000000001";
const BUG_FORUM = "200000000000000001";
const FEATURE_FORUM = "200000000000000002";
const SECOND_BUG_FORUM = "200000000000000003";
const DM_CHANNEL = "600000000000000001";
const DM_CHANNEL_2 = "600000000000000002";
const PERSON = "800000000000000001";
const PERSON_2 = "800000000000000002";
const API = "https://discord.com/api/v10";
const KILL_SWITCH_KEY = "community_kill_switch";
const DM_TEXT = "please help with my account, my email is casey@example.com";

const APPROVED = dmRedirect(`<#${BUG_FORUM}>`, `<#${FEATURE_FORUM}>`);

function config(forums: Array<{ channelId: string; kind: string }>) {
  return {
    discordBotTokenRef: { type: "secret_ref", secretId: SECRET_ID, version: "latest" },
    defaultGuildId: GUILD,
    intakeForums: forums,
  };
}

/** The first bug forum listed is the one named, not the later one. */
const BOTH_FORUMS = config([
  { channelId: BUG_FORUM, kind: "bug" },
  { channelId: FEATURE_FORUM, kind: "feature" },
  { channelId: SECOND_BUG_FORUM, kind: "bug" },
]);

interface DiscordCall {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

function buildHost(state = new Map<string, unknown>()) {
  const calls: DiscordCall[] = [];
  const failNextPost = { status: 0 };
  const killSwitchRead: { hook: (() => Promise<unknown>) | null } = { hook: null };
  const stateKey = (key: { scopeId?: string; stateKey: string }) => `${key.scopeId}:${key.stateKey}`;
  let nextMessage = 900000000000000001n;

  async function fetch(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const path = String(url).replace(API, "");
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/oauth2/applications/@me") return new Response(JSON.stringify({ id: "700000000000000001" }), { status: 200 });
    if (method === "POST" && /^\/channels\/\d+\/messages$/.test(path)) {
      if (failNextPost.status) {
        const status = failNextPost.status;
        failNextPost.status = 0;
        return new Response(JSON.stringify({ message: "Missing Access" }), { status });
      }
      return new Response(JSON.stringify({ id: String(nextMessage++) }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }

  const fake = {
    config: { get: vi.fn(async () => BOTH_FORUMS) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: { scopeId?: string; stateKey: string }) => {
        if (key.stateKey === KILL_SWITCH_KEY && killSwitchRead.hook) return killSwitchRead.hook();
        return state.get(stateKey(key)) ?? null;
      }),
      set: vi.fn(async (key: { scopeId?: string; stateKey: string }, value: unknown) => {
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
    events: { on: vi.fn(), emit: vi.fn() },
    companies: { get: vi.fn(async () => ({ id: COMPANY, issuePrefix: "FOG" })) },
    agents: { list: vi.fn(async () => []) },
    issues: { list: vi.fn(async () => []), get: vi.fn(async () => null) },
    http: { fetch: vi.fn(fetch) },
  };
  // Discord is called with the runtime's fetch (src/discord-api.ts); anything
  // else keeps the fetch the test installed.
  const otherFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    String(url).startsWith(API) ? fake.http.fetch(url, init) : otherFetch(url, init),
  );
  return {
    ctx: fake as unknown as PluginContext,
    fake,
    state,
    killSwitchRead,
    failNextPost,
    /** Messages posted to a channel. */
    posts(channelId: string): DiscordCall[] {
      return calls.filter((call) => call.method === "POST" && call.path === `/channels/${channelId}/messages`);
    },
  };
}

type Host = ReturnType<typeof buildHost>;

async function start(host: Host = buildHost(), stored: Record<string, unknown> = BOTH_FORUMS): Promise<{ host: Host; gw: GatewayRecord }> {
  usePluginProfile("community");
  host.fake.config.get.mockImplementation(async () => stored);
  const def = capturedDefinitions[capturedDefinitions.length - 1] as Definition;
  await def.setup(host.ctx);
  await def.onConfigChanged(stored, { companyId: COMPANY });
  return { host, gw: gatewayConnects[gatewayConnects.length - 1] as GatewayRecord };
}

let nextDm = 610000000000000001n;

function dm(authorId = PERSON, channelId = DM_CHANNEL, extra: Record<string, unknown> = {}) {
  return {
    id: String(nextDm++),
    channel_id: channelId,
    type: 0,
    content: DM_TEXT,
    author: { id: authorId, username: "casey" },
    ...extra,
  };
}

/** Everything the plugin logged or wrote to state, flattened. */
function everythingRecorded(host: Host): string {
  const { logger, activity } = host.fake;
  return JSON.stringify([
    logger.info.mock.calls,
    logger.warn.mock.calls,
    logger.error.mock.calls,
    logger.debug.mock.calls,
    activity.log.mock.calls,
    [...host.state.entries()],
  ]);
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

describe("community direct-message redirect", () => {
  it("listens for direct messages", async () => {
    const { gw } = await start();
    expect(gw.options.listenForDirectMessages).toBe(true);
  });

  it("answers a person's DM with the approved text, both forum mentions intact and nobody pinged", async () => {
    const { host, gw } = await start();
    await gw.onMessage(dm());

    const posts = host.posts(DM_CHANNEL);
    expect(posts).toHaveLength(1);
    expect(posts[0].body?.content).toBe(APPROVED);
    expect(posts[0].body?.content).toContain(`<#${BUG_FORUM}>`);
    expect(posts[0].body?.content).toContain(`<#${FEATURE_FORUM}>`);
    expect(posts[0].body?.allowed_mentions).toEqual({ parse: [] });
    // Audited like every other community send.
    expect(host.fake.activity.log).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "discord.community_message.sent",
        metadata: expect.objectContaining({ kind: "dm_redirect", channelId: DM_CHANNEL }),
      }),
    );
    // The DM itself is never stored or logged.
    expect(everythingRecorded(host)).not.toContain("casey@example.com");
  });

  it("answers each person at most once, across restarts", async () => {
    const { host, gw } = await start();
    await gw.onMessage(dm());
    await gw.onMessage(dm());
    expect(host.posts(DM_CHANNEL)).toHaveLength(1);

    // A restart keeps the record.
    _resetRuntimeForTests();
    const restarted = await start(buildHost(host.state));
    await restarted.gw.onMessage(dm());
    expect(restarted.host.posts(DM_CHANNEL)).toHaveLength(0);

    // Someone else still gets it.
    await restarted.gw.onMessage(dm(PERSON_2, DM_CHANNEL_2));
    expect(restarted.host.posts(DM_CHANNEL_2)).toHaveLength(1);
  });

  it("sends once when the same person's DMs arrive together", async () => {
    const { host, gw } = await start();
    await Promise.all([gw.onMessage(dm()), gw.onMessage(dm()), gw.onMessage(dm())]);
    expect(host.posts(DM_CHANNEL)).toHaveLength(1);
  });

  it("ignores bots, webhooks and server messages", async () => {
    const { host, gw } = await start();
    await gw.onMessage(dm(PERSON, DM_CHANNEL, { author: { id: PERSON, username: "a-bot", bot: true } }));
    await gw.onMessage(dm(PERSON, DM_CHANNEL, { webhook_id: "1" }));
    await gw.onMessage(dm(PERSON, DM_CHANNEL, { guild_id: GUILD }));
    expect(host.posts(DM_CHANNEL)).toHaveLength(0);
    expect(host.fake.state.set).not.toHaveBeenCalledWith(
      expect.objectContaining({ stateKey: expect.stringContaining(PERSON) }),
      expect.anything(),
    );
  });

  it("sends nothing while the kill switch is stopped, and answers once it is resumed", async () => {
    const host = buildHost();
    host.state.set(`${COMPANY}:${KILL_SWITCH_KEY}`, { stopped: true, by: "300000000000000001", at: "2026-12-26T09:00:00.000Z" });
    const { gw } = await start(host);
    await gw.onMessage(dm());
    expect(host.posts(DM_CHANNEL)).toHaveLength(0);

    // Not marked as answered: after a resume (and restart) the person still gets it.
    host.state.set(`${COMPANY}:${KILL_SWITCH_KEY}`, { stopped: false, by: "300000000000000001", at: "2026-12-26T10:00:00.000Z" });
    _resetRuntimeForTests();
    const resumed = await start(buildHost(host.state));
    await resumed.gw.onMessage(dm());
    expect(resumed.host.posts(DM_CHANNEL)).toHaveLength(1);
  });

  it("sends nothing when the kill switch state could not be read", async () => {
    const host = buildHost();
    host.killSwitchRead.hook = async () => {
      throw new Error("state unavailable");
    };
    const { gw } = await start(host);
    await gw.onMessage(dm());
    expect(host.posts(DM_CHANNEL)).toHaveLength(0);
  });

  it("tries again on the next DM when Discord refused the reply", async () => {
    const { host, gw } = await start();
    host.failNextPost.status = 403;
    await gw.onMessage(dm());
    expect(host.posts(DM_CHANNEL)).toHaveLength(1);
    await gw.onMessage(dm());
    const posts = host.posts(DM_CHANNEL);
    expect(posts).toHaveLength(2);
    expect(posts[1].body?.content).toBe(APPROVED);
    await gw.onMessage(dm());
    expect(host.posts(DM_CHANNEL)).toHaveLength(2);
  });

  it("sends nothing and warns once, without the DM, when only a bug forum is configured", async () => {
    const { host, gw } = await start(buildHost(), config([{ channelId: BUG_FORUM, kind: "bug" }]));
    await gw.onMessage(dm());
    await gw.onMessage(dm(PERSON_2, DM_CHANNEL_2));
    expect(host.posts(DM_CHANNEL)).toHaveLength(0);
    expect(host.posts(DM_CHANNEL_2)).toHaveLength(0);
    const warnings = host.fake.logger.warn.mock.calls.filter(([message]) => String(message).includes("direct messages"));
    expect(warnings).toHaveLength(1);
    expect(everythingRecorded(host)).not.toContain("casey@example.com");
  });
});
