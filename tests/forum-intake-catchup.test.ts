import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { HostAccess, withHostAccess } from "../src/host-access.js";
import type { ForumIntake } from "../src/forum-intake.js";
import { fakeInvocationHost } from "./host-fidelity.js";
import { buildHost, INTAKE_ORIGIN, makeIntake, type Host } from "./intake-rig.js";

const HOUR = 60 * 60 * 1000;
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

/** A post filed live, before the worker went down. */
async function filedPost() {
  const post = rig.discord.newPost(Date.now() - 2 * HOUR);
  await intake.handleThreadCreate(post as never);
  const issue = rig.issues.find((i) => i.originId === post.id)!;
  rig.wakes.length = 0;
  rig.discord.reactions.length = 0;
  return { threadId: post.id as string, issue };
}

describe("forum intake catch-up after start", () => {
  it("files a post made while nothing was listening, through the normal path", async () => {
    // Posted while the worker was restarting: Discord never delivers its THREAD_CREATE again.
    const missed = rig.discord.newPost(Date.now() - HOUR, { title: "Login loop" });

    const summary = await intake.catchUp();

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

    const summary = await intake.catchUp();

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

    const summary = await intake.catchUp();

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

    await intake.catchUp();

    expect(rig.issues.filter((i) => i.originId === post.id)).toEqual([orphan]);
  });

  it("does not bring back a message a deletion request purged", async () => {
    const { threadId, issue } = await filedPost();
    const message = rig.discord.say(threadId, "I can reproduce it on my phone.", Date.now() - HOUR, NEIGHBOUR);
    await intake.handleMessage(message as never);
    expect(rig.transcript(issue.id)).toContain("reproduce it on my phone");
    await intake.forgetUser(NEIGHBOUR.id);
    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");

    await intake.catchUp();

    expect(rig.transcript(issue.id)).not.toContain("reproduce it on my phone");
  });

  it("ignores threads outside the intake forums, and bounds what it reads", async () => {
    rig.discord.newPost(Date.now() - HOUR, { forum: "200000000000000009" });
    const recent = [0, 1, 2].map((n) => rig.discord.newPost(Date.now() - (n + 1) * HOUR));

    const summary = await intake.catchUp({ maxThreads: 2, maxMessagesPerThread: 5, maxPostAgeMs: 7 * DAY });

    // The two newest intake posts; the oldest waits for the next start.
    expect(rig.issues.map((i) => i.originId).sort()).toEqual([recent[0]!.id, recent[1]!.id].sort());
    expect(summary).toMatchObject({ threads: 2, posts: 2 });
  });

  it("runs as background work: it waits out an agent's tool call instead of losing its writes", async () => {
    const host = fakeInvocationHost();
    const access = new HostAccess();
    intake = makeIntake(withHostAccess(host.scope(rig.ctx) as unknown as PluginContext, access));
    const missed = rig.discord.newPost(Date.now() - HOUR);

    let toolDone!: () => void;
    const tool = host.toolCall(() => access.tool(() => new Promise<void>((resolve) => (toolDone = resolve))));
    const catchUp = access.background("catch-up", () => intake.catchUp());
    await new Promise((resolve) => setImmediate(resolve));
    expect(rig.issues).toEqual([]);
    toolDone();
    await tool;

    expect(await catchUp).toMatchObject({ posts: 1 });
    expect(rig.issues.map((i) => i.originId)).toEqual([missed.id]);
    expect(host.refused).toEqual([]);
  });

});
