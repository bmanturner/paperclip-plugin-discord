import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

// The community install needs only its bot token: the server, moderators,
// approvers, forums and the private staff channel are worked out from Discord.

interface Definition {
  setup?(ctx: PluginContext): Promise<void>;
  onConfigChanged(config: Record<string, unknown>, context: { companyId: string }): Promise<void>;
  onValidateConfig(config: Record<string, unknown>): Promise<{ ok: boolean; errors?: string[] }>;
  onHealth(): Promise<{ status: string; message?: string; details?: { issue?: string } }>;
}

interface GatewayRecord {
  onInteraction: (interaction: Record<string, unknown>) => Promise<unknown>;
  options: { onReady?: () => Promise<void>; onGuildCreate?: () => Promise<void> };
}

const { capturedDefinitions, gatewayConnects } = vi.hoisted(() => ({
  capturedDefinitions: [] as Definition[],
  gatewayConnects: [] as GatewayRecord[],
}));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: Definition) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

vi.mock("../src/gateway.js", () => ({
  connectGateway: vi.fn(
    async (
      _ctx: unknown,
      _token: string,
      onInteraction: GatewayRecord["onInteraction"],
      _onMessage: unknown,
      options: GatewayRecord["options"],
    ) => {
      const record = { onInteraction, options, close: () => {} };
      gatewayConnects.push(record);
      return record;
    },
  ),
}));

import { _getRuntimeForTests, _resetRuntimeForTests, usePluginProfile } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";
import { resolveCommunitySetup } from "../src/community-setup.js";
import { COMMUNITY_BOT_PERMISSIONS } from "../src/constants.js";

const API = "https://discord.com/api/v10";
const COMPANY = "11111111-1111-1111-1111-111111111111";
const SECRET_ID = "33333333-3333-3333-3333-333333333333";
const APP = "700000000000000001";
const BOT = "710000000000000001";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const OWNER = "300000000000000001";
const MODERATOR = "300000000000000002";
const APPROVER = "310000000000000001";
const BUG_FORUM = "200000000000000001";
const FEATURE_FORUM = "200000000000000002";
const STAFF = "210000000000000001";
const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const HISTORY = 1n << 16n;

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

interface FakeDiscord {
  calls: Call[];
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Channel creations in the server. */
  created(): Call[];
}

interface ServerOptions {
  guilds?: Array<{ id: string; name: string }>;
  features?: string[];
  /** The @everyone role's server-wide permissions. */
  everyone?: bigint;
  channels?: Array<Record<string, unknown>>;
  /** Status for channel creation; anything but 200 fails. */
  createStatus?: number;
}

