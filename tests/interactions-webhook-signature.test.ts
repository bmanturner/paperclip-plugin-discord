import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";

// ---------------------------------------------------------------------------
// FOG-122: the interactions webhook is on the public internet. Only requests
// Discord signed with the application's Ed25519 key are interactions; the
// worker parses the signed raw body itself. Typed replies count only from
// moderators. Both are driven through the real worker here.
// ---------------------------------------------------------------------------

const { capturedDefinitions } = vi.hoisted(() => ({ capturedDefinitions: [] as any[] }));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: any) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

const { gatewayConnects } = vi.hoisted(() => ({ gatewayConnects: [] as any[] }));

vi.mock("../src/gateway.js", () => ({
  connectGateway: vi.fn(async (_ctx: any, token: string, onInteraction: any, onMessage: any, options: any) => {
    const record = { token, onInteraction, onMessage, options, close: () => {} };
    gatewayConnects.push(record);
    return record;
  }),
}));

import { _resetRuntimeForTests } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";
import { verifyDiscordInteraction } from "../src/interaction-signature.js";
import { WEBHOOK_KEYS } from "../src/constants.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const SECRET_ID = "33333333-3333-4333-8333-333333333333";
const APPROVAL_ID = "44444444-4444-4444-8444-444444444444";
const ISSUE_ID = "55555555-5555-4555-8555-555555555555";
const ESCALATION_ID = "esc_1700000000000_abc123";
const MODERATOR_ID = "100000000000000001";
const OUTSIDER_ID = "100000000000000999";

/** A test application key pair. */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
/** The raw 32-byte public key as hex, as the Developer Portal shows it. */
const PUBLIC_KEY_HEX = rawPublicKeyHex(publicKey);

function rawPublicKeyHex(key: KeyObject): string {
  // SPKI DER for Ed25519 is a 12-byte prefix followed by the raw key.
  return key.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
}

function signedHeaders(rawBody: string, key: KeyObject = privateKey, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  return {
    "x-signature-ed25519": sign(null, Buffer.from(ts + rawBody), key).toString("hex"),
    "x-signature-timestamp": ts,
  };
}

function storedConfig(overrides: Record<string, unknown> = {}) {
  return {
    discordBotTokenRef: { type: "secret_ref", secretId: SECRET_ID, version: "latest" },
    defaultChannelId: "1490608926423646298",
    defaultGuildId: "",
    enableInbound: true,
    enableIntelligence: false,
    enableEscalations: false,
    enableCommands: true,
    digestMode: "off",
    moderatorUserIds: [MODERATOR_ID],
    discordPublicKey: PUBLIC_KEY_HEX,
    ...overrides,
  };
}

function buildHost() {
  const stateStore = new Map<string, unknown>();
  const ctx = {
    config: { get: vi.fn(async () => storedConfig()) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: any) => stateStore.get(`${key.scopeKind}:${key.scopeId ?? ""}:${key.stateKey}`) ?? null),
      set: vi.fn(async (key: any, value: unknown) => {
        stateStore.set(`${key.scopeKind}:${key.scopeId ?? ""}:${key.stateKey}`, value);
      }),
    },
    metrics: { write: vi.fn() },
    activity: { log: vi.fn() },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: { on: vi.fn(), emit: vi.fn(), subscribe: vi.fn() },
    companies: {
      list: vi.fn(async () => [{ id: COMPANY_A, name: "A" }]),
      get: vi.fn(async () => ({ id: COMPANY_A, name: "A", issuePrefix: "AAA" })),
    },
    agents: { list: vi.fn(async () => []), invoke: vi.fn() },
    issues: { list: vi.fn(async () => []), get: vi.fn(async () => null), listComments: vi.fn(async () => []) },
    http: {
      fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })),
    },
  } as any;

  return {
    ctx,
    stateStore,
    async start(config = storedConfig()) {
      await definition().setup(ctx);
      await definition().onConfigChanged(config, { companyId: COMPANY_A });
      ctx.http.fetch.mockClear();
      ctx.logger.warn.mockClear();
      fetchMock.mockClear();
    },
  };
}

function definition(): any {
  return capturedDefinitions[capturedDefinitions.length - 1];
}

function gateway(): any {
  return gatewayConnects[gatewayConnects.length - 1];
}

function approveClick(userId: string) {
  return JSON.stringify({
    type: 3,
    data: { custom_id: `approval_approve_${APPROVAL_ID}`, component_type: 2 },
    member: { user: { id: userId, username: "brendan" } },
  });
}

function webhook(rawBody: string, headers: Record<string, string>, parsedBody: unknown = JSON.parse(rawBody)) {
  return definition().onWebhook({
    endpointKey: WEBHOOK_KEYS.discordInteractions,
    headers,
    rawBody,
    parsedBody,
    requestId: "req-1",
  });
}

