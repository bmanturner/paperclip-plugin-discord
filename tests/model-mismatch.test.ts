import { describe, it, expect, vi, afterEach } from "vitest";

const { capturedDefinitions } = vi.hoisted(() => ({ capturedDefinitions: [] as any[] }));

vi.mock("@paperclipai/plugin-sdk", () => ({
  definePlugin: (def: any) => {
    if (def.setup) capturedDefinitions.push(def);
    return Object.freeze({ definition: def });
  },
  runWorker: vi.fn(),
}));

import { _resetRuntimeForTests } from "../src/worker.js";
import { findModelMismatch } from "../src/model-pin.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("findModelMismatch", () => {
  it("matches a run on the pinned provider and model", () => {
    expect(findModelMismatch("anthropic/claude-opus-5-5", { provider: "anthropic", model: "claude-opus-5-5" })).toBeNull();
  });

  it("flags a run on a stencil model whose id itself contains a slash", () => {
    expect(
      findModelMismatch("anthropic/claude-opus-5-5", { provider: "stencil", model: "deepseek/deepseek-v4.1-flash" }),
    ).toEqual({ pinned: "anthropic/claude-opus-5-5", actual: "stencil/deepseek/deepseek-v4.1-flash" });
  });

  it("flags a run that went through openrouter", () => {
    expect(findModelMismatch("anthropic/claude-opus-5-5", { provider: "openrouter", model: "openai/gpt-5.5" })).toEqual({
      pinned: "anthropic/claude-opus-5-5",
      actual: "openrouter/openai/gpt-5.5",
    });
  });

  it("matches a full stencil pin against the provider and slashed model", () => {
    expect(
      findModelMismatch("stencil/deepseek/deepseek-v4.1-flash", { provider: "stencil", model: "deepseek/deepseek-v4.1-flash" }),
    ).toBeNull();
  });

  it("ignores the pinned thinking level", () => {
    expect(
      findModelMismatch("anthropic/claude-opus-5-5:medium", { provider: "anthropic", model: "claude-opus-5-5" }),
    ).toBeNull();
    expect(findModelMismatch("anthropic/claude-opus-5-5:medium", { provider: "openrouter", model: "openai/gpt-5.5" })).toEqual({
      pinned: "anthropic/claude-opus-5-5",
      actual: "openrouter/openai/gpt-5.5",
    });
  });

  it("compares a bare pinned model with the bare run model", () => {
    expect(findModelMismatch("claude-haiku-4-5", { provider: "anthropic", model: "claude-haiku-4-5" })).toBeNull();
    expect(findModelMismatch("claude-haiku-4-5", { provider: "anthropic", model: "claude-opus-5-5" })).toEqual({
      pinned: "claude-haiku-4-5",
      actual: "anthropic/claude-opus-5-5",
    });
  });

  it("does not alert when the run recorded no model", () => {
    expect(findModelMismatch("anthropic/claude-opus-5-5", { provider: "unknown", model: "unknown" })).toBeNull();
    expect(findModelMismatch("anthropic/claude-opus-5-5", {})).toBeNull();
    expect(findModelMismatch("anthropic/claude-opus-5-5", null)).toBeNull();
  });

  it("does not alert when the agent has no pinned model", () => {
    expect(findModelMismatch(undefined, { provider: "openrouter", model: "openai/gpt-5.5" })).toBeNull();
    expect(findModelMismatch("", { provider: "openrouter", model: "openai/gpt-5.5" })).toBeNull();
  });
});

const COMPANY_ID = "company-1";
const ERRORS_CHANNEL = "errors-ch";
const RESPONSIBLE_USER = "user-brendan";

type RunRow = { usage_json: Record<string, unknown> | null; responsible_user_id: string | null };

