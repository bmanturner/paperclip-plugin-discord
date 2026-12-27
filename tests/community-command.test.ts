import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  COMMUNITY_COMMAND,
  handleCommunityCommand,
  isCommunityCommand,
  type CommunityCommandDeps,
  type CommunityInteraction,
} from "../src/community-command.js";
import { KillSwitch } from "../src/kill-switch.js";
import { setDiscordSendGate } from "../src/discord-api.js";
import type { ForgetReport, ForumIntake } from "../src/forum-intake.js";
import type { OpenPost } from "../src/post-status.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const MODERATOR = "300000000000000001";
const STRANGER = "300000000000000009";
const MEMBER = "800000000000000001";
const THREAD = "500000000000000001";
const APP = "700000000000000001";
const TOKEN = "aW50ZXJhY3Rpb24.tok-en_1";

type ReplyShape = { type: number; data: { content?: string; flags?: number; allowed_mentions?: unknown } };

function makeCtx() {
  const fake = {
    state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    agents: { pause: vi.fn(async (id: string) => ({ id, status: "paused" })) },
    http: { fetch: vi.fn(async () => new Response(JSON.stringify({ id: "1" }), { status: 200 })) },
  };
  // Discord is called with the runtime's fetch (src/discord-api.ts).
  vi.stubGlobal("fetch", fake.http.fetch);
  // Only what /community touches.
  return { ctx: fake as unknown as PluginContext, fake };
}

function makeIntake(
  overrides: Partial<
    Record<"liaisonAgentIds" | "forgetUser" | "releaseThread" | "wakeOwedThreads" | "setupProblems" | "lastCatchUp" | "openPosts", unknown>
  > = {},
) {
  const fake = {
    lastCatchUp: null,
    catchUp: vi.fn(async () => {}),
    liaisonAgentIds: vi.fn(async () => ["agent-2"]),
    openPosts: vi.fn(async (): Promise<OpenPost[]> => []),
    forgetUser: vi.fn(
      async (): Promise<ForgetReport> => ({ threads: 2, threadsPurged: 1, messagesRemoved: 3, verified: true, problems: [] }),
    ),
    releaseThread: vi.fn(async () => "Released: filed as a normal report (FOG-9 in Paperclip)."),
    wakeOwedThreads: vi.fn(async () => {}),
    ...overrides,
  };
  return { intake: fake as unknown as ForumIntake, fake };
}

function command(sub: string, userId = MODERATOR, options: Array<{ name: string; value: unknown }> = [], extra = {}) {
  return {
    type: 2,
    application_id: APP,
    token: TOKEN,
    data: { name: "community", options: [{ type: 1, name: sub, options }] },
    member: { user: { id: userId, username: "brendan" } },
    ...extra,
  } satisfies CommunityInteraction & Record<string, unknown>;
}

let ks: KillSwitch;
let host: ReturnType<typeof makeCtx>;
let intake: ReturnType<typeof makeIntake>;

function deps(overrides: Partial<CommunityCommandDeps> = {}): CommunityCommandDeps {
  return {
    ctx: host.ctx,
    companyId: COMPANY,
    token: "bot-token",
    killSwitch: ks,
    intake: intake.intake,
    moderatorIds: new Set([MODERATOR]),
    ...overrides,
  };
}

async function run(interaction: CommunityInteraction, overrides: Partial<CommunityCommandDeps> = {}): Promise<ReplyShape> {
  return (await handleCommunityCommand(deps(overrides), interaction)) as ReplyShape;
}

/** The deferred result the command edited into the moderator's private reply. */
async function followUp(): Promise<{ url: string; body: { content: string; allowed_mentions: unknown } }> {
  await vi.waitFor(() => expect(host.fake.http.fetch).toHaveBeenCalled());
  const [url, init] = host.fake.http.fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(init.method).toBe("PATCH");
  return { url, body: JSON.parse(String(init.body)) };
}

beforeEach(async () => {
  host = makeCtx();
  intake = makeIntake();
  ks = new KillSwitch();
  await ks.load(host.ctx, COMPANY);
  // The worker installs the gate on the community install; the follow-up must pass it.
  setDiscordSendGate(ks.gate);
});

