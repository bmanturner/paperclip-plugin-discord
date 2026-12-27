import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { HostAccess, hostAccess, withHostAccess } from "../src/host-access.js";
import { fakeInvocationHost } from "./host-fidelity.js";
import { buildHost, LIAISON, makeIntake, type Host } from "./intake-rig.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Let every pending callback and timer-free continuation run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe("HostAccess", () => {
  it("keeps background work and tool calls apart, and lets each run alongside its own kind", async () => {
    const access = new HostAccess();
    const log: string[] = [];
    const job = (name: string, gate: Promise<void>) => async () => {
      log.push(`${name} start`);
      await gate;
      log.push(`${name} end`);
    };
    const bg1 = deferred();
    const bg2 = deferred();
    const tool1 = deferred();
    const tool2 = deferred();
    const late = deferred();

    const running = [
      access.background("bg1", job("bg1", bg1.promise)),
      access.background("bg2", job("bg2", bg2.promise)),
    ];
    await settle();
    expect(log).toEqual(["bg1 start", "bg2 start"]);

    // A tool call waits for both background jobs; nothing new starts meanwhile.
    running.push(access.tool(job("tool1", tool1.promise)));
    running.push(access.background("late", job("late", late.promise)));
    await settle();
    expect(log).toEqual(["bg1 start", "bg2 start"]);
    expect(access.admitsBackground()).toBe(false);

    bg1.resolve();
    await settle();
    expect(log).not.toContain("tool1 start");
    bg2.resolve();
    await settle();
    expect(log.slice(-1)).toEqual(["tool1 start"]);

    // A second tool call runs next to the first.
    running.push(access.tool(job("tool2", tool2.promise)));
    await settle();
    expect(log.slice(-1)).toEqual(["tool2 start"]);

    tool1.resolve();
    await settle();
    expect(log).not.toContain("late start");
    tool2.resolve();
    await settle();
    expect(log.slice(-1)).toEqual(["late start"]);
    late.resolve();
    await Promise.all(running);
    expect(access.admitsBackground()).toBe(true);
  });

  it("retries a background host call the host refused as outside an invocation, and gives up after the limit", async () => {
    // Another invocation (not a tool call this gate knows of) holds the host.
    const host = fakeInvocationHost();
    let clock = 0;
    const access = new HostAccess({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await settle();
      },
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const saved: unknown[] = [];
    const ctx = withHostAccess(
      host.scope({ logger, state: { set: async (_key: unknown, value: unknown) => void saved.push(value) } }) as unknown as PluginContext,
      access,
    );

    const release = host.holdToolCall();
    const write = access.background("a test job", () => ctx.state.set({ scopeKind: "instance", stateKey: "k" }, "v"));
    await settle();
    release();
    await write;
    expect(saved).toEqual(["v"]);
    expect(host.refused.length).toBeGreaterThan(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain("state.set from a test job");

    host.holdToolCall();
    await expect(
      access.background("a test job", () => ctx.state.set({ scopeKind: "instance", stateKey: "k" }, "w")),
    ).rejects.toThrow("invocation scope");
    expect(clock).toBeGreaterThan(30_000);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("gave up"), expect.anything());
    expect(saved).toEqual(["v"]);
  });
});

describe("forum intake behind the gate, on a host that enforces invocation scope", () => {
  let rig: Host;
  let host: ReturnType<typeof fakeInvocationHost>;
  let access: HostAccess;
  let ctx: PluginContext;

  beforeEach(() => {
    rig = buildHost();
    host = fakeInvocationHost();
    // The worker's own gate: the intake also starts background work through it (deferred and owed wakes).
    access = hostAccess;
    ctx = withHostAccess(host.scope(rig.ctx) as unknown as PluginContext, access);
    vi.stubGlobal("fetch", rig.discord.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A filed post, filed while nothing else ran. */
  async function filed() {
    const intake = makeIntake(ctx);
    const post = rig.discord.newPost();
    await access.background("thread create", () => intake.handleThreadCreate(post as never));
    const issue = rig.issues[0]!;
    rig.wakes.length = 0;
    return { intake, threadId: post.id as string, issue };
  }

  /** The liaison's reply, as an agent's tool call on the host. */
  function liaisonReply(intake: ReturnType<typeof makeIntake>, task: string) {
    return host.toolCall(() => access.tool(() => intake.communityReply({ agentId: LIAISON, task, kind: "logged" })));
  }

  it("records a reporter's message that arrives while the liaison's reply is in flight, and wakes the liaison after it", async () => {
    const { intake, threadId, issue } = await filed();
    const releaseSend = rig.discord.hold(new RegExp(`^/channels/${threadId}/messages$`));

    const reply = liaisonReply(intake, issue.identifier);
    await settle();
    // The gateway delivers the reporter's answer while the reply is still being posted.
    const message = rig.discord.say(threadId, "It happens on Android 14 too.");
    const delivered = access.background("message", () => intake.handleMessage(message as never));
    await settle();
    expect(rig.transcript(issue.id)).not.toContain("Android 14");

    releaseSend();
    expect(await reply).toEqual({ content: expect.stringContaining("Posted") });
    expect(await delivered).toBe(true);

    expect(host.refused).toEqual([]);
    expect(rig.transcript(issue.id)).toContain("Android 14");
    expect(rig.wakes).toEqual([{ issueId: issue.id, idempotencyKey: `discord-intake-reply:${message.id}` }]);
  });

  it("cannot deadlock: a reply that needs the thread a background job holds waits for it, and both finish", async () => {
    const { intake, threadId, issue } = await filed();
    // The reporter's message is mid-way through its transcript write (inside the
    // thread's queue) when the liaison's reply arrives for the same thread.
    const upsert = rig.ctx.issues.documents.upsert;
    const writing = deferred();
    const resume = deferred();
    upsert.mockImplementationOnce(async (input) => {
      writing.resolve();
      await resume.promise;
      return upsert.getMockImplementation()!(input);
    });
    const message = rig.discord.say(threadId, "Still crashing after the update.");
    const delivered = access.background("message", () => intake.handleMessage(message as never));
    await writing.promise;

    const reply = liaisonReply(intake, issue.identifier);
    await settle();
    // From here on the host refuses every call made outside the reply's
    // invocation; the job's remaining writes must still get through.
    resume.resolve();

    // A deadlock shows as this test timing out.
    const [answer] = await Promise.all([reply, delivered]);
    expect(answer).toEqual({ content: expect.stringContaining("Posted") });
    expect(host.refused).toEqual([]);
    expect(rig.transcript(issue.id)).toContain("Still crashing");
    expect(rig.discord.posts.filter((p) => p.channelId === threadId)).toHaveLength(1);
  });
});