function mountPlugin(run: RunRow) {
  const handlers = new Map<string, Array<(event: any) => Promise<void>>>();
  const state = new Map<string, unknown>();
  const issues = new Map<string, { id: string; status: string }>();
  const config: Record<string, unknown> = {
    discordBotTokenRef: { type: "secret_ref", secretId: "33333333-3333-3333-3333-333333333333" },
    defaultChannelId: "ch-1",
    errorsChannelId: ERRORS_CHANNEL,
    notifyOnAgentRun: false,
    notifyOnAgentError: false,
    enableIntelligence: false,
    enableEscalations: false,
    enableCommands: false,
    enableInbound: false,
    digestMode: "off",
    paperclipBaseUrl: "https://paperclip.example",
  };
  const discordFetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: "msg-1" }), text: async () => "" }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
    String(url).startsWith("https://discord.com/") ? discordFetch(url, init) : new Response("not found", { status: 404 }),
  );
  const stateId = (key: { scopeKind: string; scopeId?: string; stateKey: string }) =>
    `${key.scopeKind}:${key.scopeId ?? ""}:${key.stateKey}`;

  const ctx = {
    config: { get: vi.fn(async (companyId?: string) => (companyId ? config : Promise.reject(new Error("unscoped")))) },
    secrets: { resolve: vi.fn(async () => "fake-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: {
      get: vi.fn(async (key: any) => state.get(stateId(key)) ?? null),
      set: vi.fn(async (key: any, value: unknown) => void state.set(stateId(key), value)),
    },
    db: {
      namespace: "plugin_discord",
      query: vi.fn(async (_sql: string, params: unknown[]) =>
        params[0] === "run-1" && params[1] === COMPANY_ID ? [run] : [],
      ),
    },
    metrics: { write: vi.fn(async () => undefined) },
    activity: { log: vi.fn(async () => undefined) },
    jobs: { register: vi.fn() },
    tools: { register: vi.fn() },
    data: { register: vi.fn() },
    actions: { register: vi.fn() },
    events: {
      subscribe: vi.fn(),
      emit: vi.fn(),
      on: vi.fn((name: string, fn: (event: any) => Promise<void>) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        return () => {};
      }),
    },
    companies: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => ({ id: COMPANY_ID, name: "Fogbook", issuePrefix: "FOG" })),
    },
    agents: {
      list: vi.fn(async () => []),
      get: vi.fn(async () => ({
        id: "agent-1",
        name: "Kickback",
        urlKey: "kickback",
        adapterConfig: { model: "anthropic/claude-opus-5-5:medium" },
      })),
      invoke: vi.fn(),
    },
    issues: {
      list: vi.fn(async () => []),
      get: vi.fn(async (id: string) =>
        id === "issue-1"
          ? { id: "issue-1", identifier: "FOG-253", title: "Give Kickback its own profile", status: "in_progress" }
          : issues.get(id) ?? null,
      ),
      create: vi.fn(async (input: Record<string, unknown>) => {
        const issue = { ...input, id: `alert-${issues.size + 1}`, status: String(input.status ?? "todo") };
        issues.set(issue.id, issue);
        return issue;
      }),
      createComment: vi.fn(async () => ({ id: "comment-1" })),
      listComments: vi.fn(async () => []),
    },
    http: { fetch: discordFetch },
  } as any;

  const emit = async (eventType: string, eventId: string) => {
    const event = {
      eventId,
      eventType,
      occurredAt: "2026-12-27T03:58:00.000Z",
      companyId: COMPANY_ID,
      actorId: "agent-1",
      entityId: "run-1",
      entityType: "heartbeat_run",
      payload: { runId: "run-1", agentId: "agent-1", issueId: "issue-1", status: "succeeded" },
    };
    for (const handler of handlers.get(eventType) ?? []) await handler(event);
  };

  const setup = async () => {
    _resetRuntimeForTests();
    const definition = capturedDefinitions[capturedDefinitions.length - 1];
    await definition.setup(ctx);
    await definition.onConfigChanged?.(config, { companyId: COMPANY_ID });
  };

  const channelPosts = () =>
    discordFetch.mock.calls.filter((call: any[]) => String(call[0]).includes("/channels/") && call[1]?.method === "POST");

  return { ctx, setup, emit, channelPosts, issues };
}

const STENCIL_RUN: RunRow = {
  usage_json: { provider: "stencil", model: "deepseek/deepseek-v4.1-flash" },
  responsible_user_id: RESPONSIBLE_USER,
};

