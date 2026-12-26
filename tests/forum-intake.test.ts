import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ForumIntake,
  INTAKE_ORIGIN_KIND,
  SlidingWindowLimiter,
  chunkForDiscord,
  parseIntakeDirective,
  parseIntakeSettings,
  type IntakeSettings,
} from "../src/forum-intake.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const SKILLSHOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ENGINEER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GUILD = "100000000000000001";
const BUG_FORUM = "200000000000000001";
const FEATURE_FORUM = "200000000000000002";
const OTHER_CHANNEL = "200000000000000099";
const REPORTER = { id: "300000000000000001", username: "casey", global_name: "Casey" };
const NEIGHBOUR = { id: "300000000000000002", username: "drew" };

type Json = Record<string, any>;

/** Just enough of Discord's REST API for forum threads and tags. */
class FakeDiscord {
  forumTags = new Map<string, Array<{ id: string; name: string }>>();
  threads = new Map<string, { applied_tags: string[]; archived: boolean }>();
  starters = new Map<string, Json>();
  posts: Array<{ channelId: string; body: Json }> = [];
  patches: Array<{ channelId: string; body: Json }> = [];
  private nextTagId = 900;

  constructor() {
    this.forumTags.set(BUG_FORUM, [{ id: "800", name: "Crash" }]);
    this.forumTags.set(FEATURE_FORUM, []);
  }

  fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = url.replace("https://discord.com/api/v10", "");
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Json) : {};
    let match: RegExpMatchArray | null;

    if ((match = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && method === "GET") {
      const starter = this.starters.get(match[2]!);
      return starter ? respond(200, starter) : respond(404, { message: "Unknown Message" });
    }
    if ((match = path.match(/^\/channels\/(\d+)\/messages$/)) && method === "POST") {
      this.posts.push({ channelId: match[1]!, body });
      return respond(200, { id: `posted-${this.posts.length}` });
    }
    if ((match = path.match(/^\/channels\/(\d+)$/))) {
      const id = match[1]!;
      const forum = this.forumTags.get(id);
      if (forum) {
        if (method === "PATCH") {
          const tags = (body.available_tags as Json[]).map((tag) => ({
            id: tag.id ?? String(this.nextTagId++),
            name: tag.name,
          }));
          this.forumTags.set(id, tags);
        }
        return respond(200, { id, available_tags: this.forumTags.get(id) });
      }
      const thread = this.threads.get(id);
      if (!thread) return respond(404, { message: "Unknown Channel" });
      if (method === "PATCH") {
        this.patches.push({ channelId: id, body });
        if (body.applied_tags) thread.applied_tags = body.applied_tags;
        if (typeof body.archived === "boolean") thread.archived = body.archived;
      }
      return respond(200, { id, applied_tags: thread.applied_tags, thread_metadata: { archived: thread.archived } });
    }
    return respond(404, { message: `unhandled ${method} ${path}` });
  });

  tagNames(threadId: string): string[] {
    const thread = this.threads.get(threadId)!;
    const all = [...this.forumTags.values()].flat();
    return thread.applied_tags.map((id) => all.find((tag) => tag.id === id)?.name ?? id);
  }

  /** A new forum post: thread, starter message, and the THREAD_CREATE payload. */
  newPost(threadId: string, opts: { forum?: string; title?: string; content?: string; author?: Json; attachments?: Json[] } = {}) {
    this.threads.set(threadId, { applied_tags: [], archived: false });
    this.starters.set(threadId, {
      id: threadId,
      content: opts.content ?? "The app crashes when I open settings.",
      author: opts.author ?? REPORTER,
      attachments: opts.attachments ?? [],
    });
    return {
      id: threadId,
      guild_id: GUILD,
      parent_id: opts.forum ?? BUG_FORUM,
      name: opts.title ?? "Crash on settings",
      owner_id: (opts.author ?? REPORTER).id,
      newly_created: true,
    };
  }
}