/** Every Paperclip approval call the plugin made. */
function approvalCalls() {
  return fetchMock.mock.calls.filter(([url]: any[]) => String(url).includes("/api/approvals/"));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  _resetRuntimeForTests();
  _resetCompanyIdCache();
  gatewayConnects.length = 0;
  vi.clearAllMocks();
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({}),
    text: async () => "",
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("verifyDiscordInteraction", () => {
  const body = '{"type":1}';

  it("accepts a request signed with the application key", () => {
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, signedHeaders(body), body)).toEqual({ ok: true });
  });

  it("refuses a body that differs from the signed one", () => {
    const headers = signedHeaders(body);
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, headers, '{"type":2}').ok).toBe(false);
  });

  it("refuses a signature made with another key", () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, signedHeaders(body, other), body).ok).toBe(false);
  });

  it("refuses a signature older than 5 minutes", () => {
    const old = Math.floor(Date.now() / 1000) - 301;
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, signedHeaders(body, privateKey, old), body).ok).toBe(false);
  });

  it("refuses missing or malformed headers", () => {
    const headers = signedHeaders(body);
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, {}, body).ok).toBe(false);
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, { "x-signature-ed25519": headers["x-signature-ed25519"] }, body).ok).toBe(false);
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, { ...headers, "x-signature-ed25519": "zz" }, body).ok).toBe(false);
    expect(verifyDiscordInteraction(PUBLIC_KEY_HEX, { ...headers, "x-signature-timestamp": "soon" }, body).ok).toBe(false);
  });

  it("refuses everything without a usable public key", () => {
    expect(verifyDiscordInteraction(undefined, signedHeaders(body), body).ok).toBe(false);
    expect(verifyDiscordInteraction("", signedHeaders(body), body).ok).toBe(false);
    expect(verifyDiscordInteraction("abc", signedHeaders(body), body).ok).toBe(false);
  });
});

describe("interactions webhook", () => {
  it("rejects a forged unsigned button click and makes no Paperclip call", async () => {
    const host = buildHost();
    await host.start();

    await expect(webhook(approveClick(MODERATOR_ID), {})).rejects.toThrow(/refused/);
    expect(approvalCalls()).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.ctx.http.fetch).not.toHaveBeenCalled();
    expect(host.ctx.logger.warn).toHaveBeenCalledWith(
      "Refused an interactions-webhook delivery",
      expect.objectContaining({ reason: expect.stringContaining("X-Signature-Ed25519") }),
    );
  });

  it("rejects a click signed with someone else's key", async () => {
    const host = buildHost();
    await host.start();
    const body = approveClick(MODERATOR_ID);
    const forger = generateKeyPairSync("ed25519").privateKey;

    await expect(webhook(body, signedHeaders(body, forger))).rejects.toThrow(/refused/);
    expect(approvalCalls()).toHaveLength(0);
  });

  it("rejects a replayed request older than 5 minutes", async () => {
    const host = buildHost();
    await host.start();
    const body = approveClick(MODERATOR_ID);
    const old = Math.floor(Date.now() / 1000) - 10 * 60;

    await expect(webhook(body, signedHeaders(body, privateKey, old))).rejects.toThrow(/refused/);
    expect(approvalCalls()).toHaveLength(0);
  });

  it("rejects everything while discordPublicKey is unset, signed or not", async () => {
    const host = buildHost();
    await host.start(storedConfig({ discordPublicKey: "" }));
    const body = approveClick(MODERATOR_ID);

    await expect(webhook(body, signedHeaders(body))).rejects.toThrow(/refused/);
    expect(approvalCalls()).toHaveLength(0);
  });

  it("handles a correctly signed button click from a moderator", async () => {
    const host = buildHost();
    await host.start();
    const body = approveClick(MODERATOR_ID);

    const response = await webhook(body, signedHeaders(body));

    expect(response).toMatchObject({ type: 7 });
    expect(approvalCalls()).toHaveLength(1);
    const [url, init] = approvalCalls()[0]!;
    expect(String(url)).toContain(`/api/approvals/${APPROVAL_ID}/approve`);
    expect(JSON.parse(String(init.body))).toEqual({ decidedByUserId: `discord:${MODERATOR_ID}` });
  });

  it("refuses a correctly signed click from a non-moderator", async () => {
    const host = buildHost();
    await host.start();
    const body = approveClick(OUTSIDER_ID);

    const response = await webhook(body, signedHeaders(body));

    expect(response).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(approvalCalls()).toHaveLength(0);
  });

  it("answers a signed PING with PONG", async () => {
    const host = buildHost();
    await host.start();
    const body = '{"type":1}';
    expect(await webhook(body, signedHeaders(body))).toEqual({ type: 1 });
  });

  it("acts on the signed raw body, never the host's parsedBody", async () => {
    const host = buildHost();
    await host.start();
    const body = '{"type":1}';

    const response = await webhook(body, signedHeaders(body), JSON.parse(approveClick(MODERATOR_ID)));

    expect(response).toEqual({ type: 1 });
    expect(approvalCalls()).toHaveLength(0);
  });
});