describe("model mismatch alert", () => {
  it("files one task for the run's responsible user and posts to the errors channel", async () => {
    const plugin = mountPlugin(STENCIL_RUN);
    await plugin.setup();

    await plugin.emit("agent.run.finished", "evt-1");

    expect(plugin.ctx.issues.create).toHaveBeenCalledTimes(1);
    const task = plugin.ctx.issues.create.mock.calls[0][0];
    expect(task).toMatchObject({
      companyId: COMPANY_ID,
      title: "Kickback ran on stencil/deepseek/deepseek-v4.1-flash instead of anthropic/claude-opus-5-5",
      status: "todo",
      assigneeUserId: RESPONSIBLE_USER,
    });
    expect(task.description).toContain("- Run: [open the run](/FOG/agents/kickback/runs/run-1)");
    expect(task.description).toContain("- Task: [FOG-253](/FOG/issues/FOG-253) — Give Kickback its own profile");
    expect(task.description).toContain("quota wall");

    const posts = plugin.channelPosts();
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toContain(`/channels/${ERRORS_CHANNEL}/messages`);
    const embed = JSON.parse(String(posts[0][1].body)).embeds[0];
    expect(embed.title).toBe("Model Mismatch: Kickback");
    expect(embed.description).toContain(
      "**Kickback** ran on `stencil/deepseek/deepseek-v4.1-flash` instead of its pinned model `anthropic/claude-opus-5-5`.",
    );
    expect(embed.description).toContain("https://paperclip.example/FOG/agents/kickback/runs/run-1");
    expect(plugin.ctx.logger.warn).toHaveBeenCalledWith(
      "Kickback ran on stencil/deepseek/deepseek-v4.1-flash instead of its pinned model anthropic/claude-opus-5-5",
      expect.objectContaining({ runId: "run-1" }),
    );
  });

  it("comments on the agent's open alert task for a further mismatch, and files a new one once it is done", async () => {
    const plugin = mountPlugin(STENCIL_RUN);
    await plugin.setup();

    await plugin.emit("agent.run.finished", "evt-1");
    await plugin.emit("agent.run.failed", "evt-2");

    expect(plugin.ctx.issues.create).toHaveBeenCalledTimes(1);
    expect(plugin.ctx.issues.createComment).toHaveBeenCalledTimes(1);
    const [issueId, body, companyId] = plugin.ctx.issues.createComment.mock.calls[0];
    expect(issueId).toBe("alert-1");
    expect(companyId).toBe(COMPANY_ID);
    expect(body).toContain("Another run of Kickback used the wrong model.");
    expect(body).toContain("- Model the run used: `stencil/deepseek/deepseek-v4.1-flash`");

    plugin.issues.get("alert-1")!.status = "done";
    await plugin.emit("agent.run.finished", "evt-3");
    expect(plugin.ctx.issues.create).toHaveBeenCalledTimes(2);
  });

  it("files the task unassigned when the run has no responsible user", async () => {
    const plugin = mountPlugin({ ...STENCIL_RUN, responsible_user_id: null });
    await plugin.setup();

    await plugin.emit("agent.run.finished", "evt-1");

    expect(plugin.ctx.issues.create).toHaveBeenCalledTimes(1);
    expect(plugin.ctx.issues.create.mock.calls[0][0]).not.toHaveProperty("assigneeUserId");
  });

  it("does nothing when the run used the pinned model", async () => {
    const plugin = mountPlugin({
      usage_json: { provider: "anthropic", model: "claude-opus-5-5" },
      responsible_user_id: RESPONSIBLE_USER,
    });
    await plugin.setup();

    await plugin.emit("agent.run.failed", "evt-1");

    expect(plugin.ctx.db.query).toHaveBeenCalledWith(expect.stringContaining("public.heartbeat_runs"), ["run-1", COMPANY_ID]);
    expect(plugin.ctx.issues.create).not.toHaveBeenCalled();
    expect(plugin.ctx.issues.createComment).not.toHaveBeenCalled();
    expect(plugin.channelPosts()).toHaveLength(0);
    expect(plugin.ctx.logger.warn).not.toHaveBeenCalledWith("Could not check which model a run used", expect.anything());
  });
});