function respond(status: number, data: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

/** A host with in-memory state and issues. `state` survives a "restart". */
function buildHost(discord = new FakeDiscord(), state = new Map<string, unknown>()) {
  const issues: Json[] = [];
  const comments = new Map<string, Json[]>();
  let seq = 0;
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    http: { fetch: discord.fetch },
    state: {
      get: vi.fn(async (key: Json) => state.get(`${key.scopeKind}:${key.scopeId}:${key.stateKey}`) ?? null),
      set: vi.fn(async (key: Json, value: unknown) => {
        state.set(`${key.scopeKind}:${key.scopeId}:${key.stateKey}`, value);
      }),
    },
    agents: {
      list: vi.fn(async () => [
        { id: SKILLSHOT, name: "Skillshot", urlKey: "skillshot", status: "idle" },
        { id: ENGINEER, name: "Engineer", urlKey: "engineer", status: "idle" },
      ]),
    },
    issues: {
      create: vi.fn(async (input: Json) => {
        seq += 1;
        const issue = { ...input, id: `issue-${seq}`, identifier: `FOG-${seq}`, status: input.status ?? "todo" };
        issues.push(issue);
        return issue;
      }),
      list: vi.fn(async (input: Json) =>
        issues.filter((i) => i.originKind === input.originKind && i.originId === input.originId),
      ),
      get: vi.fn(async (id: string) => issues.find((i) => i.id === id) ?? null),
      listComments: vi.fn(async (issueId: string) => comments.get(issueId) ?? []),
      createComment: vi.fn(async (issueId: string, body: string) => {
        const comment = { id: `c-${Math.random()}`, issueId, body, authorAgentId: null, authorUserId: null };
        comments.set(issueId, [...(comments.get(issueId) ?? []), comment]);
        return comment;
      }),
      requestWakeup: vi.fn(async () => ({ queued: true, runId: null })),
    },
  } as any;

  /** Add a comment as Paperclip would and return the event the host emits. */
  function comment(issueId: string, body: string, author: { agentId?: string; userId?: string } = {}) {
    const record = {
      id: `comment-${comments.size}-${Math.random()}`,
      issueId,
      body,
      authorAgentId: author.agentId ?? null,
      authorUserId: author.userId ?? null,
    };
    comments.set(issueId, [...(comments.get(issueId) ?? []), record]);
    return {
      eventId: `evt-${record.id}`,
      eventType: "issue.comment.created",
      companyId: COMPANY,
      entityId: issueId,
      entityType: "issue",
      occurredAt: new Date().toISOString(),
      payload: { commentId: record.id, bodySnippet: body.slice(0, 120) },
    } as any;
  }

  function statusEvent(issueId: string, status: string) {
    const issue = issues.find((i) => i.id === issueId);
    if (issue) issue.status = status;
    return {
      eventId: `evt-status-${Math.random()}`,
      eventType: "issue.updated",
      companyId: COMPANY,
      entityId: issueId,
      entityType: "issue",
      occurredAt: new Date().toISOString(),
      payload: { status, identifier: issue?.identifier },
    } as any;
  }

  return { ctx, discord, state, issues, comments, comment, statusEvent };
}

function settingsFrom(config: Json = {}): IntakeSettings {
  const { settings } = parseIntakeSettings({
    intakeForums: [
      { channelId: BUG_FORUM, kind: "bug" },
      { channelId: FEATURE_FORUM, kind: "feature" },
    ],
    intakeProjectId: PROJECT,
    ...config,
  });
  return settings!;
}

function makeIntake(host: ReturnType<typeof buildHost>, config: Json = {}, now = () => Date.now()) {
  return new ForumIntake({
    ctx: host.ctx,
    companyId: COMPANY,
    token: "bot-token",
    settings: settingsFrom(config),
    now,
    sleep: async () => {},
  });
}

function threadMessage(threadId: string, overrides: Json = {}) {
  return {
    id: `4000000000000000${Math.floor(Math.random() * 90 + 10)}`,
    channel_id: threadId,
    guild_id: GUILD,
    type: 0,
    content: "Still happening on 1.4.2",
    author: REPORTER,
    ...overrides,
  } as any;
}

const THREAD = "500000000000000001";