describe("config validation", () => {
  async function validate(overrides: Record<string, unknown>) {
    buildHost();
    return definition().onValidateConfig(storedConfig(overrides));
  }

  it("accepts snowflake moderator IDs and a hex public key", async () => {
    expect(await validate({})).toEqual({ ok: true });
    expect(await validate({ moderatorUserIds: [], discordPublicKey: "" })).toEqual({ ok: true });
  });

  it("rejects a moderator entry that is not a Discord user ID", async () => {
    for (const moderatorUserIds of [["brendan"], [MODERATOR_ID, "123"], [42], "100000000000000001"]) {
      const result = await validate({ moderatorUserIds });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toContain("moderatorUserIds");
    }
  });

  it("rejects a public key that is not 64 hex characters", async () => {
    for (const discordPublicKey of ["abc", `${PUBLIC_KEY_HEX}00`, "g".repeat(64), 7]) {
      const result = await validate({ discordPublicKey });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toContain("discordPublicKey");
    }
  });
});

describe("typed replies count only from moderators", () => {
  function reply(authorId: string) {
    return {
      id: "msg-2",
      channel_id: "1490608926423646298",
      content: "ship it",
      author: { id: authorId, username: "brendan", global_name: "Brendan", bot: false },
      message_reference: { message_id: "msg-1", channel_id: "1490608926423646298" },
    };
  }

  function mapReplyTo(host: ReturnType<typeof buildHost>, entityType: string, entityId: string) {
    host.stateStore.set("instance::msg_1490608926423646298_msg-1", { entityId, entityType, companyId: COMPANY_A });
  }

  function seedPendingEscalation(host: ReturnType<typeof buildHost>) {
    host.stateStore.set(`company:${COMPANY_A}:escalation_${ESCALATION_ID}`, {
      escalationId: ESCALATION_ID,
      companyId: COMPANY_A,
      status: "pending",
    });
  }

  it("a non-moderator reply to an escalation leaves it pending", async () => {
    const host = buildHost();
    await host.start();
    mapReplyTo(host, "escalation", ESCALATION_ID);
    seedPendingEscalation(host);

    await gateway().onMessage(reply(OUTSIDER_ID));

    expect(host.stateStore.get(`company:${COMPANY_A}:escalation_${ESCALATION_ID}`)).toMatchObject({ status: "pending" });
    expect(host.ctx.events.emit).not.toHaveBeenCalledWith("escalation-resolved", expect.anything(), expect.anything());
  });

  it("a non-moderator reply to an issue posts no comment", async () => {
    const host = buildHost();
    await host.start();
    mapReplyTo(host, "issue", ISSUE_ID);

    await gateway().onMessage(reply(OUTSIDER_ID));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a moderator reply resolves the escalation as discord:<id>", async () => {
    const host = buildHost();
    await host.start();
    mapReplyTo(host, "escalation", ESCALATION_ID);
    seedPendingEscalation(host);

    await gateway().onMessage(reply(MODERATOR_ID));

    expect(host.stateStore.get(`company:${COMPANY_A}:escalation_${ESCALATION_ID}`)).toMatchObject({
      status: "resolved",
      resolvedBy: `discord:${MODERATOR_ID}`,
    });
    expect(host.ctx.events.emit).toHaveBeenCalledWith(
      "escalation-resolved",
      COMPANY_A,
      expect.objectContaining({ resolvedBy: `discord:${MODERATOR_ID}`, responseText: "ship it" }),
    );
  });

  it("a moderator reply to an issue is commented as discord:<id>", async () => {
    const host = buildHost();
    await host.start();
    mapReplyTo(host, "issue", ISSUE_ID);

    await gateway().onMessage(reply(MODERATOR_ID));

    const comments = fetchMock.mock.calls.filter(([url]: any[]) => String(url).includes("/comments"));
    expect(comments).toHaveLength(1);
    expect(String(comments[0]![0])).toContain(`/api/issues/${ISSUE_ID}/comments`);
    expect(JSON.parse(String(comments[0]![1].body))).toMatchObject({ authorUserId: `discord:${MODERATOR_ID}` });
  });
});
