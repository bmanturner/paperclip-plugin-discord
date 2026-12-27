import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The community install: the public-server bot runs forum intake and the
// liaison reply tool only, whatever its stored settings say.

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
  connectGateway: vi.fn(async (_ctx: any, _token: string, onInteraction: any, onMessage: any, options: any) => {
    const record = { onInteraction, onMessage, options, close: () => {} };
    gatewayConnects.push(record);
    return record;
  }),
}));

import { _resetRuntimeForTests, usePluginProfile } from "../src/worker.js";
import { _resetCompanyIdCache } from "../src/company-resolver.js";
import communityManifest from "../src/community-manifest.js";
import fullManifest from "../src/manifest.js";
import { SLASH_COMMANDS } from "../src/commands.js";
import { COMMUNITY_COMMAND } from "../src/community-command.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const SECRET_ID = "33333333-3333-3333-3333-333333333333";
const GUILD = "100000000000000001";
const FORUM = "200000000000000001";
const MODERATOR = "300000000000000001";

/** A stored config that asks for every feature the community bot must not run. */
function everythingOn(overrides: Record<string, unknown> = {}) {
  return {
    discordBotTokenRef: { type: "secret_ref", secretId: SECRET_ID, version: "latest" },
    defaultChannelId: "1490608926423646298",
    defaultGuildId: GUILD,
    moderatorUserIds: [MODERATOR],
    enableCommands: true,
    enableInbound: true,
    enableEscalations: true,
    enableIntelligence: true,
    intelligenceChannelIds: ["400000000000000001"],
    enableCustomCommands: true,
    enableProactiveSuggestions: true,
    notifyOnIssueCreated: true,
    notifyOnIssueDone: true,
    notifyOnApprovalCreated: true,
    notifyOnAgentError: true,
    notifyOnAgentRun: true,
    digestMode: "daily",
    intakeForums: [{ channelId: FORUM, kind: "bug" }],
    ...overrides,
  };
}

function buildHost() {
  const ctx = {
    config: { get: vi.fn(async () => everythingOn()) },
    secrets: { resolve: vi.fn(async () => "discord-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
    metrics: { write: vi.fn() },
    activity: { log: vi.fn() },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: { on: vi.fn(), emit: vi.fn() },
    companies: { get: vi.fn(async () => ({ id: COMPANY, issuePrefix: "FOG" })) },
    agents: { list: vi.fn(async () => []) },
    issues: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => null),
      create: vi.fn(),
      listComments: vi.fn(async () => []),
      createComment: vi.fn(),
      requestWakeup: vi.fn(),
    },
    http: {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ id: "500000000000000001" }),
        text: async () => "",
      })),
    },
  } as any;
  // Discord calls use native fetch (src/discord-api.ts); route them to the fake Discord.
  {
    const otherFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      String(url).startsWith("https://discord.com/") ? ctx.http.fetch(url, init) : otherFetch(url, init),
    );
  }
  return ctx;
}

function definition(): any {
  return capturedDefinitions[capturedDefinitions.length - 1];
}

/** Bodies of the guild command overwrites the worker sent to Discord. */
function commandRegistrations(ctx: any): unknown[] {
  return ctx.http.fetch.mock.calls
    .filter(([url, init]: any[]) => String(url).includes(`/guilds/${GUILD}/commands`) && init?.method === "PUT")
    .map(([, init]: any[]) => JSON.parse(init.body));
}

async function start(profile: "full" | "community", config: Record<string, unknown>) {
  usePluginProfile(profile);
  const ctx = buildHost();
  await definition().setup(ctx);
  await definition().onConfigChanged(config, { companyId: COMPANY });
  return { ctx, gateway: gatewayConnects[gatewayConnects.length - 1] };
}

const acpSpawn = {
  type: 2,
  data: {
    name: "acp",
    options: [{ name: "spawn", options: [{ name: "agent", value: "Backbox" }, { name: "task", value: "rm -rf" }] }],
  },
  member: { user: { id: MODERATOR, username: "brendan" } },
  channel_id: "1490608926423646298",
};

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