describe("forum intake settings", () => {
  it("stays off until a forum is listed", () => {
    expect(parseIntakeSettings({}).settings).toBeNull();
    expect(parseIntakeSettings({ intakeForums: [] }).settings).toBeNull();
  });

  it("reports bad forum entries and keeps the good ones", () => {
    const { settings, errors } = parseIntakeSettings({
      intakeForums: [
        { channelId: "not-an-id", kind: "bug" },
        { channelId: BUG_FORUM, kind: "question" },
        { channelId: FEATURE_FORUM, kind: "feature" },
        { channelId: FEATURE_FORUM, kind: "bug" },
      ],
    });
    expect(errors).toHaveLength(3);
    expect([...settings!.forums.keys()]).toEqual([FEATURE_FORUM]);
    expect(settings!.forums.get(FEATURE_FORUM)!.ownerAgent).toBe("Skillshot");
  });

  it("lets one forum override the owner and project, and remaps status tags", () => {
    const settings = settingsFrom({
      intakeForums: [{ channelId: BUG_FORUM, kind: "bug", ownerAgent: "engineer", projectId: "p-bugs" }],
      intakeStatusTags: { done: "Shipped", todo: "" },
    });
    expect(settings.forums.get(BUG_FORUM)).toMatchObject({ ownerAgent: "engineer", projectId: "p-bugs" });
    expect(settings.statusTags.done).toBe("Shipped");
    expect(settings.statusTags.todo).toBe("");
    expect(settings.statusTags.cancelled).toBe("Won't do");
  });
});

describe("owner comment markers", () => {
  it("recognizes [public] and [duplicate of …], and nothing else", () => {
    expect(parseIntakeDirective("[public] Thanks, fixed in 1.5")).toEqual({ kind: "public", text: "Thanks, fixed in 1.5" });
    expect(parseIntakeDirective("  [PUBLIC]\nMulti\nline")).toEqual({ kind: "public", text: "Multi\nline" });
    expect(parseIntakeDirective("[duplicate of FOG-12]")).toEqual({ kind: "duplicate", identifier: "FOG-12" });
    expect(parseIntakeDirective("[duplicate of [FOG-12](/FOG/issues/FOG-12)]")).toEqual({
      kind: "duplicate",
      identifier: "FOG-12",
    });
    expect(parseIntakeDirective("[public]")).toBeNull();
    expect(parseIntakeDirective("Internal: [public] later")).toBeNull();
    expect(parseIntakeDirective("[duplicate] no identifier")).toBeNull();
    expect(parseIntakeDirective("Triage notes for the team")).toBeNull();
  });

  it("splits long replies at line breaks within Discord's limit", () => {
    const text = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
    const chunks = chunkForDiscord(text);
    expect(chunks).toEqual(["a".repeat(1500), "b".repeat(1500)]);
    expect(chunkForDiscord("x".repeat(4500)).every((c) => c.length <= 2000)).toBe(true);
  });
});