/** Discord's REST API for one server, as the host's `http.fetch` sees it. */
function fakeDiscord(options: ServerOptions = {}): FakeDiscord {
  const calls: Call[] = [];
  let nextChannel = 250000000000000001n;
  const guilds = options.guilds ?? [{ id: GUILD, name: "Foglet" }];
  const respond = (status: number, data?: unknown) =>
    new Response(data === undefined ? null : JSON.stringify(data), { status });

  async function fetch(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const path = String(url).replace(API, "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === "/oauth2/applications/@me") return respond(200, { id: APP });
    if (path === "/users/@me/guilds") return respond(200, guilds);
    if (path === "/users/@me") return respond(200, { id: BOT, username: "Foglet Bot" });
    if (path === `/users/${OWNER}`) return respond(200, { id: OWNER, username: "bmanturner", global_name: "Brendan" });
    if (method === "PUT" && path.endsWith("/commands")) return respond(200, body);
    const guild = guilds.find((g) => path === `/guilds/${g.id}`);
    if (guild && method === "GET") {
      return respond(200, {
        id: guild.id,
        name: guild.name,
        owner_id: OWNER,
        features: options.features ?? ["COMMUNITY"],
        roles: [{ id: guild.id, name: "@everyone", permissions: String(options.everyone ?? VIEW | SEND | HISTORY) }],
      });
    }
    if (path === `/guilds/${GUILD}/channels` && method === "GET") return respond(200, options.channels ?? []);
    if (path === `/guilds/${GUILD}/channels` && method === "POST") {
      if (options.createStatus && options.createStatus !== 200) return respond(options.createStatus, { message: "Missing Permissions" });
      return respond(200, { id: String(nextChannel++), ...body });
    }
    return respond(404, { message: "Unknown" });
  }

  return {
    calls,
    fetch: vi.fn(fetch),
    created(): Call[] {
      return calls.filter((call) => call.method === "POST" && call.path === `/guilds/${GUILD}/channels`);
    },
  };
}

function setupCtx(discord: FakeDiscord): PluginContext {
  return {
    http: { fetch: discord.fetch },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as PluginContext;
}

async function resolve(config: Record<string, unknown>, options: ServerOptions = {}) {
  const discord = fakeDiscord(options);
  const setup = await resolveCommunitySetup(setupCtx(discord), "discord-bot-token", config);
  return { ...setup, discord };
}

const forum = (id: string, name: string) => ({ id, type: 15, name, permission_overwrites: [] });
const privateStaff = {
  id: STAFF,
  type: 0,
  name: "liaison-drafts",
  permission_overwrites: [{ id: GUILD, type: 0, allow: "0", deny: String(VIEW) }],
};

describe("community setup", () => {
  it("uses the one server the bot is in", async () => {
    const { config, errors } = await resolve({}, { channels: [forum(BUG_FORUM, "bug-reports"), forum(FEATURE_FORUM, "feature-requests"), privateStaff] });
    expect(errors).toEqual([]);
    expect(config.defaultGuildId).toBe(GUILD);
  });

  it("in no server, reports an invite link with the scopes and the permission integer", async () => {
    const { config, errors, awaitingGuild, discord } = await resolve({}, { guilds: [] });
    expect(COMMUNITY_BOT_PERMISSIONS).toBe("292057844752");
    expect(errors).toEqual([
      `The bot is in no Discord server yet. Invite it with https://discord.com/oauth2/authorize?client_id=${APP}&scope=bot%20applications.commands&permissions=292057844752`,
    ]);
    expect(awaitingGuild).toBe(true);
    expect(config.defaultGuildId ?? "").toBe("");
    expect(config.intakeForums ?? []).toEqual([]);
    expect(discord.created()).toEqual([]);
  });

  it("in several servers, names them and asks for defaultGuildId", async () => {
    const { config, errors, discord } = await resolve(
      {},
      { guilds: [{ id: GUILD, name: "Foglet" }, { id: OTHER_GUILD, name: "Testing" }] },
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`Foglet (${GUILD})`);
    expect(errors[0]).toContain(`Testing (${OTHER_GUILD})`);
    expect(errors[0]).toContain("defaultGuildId");
    expect(config.defaultGuildId ?? "").toBe("");
    expect(discord.created()).toEqual([]);
  });

  it("an explicit server wins even when the bot is in several", async () => {
    const { config, discord } = await resolve(
      { defaultGuildId: GUILD },
      { guilds: [{ id: GUILD, name: "Foglet" }, { id: OTHER_GUILD, name: "Testing" }], channels: [privateStaff] },
    );
    expect(config.defaultGuildId).toBe(GUILD);
    expect(discord.calls.some((call) => call.path === "/users/@me/guilds")).toBe(false);
  });

  it("makes the server owner the only moderator and approver when both are unset", async () => {
    const { config } = await resolve({}, { channels: [privateStaff] });
    expect(config.moderatorUserIds).toEqual([OWNER]);
    expect(config.intakeDraftApproverIds).toEqual([OWNER]);
  });

  it("keeps explicit moderators and approvers, and approvers default to the explicit moderators", async () => {
    const explicit = await resolve({ moderatorUserIds: [MODERATOR], intakeDraftApproverIds: [APPROVER] }, { channels: [privateStaff] });
    expect(explicit.config.moderatorUserIds).toEqual([MODERATOR]);
    expect(explicit.config.intakeDraftApproverIds).toEqual([APPROVER]);
    const moderatorsOnly = await resolve({ moderatorUserIds: [MODERATOR] }, { channels: [privateStaff] });
    expect(moderatorsOnly.config.intakeDraftApproverIds).toEqual([MODERATOR]);
  });

  it("fills in the Foglet liaison and staff names, plus the owner's names", async () => {
    const { config } = await resolve({}, { channels: [privateStaff] });
    expect(config.intakeLiaisonAgent).toBe("Apron Card");
    expect(config.intakeStaffNames).toEqual(["Brendan", "PhelpsGG", "Flippd", "bmanturner"]);
    const explicit = await resolve({ intakeLiaisonAgent: "Concierge", intakeStaffNames: ["Jo"] }, { channels: [privateStaff] });
    expect(explicit.config.intakeLiaisonAgent).toBe("Concierge");
    expect(explicit.config.intakeStaffNames).toEqual(["Jo", "bmanturner", "Brendan"]);
  });

  it("finds the intake forums by name, whatever their case", async () => {
    const { config, discord } = await resolve(
      {},
      {
        channels: [
          { id: "260000000000000001", type: 0, name: "bug-reports" },
          forum(BUG_FORUM, "Bug-Reports"),
          forum(FEATURE_FORUM, "FEATURE-REQUESTS"),
          privateStaff,
        ],
      },
    );
    expect(config.intakeForums).toEqual([
      { channelId: BUG_FORUM, kind: "bug" },
      { channelId: FEATURE_FORUM, kind: "feature" },
    ]);
    expect(config.intakeStaffChannelId).toBe(STAFF);
    expect(discord.created()).toEqual([]);
  });

  it("creates a missing forum", async () => {
    const { config, errors, discord } = await resolve({}, { channels: [forum(BUG_FORUM, "bug-reports"), privateStaff] });
    expect(errors).toEqual([]);
    expect(discord.created().map((call) => call.body)).toEqual([{ name: "feature-requests", type: 15 }]);
    expect(config.intakeForums).toEqual([
      { channelId: BUG_FORUM, kind: "bug" },
      { channelId: "250000000000000001", kind: "feature" },
    ]);
  });

  it("leaves intake off for a kind whose forum can't exist on a server without Community", async () => {
    const { config, errors, discord } = await resolve({}, { features: [], channels: [forum(BUG_FORUM, "bug-reports"), privateStaff] });
    expect(config.intakeForums).toEqual([{ channelId: BUG_FORUM, kind: "bug" }]);
    expect(errors).toEqual([expect.stringMatching(/^Feature request intake is off: .*Community/)]);
    expect(discord.created()).toEqual([]);
  });

  it("reports a forum it could not create", async () => {
    const { config, errors } = await resolve({}, { createStatus: 403 });
    expect(config.intakeForums).toEqual([]);
    expect(errors).toEqual([
      expect.stringContaining("Manage Channels"),
      expect.stringContaining("Manage Channels"),
    ]);
  });

  it("keeps explicit forums and staff channel without listing channels", async () => {
    const forums = [{ channelId: BUG_FORUM, kind: "bug" }];
    const { config, discord } = await resolve({ intakeForums: forums, intakeStaffChannelId: STAFF });
    expect(config.intakeForums).toEqual(forums);
    expect(config.intakeStaffChannelId).toBe(STAFF);
    expect(discord.calls.some((call) => call.path.endsWith("/channels"))).toBe(false);
  });

  it("creates the staff channel private: hidden from @everyone, open to the bot, moderators and approvers", async () => {
    const { config, discord } = await resolve(
      { moderatorUserIds: [MODERATOR], intakeDraftApproverIds: [APPROVER, MODERATOR] },
      { channels: [forum(BUG_FORUM, "bug-reports"), forum(FEATURE_FORUM, "feature-requests")] },
    );
    const [create] = discord.created();
    expect(create.body).toEqual({
      name: "liaison-drafts",
      type: 0,
      permission_overwrites: [
        { id: GUILD, type: 0, allow: "0", deny: String(VIEW) },
        { id: BOT, type: 1, allow: String(VIEW | SEND | HISTORY), deny: "0" },
        { id: MODERATOR, type: 1, allow: String(VIEW | HISTORY), deny: "0" },
        { id: APPROVER, type: 1, allow: String(VIEW | HISTORY), deny: "0" },
      ],
    });
    expect(config.intakeStaffChannelId).toBe("250000000000000001");
  });

  it("refuses an existing liaison-drafts that @everyone can see", async () => {
    const visible = [
      // Visible server-wide, no overwrite.
      { options: { channels: [{ id: STAFF, type: 0, name: "liaison-drafts", permission_overwrites: [] }] } },
      // Hidden server-wide, but the channel lets @everyone in.
      {
        options: {
          everyone: SEND,
          channels: [
            { id: STAFF, type: 0, name: "liaison-drafts", permission_overwrites: [{ id: GUILD, type: 0, allow: String(VIEW), deny: "0" }] },
          ],
        },
      },
    ];
    for (const { options } of visible) {
      const { config, errors, discord } = await resolve(
        { intakeForums: [{ channelId: BUG_FORUM, kind: "bug" }] },
        options,
      );
      expect(config.intakeStaffChannelId).toBe("");
      expect(errors).toEqual([expect.stringContaining("visible to @everyone")]);
      expect(discord.created()).toEqual([]);
    }
  });

  it("uses an existing liaison-drafts when @everyone can't see it server-wide", async () => {
    const { config, errors } = await resolve(
      { intakeForums: [{ channelId: BUG_FORUM, kind: "bug" }] },
      { everyone: SEND, channels: [{ id: STAFF, type: 0, name: "Liaison-Drafts", permission_overwrites: [] }] },
    );
    expect(errors).toEqual([]);
    expect(config.intakeStaffChannelId).toBe(STAFF);
  });
});

// ---------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------

function buildHost(discord: FakeDiscord, config: Record<string, unknown>, saved: Record<string, unknown> = {}): PluginContext {
  const state = new Map<string, unknown>(Object.entries(saved));
  return {
    config: { get: vi.fn(async () => config) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: { stateKey: string }) => state.get(key.stateKey) ?? null),
      set: vi.fn(async (key: { stateKey: string }, value: unknown) => void state.set(key.stateKey, value)),
      delete: vi.fn(async (key: { stateKey: string }) => void state.delete(key.stateKey)),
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
    http: { fetch: discord.fetch },
  } as unknown as PluginContext;
}

const TOKEN_ONLY = { discordBotTokenRef: { type: "secret_ref", secretId: SECRET_ID, version: "latest" } };

function definition(): Definition {
  return capturedDefinitions[capturedDefinitions.length - 1];
}

async function startWorker(
  profile: "full" | "community",
  config: Record<string, unknown>,
  options: ServerOptions = {},
  saved: Record<string, unknown> = {},
) {
  usePluginProfile(profile);
  const discord = fakeDiscord(options);
  const ctx = buildHost(discord, config, saved);
  await definition().setup!(ctx);
  await definition().onConfigChanged(config, { companyId: COMPANY });
  return { ctx, discord, gateway: gatewayConnects[gatewayConnects.length - 1] };
}

beforeEach(() => {
  _resetRuntimeForTests();
  _resetCompanyIdCache();
  gatewayConnects.length = 0;
});

afterEach(() => {
  _resetRuntimeForTests();
});

describe("community install with only its token", () => {
  it("passes validation", async () => {
    usePluginProfile("community");
    await expect(definition().onValidateConfig(TOKEN_ONLY)).resolves.toEqual({ ok: true });
    // Replies on with nothing else set: the staff channel and approvers are filled in at runtime.
    await expect(
      definition().onValidateConfig({
        ...TOKEN_ONLY,
        intakeForums: [{ channelId: BUG_FORUM, kind: "bug" }],
        intakePublicReplyMode: "draft",
      }),
    ).resolves.toEqual({ ok: true });
  });

  it("works out its server, moderator, forums and private staff channel, and keeps replies off", async () => {
    const { discord } = await startWorker("community", TOKEN_ONLY);
    expect(discord.created().map((call) => call.body?.name)).toEqual(["bug-reports", "feature-requests", "liaison-drafts"]);
    const rt = _getRuntimeForTests()!;
    expect(rt.defaultGuildId).toBe(GUILD);
    expect([...rt.cmdCtx.moderatorUserIds]).toEqual([OWNER]);
    expect([...rt.intakeSettings!.approverIds]).toEqual([OWNER]);
    expect([...rt.intakeSettings!.forums.values()].map((f) => [f.kind, f.liaisonAgent, f.publicReplyMode])).toEqual([
      ["bug", "Apron Card", "off"],
      ["feature", "Apron Card", "off"],
    ]);
    expect(rt.intakeSettings!.staffChannelId).toBe("250000000000000003");
    // The moderators' /community is registered in the server it found.
    expect(discord.calls).toContainEqual(
      expect.objectContaining({ method: "PUT", path: `/applications/${APP}/guilds/${GUILD}/commands` }),
    );
    expect(await definition().onHealth()).toEqual({ status: "ok" });
  });

  it("in no server, reports the invite link through health and runs no intake until it joins one", async () => {
    const { discord } = await startWorker("community", TOKEN_ONLY, { guilds: [] });
    const health = await definition().onHealth();
    expect(health.status).toBe("degraded");
    expect(health.message).toContain(`permissions=${COMMUNITY_BOT_PERMISSIONS}`);
    expect(health.details?.issue).toBe("discord-community-setup");
    expect(_getRuntimeForTests()!.intake).toBeNull();
    expect(discord.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("refuses a public liaison-drafts: drafts have nowhere to go, so public replies stay off", async () => {
    const config = { ...TOKEN_ONLY, intakePublicReplyMode: "draft" };
    const { discord } = await startWorker("community", config, {
      channels: [
        forum(BUG_FORUM, "bug-reports"),
        forum(FEATURE_FORUM, "feature-requests"),
        { id: STAFF, type: 0, name: "liaison-drafts", permission_overwrites: [] },
      ],
    });
    const rt = _getRuntimeForTests()!;
    expect(rt.intakeSettings!.staffChannelId).toBeNull();
    expect([...rt.intakeSettings!.forums.values()].map((f) => f.publicReplyMode)).toEqual(["off", "off"]);
    expect(discord.created()).toEqual([]);
    const health = await definition().onHealth();
    expect(health.status).toBe("degraded");
    expect(health.message).toContain("visible to @everyone");
  });

  it("works its settings out again on a later READY, not on the connection's first", async () => {
    const { gateway, discord } = await startWorker("community", TOKEN_ONLY, { guilds: [] });
    const listings = () => discord.calls.filter((call) => call.path === "/users/@me/guilds").length;
    expect(listings()).toBe(1);
    await gateway.options.onReady!();
    expect(listings()).toBe(1);
    await gateway.options.onReady!();
    expect(listings()).toBe(2);
  });

  it("stopped, creates nothing, and creates its channels once a moderator resumes it", async () => {
    const stopped = { community_kill_switch: { stopped: true, by: OWNER, at: "2026-12-26T09:00:00.000Z" } };
    const { gateway, discord } = await startWorker("community", TOKEN_ONLY, {}, stopped);
    // The kill switch refuses every channel creation before it reaches Discord.
    expect(discord.created()).toEqual([]);
    expect(_getRuntimeForTests()!.intake).toBeNull();
    expect((await definition().onHealth()).message).toContain("/community resume");

    const resumed = await gateway.onInteraction({
      type: 2,
      id: "interaction-1",
      application_id: APP,
      token: "interaction-token",
      data: { name: "community", options: [{ type: 1, name: "resume" }] },
      member: { user: { id: OWNER, username: "bmanturner" } },
    });
    expect(JSON.stringify(resumed)).toContain("can send again");
    await vi.waitFor(() => expect(_getRuntimeForTests()!.intake).not.toBeNull());
    expect(discord.created().map((call) => call.body?.name)).toEqual(["bug-reports", "feature-requests", "liaison-drafts"]);
    expect(_getRuntimeForTests()!.intakeSettings!.staffChannelId).toBe("250000000000000003");
    expect(await definition().onHealth()).toEqual({ status: "ok" });
  });

  it("sets itself up when it joins its first server", async () => {
    const options: ServerOptions = { guilds: [] };
    const { gateway, discord } = await startWorker("community", TOKEN_ONLY, options);
    expect(_getRuntimeForTests()!.intake).toBeNull();
    // Invited: the gateway delivers the new server.
    options.guilds!.push({ id: GUILD, name: "Foglet" });
    await gateway.options.onGuildCreate!();
    const rt = _getRuntimeForTests()!;
    expect(rt.defaultGuildId).toBe(GUILD);
    expect(rt.intake).not.toBeNull();
    expect(await definition().onHealth()).toEqual({ status: "ok" });
    // Further servers joined do not run it again.
    const before = discord.calls.length;
    await gateway.options.onGuildCreate!();
    expect(discord.calls.length).toBe(before);
  });
});

describe("team install", () => {
  it("works nothing out: no server lookup, no channels created, and the default channel is still required", async () => {
    const config = { ...TOKEN_ONLY, defaultChannelId: "1490608926423646298" };
    const { discord, gateway } = await startWorker("full", config);
    expect(discord.calls.filter((call) => /^\/(users|guilds)\//.test(call.path))).toEqual([]);
    const rt = _getRuntimeForTests()!;
    expect(rt.defaultGuildId).toBeNull();
    expect(rt.cmdCtx.moderatorUserIds.size).toBe(0);
    expect(rt.intake).toBeNull();
    expect(gateway.options.onReady).toBeUndefined();
    await expect(definition().onValidateConfig(TOKEN_ONLY)).resolves.toMatchObject({
      ok: false,
      errors: [expect.stringContaining("defaultChannelId is required")],
    });
  });
});