describe("community install", () => {
  it("registers only the liaison's reply, triage, escalate and view-attachment tools, the intake sweep and the triage-comment event, and no actions or data handlers", async () => {
    const { ctx } = await start("community", everythingOn());
    expect(ctx.tools.register.mock.calls.map((call: any[]) => call[0])).toEqual([
      "discord_intake_reply",
      "discord_intake_triage",
      "discord_intake_escalate",
      "discord_intake_view_attachment",
    ]);
    expect(ctx.jobs.register.mock.calls.map((call: any[]) => call[0])).toEqual(["discord-intake-sweep"]);
    expect(ctx.actions.register).not.toHaveBeenCalled();
    expect(ctx.data.register).not.toHaveBeenCalled();
    expect(ctx.events.on.mock.calls.map((call: any[]) => call[0])).toEqual(["plugin.stopping", "issue.comment.created"]);
  });

  it("connects with the direct-message intent (for the one-time redirect) but no voice, and registers exactly the moderators' /community command", async () => {
    const { ctx, gateway } = await start("community", everythingOn());
    expect(gateway.options.listenForMessages).toBe(true);
    expect(gateway.options.listenForDirectMessages).toBe(true);
    expect(gateway.options.enableVoice).toBe(false);
    expect(commandRegistrations(ctx)).toEqual([[COMMUNITY_COMMAND]]);
    const [[registered]] = commandRegistrations(ctx) as Array<Array<typeof COMMUNITY_COMMAND>>;
    // Hidden from members without Manage Messages; the worker still checks moderator IDs.
    expect(registered.name).toBe("community");
    expect(registered.default_member_permissions).toBe("8192");
    expect(registered.dm_permission).toBe(false);
  });

  it("answers /community from a moderator ID only, though every other command is off", async () => {
    const { gateway } = await start("community", everythingOn());
    const status = (userId: string) => ({
      type: 2,
      data: { name: "community", options: [{ type: 1, name: "status" }] },
      member: { user: { id: userId, username: "brendan" } },
    });
    expect(await gateway.onInteraction(status(MODERATOR))).toMatchObject({
      type: 4,
      data: { flags: 64, content: expect.stringContaining("is running") },
    });
    expect(await gateway.onInteraction(status("300000000000000002"))).toMatchObject({
      type: 4,
      data: { flags: 64, content: expect.stringContaining("Only the community bot's moderators") },
    });
  });

  it("refuses /acp spawn and every other command, even from a moderator", async () => {
    const { ctx, gateway } = await start("community", everythingOn());
    ctx.http.fetch.mockClear();
    const response = await gateway.onInteraction(acpSpawn);
    expect(response).toMatchObject({ type: 4, data: { content: expect.stringContaining("turned off") } });
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("refuses button clicks", async () => {
    const { ctx, gateway } = await start("community", everythingOn());
    ctx.http.fetch.mockClear();
    const response = await gateway.onInteraction({
      type: 3,
      data: { custom_id: "approval_approve_44444444-4444-4444-4444-444444444444" },
      member: { user: { id: MODERATOR, username: "brendan" } },
    });
    expect(response).toMatchObject({ type: 4, data: { content: expect.stringContaining("isn't available") } });
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("does not answer a direct message while no feature forum is configured", async () => {
    const { ctx, gateway } = await start("community", everythingOn());
    ctx.http.fetch.mockClear();
    await gateway.onMessage({
      id: "600000000000000001",
      channel_id: "700000000000000001",
      type: 0,
      content: "help",
      author: { id: "800000000000000001", username: "stranger" },
    });
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("files forum posts under its own plugin id", async () => {
    const { ctx, gateway } = await start("community", everythingOn());
    ctx.http.fetch.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: "500000000000000001", content: "it broke", author: { id: "u1", username: "casey" } }),
      text: async () => "",
    }));
    ctx.issues.create.mockImplementation(async (input: any) => ({ ...input, id: "issue-1", identifier: "FOG-1" }));
    await gateway.options.onThreadCreate({
      id: "500000000000000001",
      guild_id: GUILD,
      parent_id: FORUM,
      name: "Crash",
      newly_created: true,
    });
    expect(ctx.issues.create).toHaveBeenCalledWith(
      expect.objectContaining({ originKind: "plugin:paperclip-plugin-discord-community:forum-intake" }),
    );
  });

  it("refuses every interactions-webhook delivery", async () => {
    const { ctx } = await start("community", everythingOn({ discordPublicKey: "a".repeat(64) }));
    ctx.http.fetch.mockClear();
    await expect(
      definition().onWebhook({
        endpointKey: "discord-interactions",
        headers: {},
        rawBody: JSON.stringify({ type: 3, data: { custom_id: "approval_approve_x" } }),
        parsedBody: {},
        requestId: "req-1",
      }),
    ).rejects.toThrow(/no interactions webhook/);
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("starts without a default channel", async () => {
    const { defaultChannelId: _unused, ...withoutChannel } = everythingOn();
    const { gateway } = await start("community", withoutChannel);
    expect(gateway).toBeDefined();
  });

  it("passes the settings check with only the settings its form offers", async () => {
    const properties = communityManifest.instanceConfigSchema?.properties;
    const offered = properties && typeof properties === "object" ? Object.keys(properties) : [];
    expect(offered).toContain("discordBotTokenRef");
    const formConfig = Object.fromEntries(Object.entries(everythingOn()).filter(([key]) => offered.includes(key)));
    usePluginProfile("community");
    expect(await definition().onValidateConfig(formConfig)).toEqual({ ok: true });
    // The team bot posts notifications, so it still needs its default channel.
    usePluginProfile("full");
    expect(await definition().onValidateConfig(formConfig)).toEqual({
      ok: false,
      errors: ["[paperclip-plugin-discord] defaultChannelId is required"],
    });
  });

  it("is a separate plugin that declares only the intake surface", () => {
    expect(communityManifest.id).not.toBe(fullManifest.id);
    expect(communityManifest.webhooks).toEqual([]);
    expect(communityManifest.jobs?.map((job) => job.jobKey)).toEqual(["discord-intake-sweep"]);
    expect(communityManifest.tools?.map((tool) => tool.name)).toEqual([
      "discord_intake_reply",
      "discord_intake_triage",
      "discord_intake_escalate",
      "discord_intake_view_attachment",
    ]);
    // What intake, the outbox audit, purges and the kill switch need, and nothing that runs agents.
    expect(communityManifest.capabilities).toEqual(
      expect.arrayContaining([
        "issues.update",
        "issue.documents.read",
        "issue.documents.write",
        "agents.pause",
        "activity.log.write",
        "jobs.schedule",
      ]),
    );
    for (const capability of [
      "agents.invoke",
      "agents.resume",
      "agent.sessions.create",
      "agent.sessions.send",
      "webhooks.receive",
      "events.emit",
    ]) {
      expect(communityManifest.capabilities).not.toContain(capability);
    }
    const settings = Object.keys((communityManifest.instanceConfigSchema as any).properties);
    expect(settings).not.toContain("enableCommands");
    expect(settings).not.toContain("paperclipBoardApiKeyRef");
    expect(settings).toContain("intakeForums");
  });
});

describe("enableCommands on the team install", () => {
  it("clears the guild's slash commands and refuses commands when off", async () => {
    const { ctx, gateway } = await start("full", everythingOn({ enableCommands: false }));
    expect(commandRegistrations(ctx)).toEqual([[]]);
    ctx.http.fetch.mockClear();
    const response = await gateway.onInteraction(acpSpawn);
    expect(response).toMatchObject({ type: 4, data: { content: expect.stringContaining("turned off") } });
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("registers the slash commands when on", async () => {
    const { ctx, gateway } = await start("full", everythingOn());
    expect(commandRegistrations(ctx)).toEqual([SLASH_COMMANDS]);
    expect(gateway.options.listenForDirectMessages).toBe(true);
  });
});