describe("new forum post → triage task", () => {
  let host: ReturnType<typeof buildHost>;
  beforeEach(() => {
    host = buildHost();
  });

  it("files one task for the owner agent with the post, author, kind, attachments and link", async () => {
    const intake = makeIntake(host);
    await intake.handleThreadCreate(
      host.discord.newPost(THREAD, {
        attachments: [{ id: "1", filename: "crash.log", url: "https://cdn.discordapp.com/crash.log" }],
      }),
    );

    expect(host.ctx.issues.create).toHaveBeenCalledTimes(1);
    const input = host.ctx.issues.create.mock.calls[0][0];
    expect(input).toMatchObject({
      companyId: COMPANY,
      projectId: PROJECT,
      title: "Bug: Crash on settings",
      status: "todo",
      assigneeAgentId: SKILLSHOT,
      originKind: INTAKE_ORIGIN_KIND,
      originId: THREAD,
    });
    expect(input.description).toContain("Community bug report");
    expect(input.description).toContain("**Casey** (`@casey`)");
    expect(input.description).toContain("> The app crashes when I open settings.");
    expect(input.description).toContain("[crash.log](https://cdn.discordapp.com/crash.log)");
    expect(input.description).toContain(`https://discord.com/channels/${GUILD}/${THREAD}`);
    // The owner is woken: a plugin-created task wakes nobody on its own.
    expect(host.ctx.issues.requestWakeup).toHaveBeenCalledWith("issue-1", COMPANY, expect.anything());
    // The new post shows its status straight away.
    expect(host.discord.tagNames(THREAD)).toEqual(["Triaged"]);
  });

  it("labels feature requests by their forum's kind", async () => {
    await makeIntake(host).handleThreadCreate(
      host.discord.newPost(THREAD, { forum: FEATURE_FORUM, title: "Dark mode" }),
    );
    const input = host.ctx.issues.create.mock.calls[0][0];
    expect(input.title).toBe("Feature request: Dark mode");
    expect(input.description).toContain("Community feature request");
  });

  it("ignores threads outside intake forums and threads that are not new", async () => {
    const intake = makeIntake(host);
    await intake.handleThreadCreate({ ...host.discord.newPost(THREAD), parent_id: OTHER_CHANNEL });
    await intake.handleThreadCreate({ ...host.discord.newPost(THREAD), newly_created: undefined });
    expect(host.ctx.issues.create).not.toHaveBeenCalled();
  });

  it("never files twice for a redelivered, concurrent or post-restart THREAD_CREATE", async () => {
    const thread = host.discord.newPost(THREAD);
    const intake = makeIntake(host);
    await Promise.all([intake.handleThreadCreate(thread), intake.handleThreadCreate(thread)]);
    await intake.handleThreadCreate(thread);
    // A restart keeps plugin state and nothing else.
    const restarted = buildHost(host.discord, host.state);
    restarted.ctx.issues.create = host.ctx.issues.create;
    await makeIntake(restarted).handleThreadCreate(thread);
    expect(host.ctx.issues.create).toHaveBeenCalledTimes(1);
  });

  it("adopts a task filed just before a crash instead of filing another", async () => {
    const thread = host.discord.newPost(THREAD);
    await makeIntake(host).handleThreadCreate(thread);
    // Lose the mapping, as if the worker died between create and save.
    for (const key of [...host.state.keys()]) host.state.delete(key);

    const intake = makeIntake(host);
    await intake.handleThreadCreate(thread);
    expect(host.ctx.issues.create).toHaveBeenCalledTimes(1);
    // The adopted mapping routes replies to the original task.
    await intake.handleMessage(threadMessage(THREAD));
    expect(host.ctx.issues.createComment).toHaveBeenCalledWith("issue-1", expect.any(String), COMPANY);
  });

  it("ignores posts made by bots", async () => {
    await makeIntake(host).handleThreadCreate(
      host.discord.newPost(THREAD, { author: { id: "1", username: "somebot", bot: true } }),
    );
    expect(host.ctx.issues.create).not.toHaveBeenCalled();
  });

  it("refuses a user's posts past the hourly limit and tells them in the thread", async () => {
    let now = 1_000_000;
    const intake = makeIntake(host, { intakeMaxPostsPerUserPerHour: 2 }, () => now);
    for (const id of ["500000000000000011", "500000000000000012", "500000000000000013"]) {
      await intake.handleThreadCreate(host.discord.newPost(id));
    }
    expect(host.ctx.issues.create).toHaveBeenCalledTimes(2);
    expect(host.discord.posts).toEqual([
      expect.objectContaining({ channelId: "500000000000000013" }),
    ]);
    // Replies in the refused thread go nowhere.
    expect(await intake.handleMessage(threadMessage("500000000000000013"))).toBe(true);
    expect(host.ctx.issues.createComment).not.toHaveBeenCalled();
    // Other people are unaffected, and the window slides.
    await intake.handleThreadCreate(host.discord.newPost("500000000000000014", { author: NEIGHBOUR }));
    now += 60 * 60 * 1000 + 1;
    await intake.handleThreadCreate(host.discord.newPost("500000000000000015"));
    expect(host.ctx.issues.create).toHaveBeenCalledTimes(4);
  });
});