afterEach(() => {
  setDiscordSendGate(null);
  vi.unstubAllGlobals();
});

describe("/community", () => {
  it("is visible to Manage Messages by default and never offered in DMs", () => {
    expect(COMMUNITY_COMMAND.default_member_permissions).toBe("8192");
    expect(COMMUNITY_COMMAND.dm_permission).toBe(false);
    expect(COMMUNITY_COMMAND.options.map((o) => o.name)).toEqual(["stop", "resume", "status", "forget", "release"]);
    expect(isCommunityCommand(command("status"))).toBe(true);
    expect(isCommunityCommand({ type: 2, data: { name: "acp" } })).toBe(false);
    expect(isCommunityCommand({ type: 3, data: { name: "community" } })).toBe(false);
  });

  it.each(["stop", "resume", "status", "forget", "release"])("refuses %s from anyone off the moderator list", async (sub) => {
    // Same username and display as the moderator, different Discord user ID.
    const response = await run(command(sub, STRANGER, [{ name: "user", value: MEMBER }]));
    expect(response).toMatchObject({ type: 4, data: { flags: 64, content: expect.stringContaining("moderators") } });
    expect(ks.current).toBe("running");
    expect(host.fake.agents.pause).not.toHaveBeenCalled();
    expect(host.fake.state.set).not.toHaveBeenCalled();
    expect(intake.fake.forgetUser).not.toHaveBeenCalled();
    expect(host.fake.http.fetch).not.toHaveBeenCalled();
  });

  it("refuses a caller with no user ID, and a moderator ID claimed only in the username", async () => {
    expect((await run({ type: 2, data: { name: "community", options: [{ name: "stop" }] } })).data.content).toMatch(/moderators/);
    const spoof = command("stop", STRANGER, [], { member: { user: { id: STRANGER, username: MODERATOR } } });
    expect((await run(spoof)).data.content).toMatch(/moderators/);
    expect(ks.current).toBe("running");
  });

  it("stop: blocks sends at once, saves, and pauses each liaison agent", async () => {
    intake.fake.liaisonAgentIds.mockResolvedValue(["agent-2", "agent-3"]);
    const response = await run(command("stop"));
    expect(ks.current).toBe("stopped");
    expect(ks.gate("POST", `/channels/${THREAD}/messages`)).not.toBeNull();
    expect(host.fake.state.set).toHaveBeenCalledWith(
      expect.objectContaining({ stateKey: "community_kill_switch" }),
      expect.objectContaining({ stopped: true, by: MODERATOR }),
    );
    expect(host.fake.agents.pause.mock.calls).toEqual([
      ["agent-2", COMPANY],
      ["agent-3", COMPANY],
    ]);
    expect(response).toMatchObject({ type: 4, data: { flags: 64, allowed_mentions: { parse: [] } } });
    expect(response.data.content).toMatch(/^Stopped\./);
    expect(response.data.content).toContain("Paused the liaison agents");
  });

  it("stop: reports a liaison agent that could not be paused, and stays stopped", async () => {
    host.fake.agents.pause.mockRejectedValueOnce(new Error("agent is terminated"));
    const response = await run(command("stop"));
    expect(ks.current).toBe("stopped");
    expect(response.data.content).toContain("could not be paused");
    expect(response.data.content).toContain("Pause it in Paperclip now");
    expect(host.fake.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("could not pause"),
      expect.objectContaining({ agentId: "agent-2" }),
    );
  });

  it("stop: warns when the stop could not be saved, and still pauses", async () => {
    host.fake.state.set.mockRejectedValueOnce(new Error("write failed"));
    const response = await run(command("stop"));
    expect(ks.current).toBe("stopped");
    expect(response.data.content).toContain("could not be saved");
    expect(host.fake.agents.pause).toHaveBeenCalledWith("agent-2", COMPANY);
  });

  it("stop: works with forum intake off", async () => {
    expect((await run(command("stop"), { intake: null })).data.content).toContain("No liaison agent");
    expect(ks.current).toBe("stopped");
  });

  it("stop: an unreadable liaison list is a warning to pause by hand, never 'nothing to pause'", async () => {
    intake.fake.liaisonAgentIds.mockRejectedValueOnce(new Error("agents list down"));
    const content = (await run(command("stop"))).data.content;
    expect(ks.current).toBe("stopped");
    expect(content).not.toContain("No liaison agent");
    expect(content).toContain("could not look up the liaison agents");
    expect(content).toContain("Pause them in Paperclip now");
  });

  it("stop: pauses the liaison without waiting for a slow save", async () => {
    const save = Promise.withResolvers<undefined>();
    host.fake.state.set.mockReturnValueOnce(save.promise);
    const stopping = run(command("stop"));
    await vi.waitFor(() => expect(host.fake.agents.pause).toHaveBeenCalledWith("agent-2", COMPANY));
    expect(ks.current).toBe("stopped");
    save.resolve(undefined);
    expect((await stopping).data.content).toMatch(/^Stopped\./);
  });

  it("resume: sending is back on once saved; the agent stays paused", async () => {
    await run(command("stop"));
    host.fake.agents.pause.mockClear();
    const response = await run(command("resume"));
    expect(ks.current).toBe("running");
    expect(ks.gate("POST", `/channels/${THREAD}/messages`)).toBeNull();
    expect(response.data.content).toContain("can send again");
    expect(response.data.content).toContain("filing forum posts it missed while stopped or offline");
    expect(response.data.content).toContain("stays paused");
    expect(host.fake.agents.pause).not.toHaveBeenCalled();
    expect(intake.fake.catchUp).toHaveBeenCalledTimes(1);
  });

  it("resume: a failed save leaves the bot stopped", async () => {
    await run(command("stop"));
    host.fake.state.set.mockRejectedValueOnce(new Error("write failed"));
    const response = await run(command("resume"));
    expect(ks.current).toBe("stopped");
    expect(response.data.content).toContain("stays stopped");
    expect(intake.fake.catchUp).not.toHaveBeenCalled();
  });

  it("status: running, stopped (with who and when), and unreadable", async () => {
    expect((await run(command("status"))).data.content).toMatch(/is running/);
    await run(command("stop"));
    const stopped = (await run(command("status"))).data.content;
    expect(stopped).toMatch(/is stopped/);
    expect(stopped).toContain(`Discord user ID ${MODERATOR}`);

    const unread = new KillSwitch();
    expect((await run(command("status"), { killSwitch: unread })).data.content).toMatch(/could not read its saved state/);
  });

  it("status: says what the last check for posts made while offline found", async () => {
    expect((await run(command("status"))).data.content).toBe(
      "The community bot is running.\nPosts made while the bot was offline: not checked yet since it started.\n\nNo open forum posts are tracked.",
    );
    const checked = makeIntake({
      lastCatchUp: {
        at: "2026-12-27T05:00:00.000Z",
        pickedUp: 25,
        waiting: 3,
        problems: ["The bot can't open the bug forum (channel 200000000000000001)."],
      },
    });
    expect((await run(command("status"), { intake: checked.intake })).data.content).toBe(
      [
        "The community bot is running.",
        "Posts made while the bot was offline: last checked 2026-12-27T05:00:00.000Z, 25 picked up.",
        "3 more are waiting: the next check files them, after the bot reconnects or a moderator runs /community resume.",
        "Problems in that check:",
        "- The bot can't open the bug forum (channel 200000000000000001).",
        "",
        "No open forum posts are tracked.",
      ].join("\n"),
    );
    expect((await run(command("status"), { intake: null })).data.content).toBe("The community bot is running.");
  });

  it("status: lists the setup problems found when the bot started", async () => {
    const misnamed = makeIntake({ setupProblems: ['The liaison agent "Apron" matches no agent.'] });
    const content = (await run(command("status"), { intake: misnamed.intake })).data.content;
    expect(content).toMatch(/^The community bot is running\./);
    expect(content).toContain('\nSetup problems found when the bot started:\n- The liaison agent "Apron" matches no agent.');
  });

  it("status: lists each open post's status reaction as a thread link, capped to fit one message", async () => {
    expect((await run(command("status"))).data.content).toContain("\n\nNo open forum posts are tracked.");

    const posts: OpenPost[] = [
      { threadId: THREAD, status: "need_info", at: "2026-12-26T09:00:00.000Z" },
      ...Array.from({ length: 21 }, (_, i) => ({ threadId: `5000000000000001${String(i).padStart(2, "0")}`, status: "seen" as const, at: "2026-12-26T10:00:00.000Z" })),
    ];
    const busy = makeIntake({ openPosts: vi.fn(async () => posts) });
    const content = (await run(command("status"), { intake: busy.intake })).data.content!;
    expect(content).toContain(`\n\nOpen forum posts (22):\n❓ Need more info: <#${THREAD}> since <t:1798275600:R>\n👀 Seen: <#500000000000000100>`);
    expect(content).toMatch(/\n…and 2 more\.$/);
    expect(content.length).toBeLessThan(2000);

    const broken = makeIntake({ openPosts: vi.fn(async () => Promise.reject(new Error("state down"))) });
    expect((await run(command("status"), { intake: broken.intake })).data.content).toMatch(/Could not read the open posts/);
  });

  it("forget: defers, purges, and edits the verified result into the private reply, even while stopped", async () => {
    await run(command("stop"));
    const response = await run(command("forget", MODERATOR, [{ name: "user", value: MEMBER }]));
    expect(response).toEqual({ type: 5, data: { flags: 64 } });
    const { url, body } = await followUp();
    expect(url).toBe(`https://discord.com/api/v10/webhooks/${APP}/${TOKEN}/messages/@original`);
    expect(intake.fake.forgetUser).toHaveBeenCalledWith(MEMBER);
    expect(body.content).toContain(`Discord user ID ${MEMBER}`);
    expect(body.content).toContain("2 threads checked, 1 of their posts purged whole, 3 other messages purged");
    expect(body.content).toContain("Confirmed");
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it("forget: an unverified read-back is reported as not confirmed", async () => {
    intake.fake.forgetUser.mockResolvedValueOnce({
      threads: 1,
      threadsPurged: 0,
      messagesRemoved: 1,
      verified: false,
      problems: ["thread 5: the discord-thread document still holds a copy"],
    });
    await run(command("forget", MODERATOR, [{ name: "user", value: MEMBER }]));
    const { body } = await followUp();
    expect(body.content).toContain("Not confirmed");
    expect(body.content).toContain("discord-thread document still holds a copy");
  });

  it("forget: a failure is reported, not swallowed", async () => {
    intake.fake.forgetUser.mockRejectedValueOnce(new Error("state store down"));
    await run(command("forget", MODERATOR, [{ name: "user", value: MEMBER }]));
    expect((await followUp()).body.content).toBe("Failed: state store down");
  });

  it("forget: needs a member, and forum intake", async () => {
    expect((await run(command("forget", MODERATOR, [{ name: "user", value: "casey" }]))).data.content).toMatch(/Pick the member/);
    expect((await run(command("forget", MODERATOR, [{ name: "user", value: MEMBER }]), { intake: null })).data.content).toMatch(
      /nothing is stored/,
    );
    expect(intake.fake.forgetUser).not.toHaveBeenCalled();
  });

  it("release: defers and edits in the result, even while stopped", async () => {
    await run(command("stop"));
    const response = await run(command("release", MODERATOR, [{ name: "thread", value: THREAD }]));
    expect(response).toEqual({ type: 5, data: { flags: 64 } });
    const { body } = await followUp();
    expect(intake.fake.releaseThread).toHaveBeenCalledWith(THREAD);
    expect(body.content).toContain("Released: filed as a normal report");
  });

  it("release: needs a thread", async () => {
    expect((await run(command("release", MODERATOR, [{ name: "thread", value: "general" }]))).data.content).toMatch(/Pick the paused/);
    expect(intake.fake.releaseThread).not.toHaveBeenCalled();
  });

  it("answers inline when the interaction has no token to follow up with", async () => {
    const response = await run(
      command("release", MODERATOR, [{ name: "thread", value: THREAD }], { application_id: undefined, token: undefined }),
    );
    expect(response).toMatchObject({ type: 4, data: { flags: 64, content: expect.stringContaining("Released") } });
    expect(host.fake.http.fetch).not.toHaveBeenCalled();
  });

  it("refuses an unknown subcommand", async () => {
    expect((await run(command("explode"))).data.content).toBe("Unknown /community command.");
  });
});
