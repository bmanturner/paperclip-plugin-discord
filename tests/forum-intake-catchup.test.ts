import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { hostAccess, withHostAccess } from "../src/host-access.js";
import { CATCH_UP_LIMITS, type CatchUpLimits, type ForumIntake } from "../src/forum-intake.js";
import { removeEntries, type Transcript } from "../src/intake-transcript.js";
import { fakeInvocationHost } from "./host-fidelity.js";
import { buildHost, COMPANY, INTAKE_ORIGIN, makeIntake, snowflakeAt, STAFF, type Host } from "./intake-rig.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NEIGHBOUR = { id: "300000000000000002", username: "drew", global_name: "Drew" };

let rig: Host;
let intake: ForumIntake;

beforeEach(() => {
  rig = buildHost();
  intake = makeIntake(rig.ctx as unknown as PluginContext);
  vi.stubGlobal("fetch", rig.discord.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The catch-up as the worker runs it: planned before the gateway connects, run after. */
async function catchUp(limits: CatchUpLimits = CATCH_UP_LIMITS) {
  const plan = await intake.planCatchUp(limits);
  return intake.runCatchUp(plan!);
}

/** A post filed live, before the worker went down. */
async function filedPost(at = Date.now() - 2 * HOUR) {
  const post = rig.discord.newPost(at);
  await intake.handleThreadCreate(post as never);
  const issue = rig.issues.find((i) => i.originId === post.id)!;
  rig.wakes.length = 0;
  rig.discord.reactions.length = 0;
  return { threadId: post.id as string, issue };
}

/** The stored transcript of a thread, as plugin state holds it. */
async function storedTranscript(threadId: string): Promise<Transcript> {
  return (await rig.ctx.state.get({ scopeKind: "company", scopeId: COMPANY, stateKey: `intake_transcript_${threadId}` })) as Transcript;
}

describe("forum intake catch-up after start", () => {
  it("files a post made while nothing was listening, through the normal path", async () => {
    // Posted while the worker was restarting: Discord never delivers its THREAD_CREATE again.
    const missed = rig.discord.newPost(Date.now() - HOUR, { title: "Login loop" });

    const summary = await catchUp();

    const issue = rig.issues.find((i) => i.originKind === INTAKE_ORIGIN && i.originId === missed.id);
    expect(issue).toBeDefined();
    expect(rig.transcript(issue!.id)).toContain("The app crashes when I open settings.");
    expect(rig.discord.reactions).toEqual([{ channelId: missed.id, messageId: missed.id }]);
    expect(rig.wakes).toEqual([{ issueId: issue!.id, idempotencyKey: `discord-intake-post:${missed.id}` }]);
    expect(summary).toMatchObject({ threads: 1, posts: 1, messages: 0, tooOld: 0, failed: 0 });
    // Nothing public beyond what filing itself does (the 👀 pickup).
    expect(rig.discord.posts).toEqual([]);
  });

  it("records a reply made while nothing was listening and wakes the liaison for it", async () => {
    const { threadId, issue } = await filedPost();
    const missed = rig.discord.say(threadId, "It also happens on the web app.", Date.now() - HOUR);
    rig.discord.say(threadId, "Same for me.", Date.now() - HOUR / 2, NEIGHBOUR);

    const summary = await catchUp();

    const transcript = rig.transcript(issue.id)!;
    expect(transcript).toContain("It also happens on the web app.");
    expect(transcript).toContain("Same for me.");
    expect(transcript.indexOf("web app")).toBeLessThan(transcript.indexOf("Same for me"));
    // Only the reporter (and moderators) wake the liaison, as for a live message.
    expect(rig.wakes).toEqual([{ issueId: issue.id, idempotencyKey: `discord-intake-reply:${missed.id}` }]);
    expect(summary).toMatchObject({ threads: 1, posts: 0, messages: 2 });
    expect(rig.issues).toHaveLength(1);
  });

  it("leaves an unrecorded post older than a week alone, and adds nothing to a recorded thread with no news", async () => {
    const old = rig.discord.newPost(Date.now() - 8 * DAY);
    const { threadId, issue } = await filedPost();
    const live = rig.discord.say(threadId, "Delivered live before the restart.", Date.now() - HOUR);
    await intake.handleMessage(live as never);
    rig.wakes.length = 0;
    const before = rig.transcript(issue.id);

    const summary = await catchUp();

    expect(rig.issues.map((i) => i.originId)).toEqual([threadId]);
    expect(rig.issues.some((i) => i.originId === old.id)).toBe(false);
    expect(rig.transcript(issue.id)).toBe(before);
    expect(rig.wakes).toEqual([]);
    expect(summary).toMatchObject({ threads: 2, posts: 0, messages: 0, tooOld: 1 });
  });

  it("adopts the task of a post filed just before the restart instead of filing it twice", async () => {
    // The task exists (created just before the worker went down) but its record was never saved.
    const post = rig.discord.newPost(Date.now() - HOUR);
    const orphan = await rig.ctx.issues.create({ companyId: "c", title: "Bug report", originKind: INTAKE_ORIGIN, originId: post.id });

    await catchUp();

    expect(rig.issues.filter((i) => i.originId === post.id)).toEqual([orphan]);
  });

  it("does not bring back a message a deletion request purged", async () => {
    const { threadId, issue } = await filedPost();
    const message = rig.discord.say(threadId, "I can reproduce it on my phone.", Date.now() - HOUR, NEIGHBOUR);
    await intake.handleMessage(message as never);
    expect(rig.transcript(issue.id)).toContain("reproduce it on my phone");
    await intake.forgetUser(NEIGHBOUR.id);
    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");

    await catchUp();

    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");
  });

  it("does not bring back a purged message on a transcript saved before seenThrough existed", async () => {
    const { threadId, issue } = await filedPost();
    const message = rig.discord.say(threadId, "I can reproduce it on my phone.", Date.now() - HOUR, NEIGHBOUR);
    await intake.handleMessage(message as never);
    // As the previous build saved it: no seenThrough.
    const legacy = await storedTranscript(threadId);
    delete legacy.seenThrough;
    await rig.ctx.state.set({ scopeKind: "company", scopeId: COMPANY, stateKey: `intake_transcript_${threadId}` }, legacy);
    const fresh = makeIntake(rig.ctx as unknown as PluginContext);
    await fresh.forgetUser(NEIGHBOUR.id);
    intake = fresh;

    await catchUp();

    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");
  });

  it("does not screen, alert or answer a released thread's messages again", async () => {
    const { threadId, issue } = await filedPost();
    // A false alarm: the screen pauses the thread, alerts staff and answers in public.
    const flagged = rig.discord.say(threadId, "my email is casey@example.com, please call", Date.now() - HOUR);
    await intake.handleMessage(flagged as never);
    const pausedPosts = rig.discord.posts.length;
    expect(rig.discord.posts.filter((p) => p.channelId === STAFF)).toHaveLength(1);
    // Said while paused, so never recorded.
    rig.discord.say(threadId, "Did anyone see this?", Date.now() - HOUR / 2);
    expect(await intake.releaseThread(threadId)).toMatch(/^Released/);

    // After a restart.
    intake = makeIntake(rig.ctx as unknown as PluginContext);
    await catchUp();

    expect(rig.discord.posts).toHaveLength(pausedPosts);
    expect(rig.transcript(issue.id)).not.toContain("Did anyone see this?");
    expect(await intake.releaseThread(threadId)).toBe("That thread isn't paused.");
  });

  it("counts the post limit by when each post was made: a week of posts is filed, a burst is refused without a notice", async () => {
    // The rig's limit is 3 posts per person per hour.
    const spread = [6, 5, 4, 3, 2, 1, 0].map((days) => rig.discord.newPost(Date.now() - days * DAY - 3 * HOUR));
    const burst = [50, 40, 30, 20].map((minutes) => rig.discord.newPost(Date.now() - minutes * MINUTE));

    const summary = await catchUp();

    const filed = new Set(rig.issues.map((i) => i.originId));
    for (const post of spread) expect(filed.has(post.id)).toBe(true);
    // The three oldest of the burst are filed; the fourth is refused, as it would have been live.
    expect(burst.filter((post) => filed.has(post.id))).toEqual(burst.slice(0, 3));
    expect(summary).toMatchObject({ posts: 11 });
    // No "you've opened N posts" notice, or anything else, in public.
    expect(rig.discord.posts).toEqual([]);
  });

  it("counts the reply limit by when each message was made", async () => {
    const { threadId, issue } = await filedPost(Date.now() - 3 * DAY);
    // 40 replies over two days: never more than the 30 per hour a person may write.
    for (let n = 40; n > 0; n--) rig.discord.say(threadId, `Update number ${n}.`, Date.now() - n * HOUR);

    await catchUp();

    const transcript = rig.transcript(issue.id)!;
    for (let n = 40; n > 0; n--) expect(transcript).toContain(`Update number ${n}.`);
  });

  it("reads every missed message page by page, even after a live message arrives first", async () => {
    const { threadId, issue } = await filedPost(Date.now() - 2 * DAY);
    const missed = Array.from({ length: 130 }, (_, n) =>
      rig.discord.say(threadId, `Missed message ${n}.`, Date.now() - DAY + n * 3 * MINUTE),
    );
    const plan = await intake.planCatchUp();
    // The gateway connects: a live message is recorded before the catch-up runs.
    const live = rig.discord.say(threadId, "Live after the restart.");
    await intake.handleMessage(live as never);

    const summary = await intake.runCatchUp(plan!);

    const transcript = rig.transcript(issue.id)!;
    for (const message of missed) expect(transcript).toContain(message.content);
    expect(transcript.split("Live after the restart.")).toHaveLength(2);
    // Two pages of missed messages, then the live one again (already recorded).
    expect(summary.messages).toBe(131);
    const reads = rig.discord.fetch.mock.calls.filter(([url]) => String(url).includes(`/channels/${threadId}/messages?after=`));
    expect(reads).toHaveLength(2);
  });

  it("files a post made after the plan's listing but before the gateway was ready", async () => {
    const plan = await intake.planCatchUp();
    // In neither the plan's listing nor the live gateway's events.
    const between = rig.discord.newPost(Date.now() - MINUTE);

    const summary = await intake.runCatchUp(plan!);

    expect(rig.issues.map((i) => i.originId)).toEqual([between.id]);
    expect(summary).toMatchObject({ threads: 1, posts: 1 });
  });

  it("does not screen a false alarm again when a moderator releases the thread while the catch-up is running", async () => {
    const { threadId, issue } = await filedPost();
    const flagged = rig.discord.say(threadId, "my email is casey@example.com, please call", Date.now() - HOUR);
    await intake.handleMessage(flagged as never);
    const pausedPosts = rig.discord.posts.length;

    // A restart: the plan is taken while the thread is still paused.
    intake = makeIntake(rig.ctx as unknown as PluginContext);
    const plan = await intake.planCatchUp();
    expect(await intake.releaseThread(threadId)).toMatch(/^Released/);
    await intake.runCatchUp(plan!);

    expect(rig.discord.posts).toHaveLength(pausedPosts);
    expect(rig.issues.find((i) => i.id === issue.id)).toBeDefined();
    expect(await intake.releaseThread(threadId)).toBe("That thread isn't paused.");
  });

  it("does not bring back words forgotten while the catch-up is running", async () => {
    const { threadId, issue } = await filedPost();
    const plan = await intake.planCatchUp();
    // Once connected, a member's message is recorded live, then a moderator has them forgotten.
    const live = rig.discord.say(threadId, "I can reproduce it on my phone.", Date.now(), NEIGHBOUR);
    await intake.handleMessage(live as never);
    await intake.forgetUser(NEIGHBOUR.id);

    await intake.runCatchUp(plan!);

    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");
  });

  it("ignores threads outside the intake forums, and bounds what it reads", async () => {
    rig.discord.newPost(Date.now() - HOUR, { forum: "200000000000000009" });
    const recent = [0, 1, 2].map((n) => rig.discord.newPost(Date.now() - (n + 1) * HOUR));

    const summary = await catchUp({ maxThreads: 2, maxMessagesPerThread: 5, maxPostAgeMs: 7 * DAY });

    // The two newest intake posts; the oldest waits for the next start.
    expect(rig.issues.map((i) => i.originId).sort()).toEqual([recent[0]!.id, recent[1]!.id].sort());
    expect(summary).toMatchObject({ threads: 2, posts: 2 });
  });

  it("runs each thread as its own background work, so a tool call waits for one thread at most", async () => {
    const host = fakeInvocationHost();
    intake = makeIntake(withHostAccess(host.scope(rig.ctx) as unknown as PluginContext, hostAccess));
    const older = rig.discord.newPost(Date.now() - 2 * HOUR);
    const newer = rig.discord.newPost(Date.now() - HOUR);
    const plan = await intake.planCatchUp();
    // Hold the first thread's filing (the oldest goes first) on Discord.
    const release = rig.discord.hold(new RegExp(`^/channels/${older.id}/messages/${older.id}$`));
    const run = intake.runCatchUp(plan!);
    await vi.waitFor(() => expect(rig.discord.fetch.mock.calls.some(([url]) => String(url).includes(`/messages/${older.id}`))).toBe(true));

    // An agent's tool call arrives mid-way: it runs once the first thread is done, before the second starts.
    let filedWhenToolRan: string[] = [];
    const tool = host.toolCall(() =>
      hostAccess.tool(async () => {
        filedWhenToolRan = rig.issues.map((i) => i.originId);
      }),
    );
    release();
    await tool;
    expect(filedWhenToolRan).toEqual([older.id]);

    expect(await run).toMatchObject({ posts: 2 });
    expect(rig.issues.map((i) => i.originId)).toEqual([older.id, newer.id]);
    expect(host.refused).toEqual([]);
  });
});

describe("removeEntries", () => {
  it("raises seenThrough to the newest stored message before removing, on a transcript that had none", () => {
    const entry = (messageId: string) => ({ messageId }) as Transcript["entries"][number];
    const older = snowflakeAt(Date.now() - 2 * HOUR);
    const newest = snowflakeAt(Date.now() - HOUR);
    const transcript: Transcript = { threadId: older, title: "", entries: [entry(older), entry(newest)], nextNo: 3 };

    removeEntries(transcript, new Set([newest]));

    expect(transcript.entries.map((e) => e.messageId)).toEqual([older]);
    expect(transcript.seenThrough).toBe(newest);
  });
});