describe("thread replies → task comments", () => {
  let host: ReturnType<typeof buildHost>;
  let intake: ForumIntake;
  beforeEach(async () => {
    host = buildHost();
    intake = makeIntake(host, { intakeMaxRepliesPerUserPerHour: 2 });
    await intake.handleThreadCreate(host.discord.newPost(THREAD));
    host.ctx.issues.requestWakeup.mockClear();
  });

  it("records the reporter's reply, attributed and quoted, and wakes the owner", async () => {
    expect(await intake.handleMessage(threadMessage(THREAD))).toBe(true);
    const [issueId, body] = host.ctx.issues.createComment.mock.calls[0];
    expect(issueId).toBe("issue-1");
    expect(body).toContain("**Casey** (`@casey`) (reporter) replied");
    expect(body).toContain("> Still happening on 1.4.2");
    expect(host.ctx.issues.requestWakeup).toHaveBeenCalledTimes(1);
  });

  it("records other members' replies without waking the owner", async () => {
    await intake.handleMessage(threadMessage(THREAD, { author: NEIGHBOUR, content: "Same here" }));
    expect(host.ctx.issues.createComment.mock.calls[0][1]).toContain("**drew** replied");
    expect(host.ctx.issues.requestWakeup).not.toHaveBeenCalled();
  });

  it("ignores bots, webhooks, the starter message and system messages, but still claims them", async () => {
    const ignored = [
      threadMessage(THREAD, { author: { id: "9", username: "bot", bot: true } }),
      threadMessage(THREAD, { webhook_id: "123" }),
      threadMessage(THREAD, { id: THREAD }),
      threadMessage(THREAD, { type: 18 }),
      threadMessage(THREAD, { content: "   " }),
    ];
    for (const message of ignored) expect(await intake.handleMessage(message)).toBe(true);
    expect(host.ctx.issues.createComment).not.toHaveBeenCalled();
  });

  it("leaves messages outside intake threads to the caller", async () => {
    expect(await intake.handleMessage(threadMessage(OTHER_CHANNEL))).toBe(false);
    expect(await intake.handleMessage(threadMessage(THREAD, { guild_id: undefined }))).toBe(false);
  });

  it("drops a user's replies past the hourly limit", async () => {
    for (let i = 0; i < 4; i++) await intake.handleMessage(threadMessage(THREAD, { content: `msg ${i}` }));
    expect(host.ctx.issues.createComment).toHaveBeenCalledTimes(2);
  });

  it("waits for a post still being filed before routing a quick reply", async () => {
    const other = "500000000000000002";
    const filing = intake.handleThreadCreate(host.discord.newPost(other));
    await intake.handleMessage(threadMessage(other));
    await filing;
    expect(host.ctx.issues.createComment).toHaveBeenCalledWith("issue-2", expect.any(String), COMPANY);
  });
});

describe("owner comments → thread", () => {
  let host: ReturnType<typeof buildHost>;
  let intake: ForumIntake;
  beforeEach(async () => {
    host = buildHost();
    intake = makeIntake(host);
    await intake.handleThreadCreate(host.discord.newPost(THREAD));
  });

  it("posts a [public] comment from the assignee into the thread without pings, once", async () => {
    const event = host.comment("issue-1", "[public] Thanks! @everyone we found it.", { agentId: SKILLSHOT });
    await intake.handleCommentCreated(event);
    await intake.handleCommentCreated(event);
    expect(host.discord.posts).toEqual([
      {
        channelId: THREAD,
        body: { content: "Thanks! @everyone we found it.", allowed_mentions: { parse: [] } },
      },
    ]);
  });

  it("lets board users post publicly too", async () => {
    await intake.handleCommentCreated(host.comment("issue-1", "[public] Hello from the team", { userId: "user-1" }));
    expect(host.discord.posts).toHaveLength(1);
  });

  it("keeps internal comments, other agents' comments and relayed community text out of Discord", async () => {
    await intake.handleCommentCreated(host.comment("issue-1", "Repro confirmed, internal only", { agentId: SKILLSHOT }));
    await intake.handleCommentCreated(host.comment("issue-1", "[public] not mine to say", { agentId: ENGINEER }));
    // A relayed community reply has no Paperclip author.
    await intake.handleCommentCreated(host.comment("issue-1", "[public] echo me"));
    expect(host.discord.posts).toHaveLength(0);
  });

  it("ignores comments on tasks that did not come from a forum post", async () => {
    await intake.handleCommentCreated(host.comment("issue-404", "[public] hi", { agentId: SKILLSHOT }));
    expect(host.discord.posts).toHaveLength(0);
  });
});

describe("status → forum tag", () => {
  let host: ReturnType<typeof buildHost>;
  let intake: ForumIntake;
  beforeEach(async () => {
    host = buildHost();
    intake = makeIntake(host);
    await intake.handleThreadCreate(host.discord.newPost(THREAD));
  });

  it("creates the missing status tags once and follows the task's status", async () => {
    expect(host.discord.forumTags.get(BUG_FORUM)!.map((t) => t.name)).toEqual([
      "Crash",
      "Planned",
      "Triaged",
      "In progress",
      "Fixed",
      "Won't do",
      "Duplicate",
    ]);
    await intake.handleIssueChanged(host.statusEvent("issue-1", "in_progress"));
    expect(host.discord.tagNames(THREAD)).toEqual(["In progress"]);
    await intake.handleIssueChanged(host.statusEvent("issue-1", "done"));
    expect(host.discord.tagNames(THREAD)).toEqual(["Fixed"]);
  });

  it("keeps the tags the reporter chose and skips repeat statuses", async () => {
    host.discord.threads.get(THREAD)!.applied_tags.push("800");
    await intake.handleIssueChanged(host.statusEvent("issue-1", "backlog"));
    expect(host.discord.tagNames(THREAD).sort()).toEqual(["Crash", "Planned"]);
    const patches = host.discord.patches.length;
    await intake.handleIssueChanged(host.statusEvent("issue-1", "backlog"));
    // An update that does not change the status needs no Discord call at all.
    await intake.handleIssueChanged({ ...host.statusEvent("issue-1", "backlog"), payload: { title: "renamed" } });
    expect(host.discord.patches.length).toBe(patches);
  });

  it("reads the status itself for checkout events, which do not carry one", async () => {
    host.issues[0]!.status = "in_progress";
    await intake.handleIssueChanged({ ...host.statusEvent("issue-1", "in_progress"), eventType: "issue.checked_out", payload: {} });
    expect(host.discord.tagNames(THREAD)).toEqual(["In progress"]);
  });

  it("re-archives an archived thread after changing its tag", async () => {
    host.discord.threads.get(THREAD)!.archived = true;
    await intake.handleIssueChanged(host.statusEvent("issue-1", "cancelled"));
    expect(host.discord.tagNames(THREAD)).toEqual(["Won't do"]);
    expect(host.discord.threads.get(THREAD)!.archived).toBe(true);
  });

  it("uses only existing tags when tag creation is off", async () => {
    const other = buildHost();
    await makeIntake(other, { intakeCreateMissingTags: false }).handleThreadCreate(other.discord.newPost(THREAD));
    expect(other.discord.forumTags.get(BUG_FORUM)!.map((t) => t.name)).toEqual(["Crash"]);
    expect(other.discord.tagNames(THREAD)).toEqual([]);
  });
});

describe("duplicates", () => {
  it("points the reporter at the original thread and tags the post Duplicate for good", async () => {
    const host = buildHost();
    const intake = makeIntake(host);
    const ORIGINAL = "500000000000000007";
    await intake.handleThreadCreate(host.discord.newPost(ORIGINAL));
    await intake.handleThreadCreate(host.discord.newPost(THREAD, { author: NEIGHBOUR }));

    await intake.handleCommentCreated(
      host.comment("issue-2", "[duplicate of [FOG-1](/FOG/issues/FOG-1)] same crash", { agentId: SKILLSHOT }),
    );
    expect(host.discord.posts).toHaveLength(1);
    expect(host.discord.posts[0]!.channelId).toBe(THREAD);
    expect(host.discord.posts[0]!.body.content).toContain(`https://discord.com/channels/${GUILD}/${ORIGINAL}`);
    // Free text after the marker is internal and never posted.
    expect(host.discord.posts[0]!.body.content).not.toContain("same crash");
    expect(host.discord.tagNames(THREAD)).toEqual(["Duplicate"]);

    await intake.handleIssueChanged(host.statusEvent("issue-2", "cancelled"));
    expect(host.discord.tagNames(THREAD)).toEqual(["Duplicate"]);
  });
});

describe("SlidingWindowLimiter", () => {
  it("treats 0 as no limit", () => {
    const limiter = new SlidingWindowLimiter(1000, () => 0);
    for (let i = 0; i < 50; i++) expect(limiter.tryConsume("k", 0)).toBe(true);
  });
});
