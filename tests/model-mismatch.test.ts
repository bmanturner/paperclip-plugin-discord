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

function mountPlugin(usage: Record<string, unknown>) {
  const handlers = new Map<string, Array<(event: any) => Promise<void>>>();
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
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("https://discord.com/")) return discordFetch(url, init);
    if (String(url) === "https://paperclip.example/api/heartbeat-runs/run-1") {
      return new Response(JSON.stringify({ id: "run-1", usageJson: usage }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const ctx = {
    config: { get: vi.fn(async (companyId?: string) => (companyId ? config : Promise.reject(new Error("unscoped")))) },
    secrets: { resolve: vi.fn(async () => "fake-bot-token") },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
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
      get: vi.fn(async () => ({ id: "issue-1", identifier: "FOG-253", title: "Give Kickback its own profile" })),
      listComments: vi.fn(async () => []),
    },
    http: { fetch: discordFetch },
  } as any;

  const emit = async (eventType: string) => {
    const event = {
      eventId: `evt-${eventType}`,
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

  return { ctx, setup, emit, channelPosts };
}

describe("model mismatch alert", () => {
  it("posts to the errors channel when a run used another model", async () => {
    const plugin = mountPlugin({ provider: "stencil", model: "deepseek/deepseek-v4.1-flash" });
    await plugin.setup();

    await plugin.emit("agent.run.finished");

    const posts = plugin.channelPosts();
    expect(posts).toHaveLength(1);
    expect(String(posts[0][0])).toContain(`/channels/${ERRORS_CHANNEL}/messages`);
    const embed = JSON.parse(String(posts[0][1].body)).embeds[0];
    expect(embed.title).toBe("Model Mismatch: Kickback");
    expect(embed.description).toContain(
      "**Kickback** ran on `stencil/deepseek/deepseek-v4.1-flash` instead of its pinned model `anthropic/claude-opus-5-5`.",
    );
    expect(embed.description).toContain("[FOG-253](https://paperclip.example/FOG/issues/FOG-253) — Give Kickback its own profile");
    expect(embed.description).toContain("https://paperclip.example/FOG/agents/kickback/runs/run-1");
    expect(plugin.ctx.logger.warn).toHaveBeenCalledWith(
      "Kickback ran on stencil/deepseek/deepseek-v4.1-flash instead of its pinned model anthropic/claude-opus-5-5",
      expect.objectContaining({ runId: "run-1" }),
    );
  });

  it("posts nothing when the run used the pinned model", async () => {
    const plugin = mountPlugin({ provider: "anthropic", model: "claude-opus-5-5" });
    await plugin.setup();

    await plugin.emit("agent.run.failed");

    expect(plugin.channelPosts()).toHaveLength(0);
    expect(plugin.ctx.agents.get).toHaveBeenCalledWith("agent-1", COMPANY_ID);
    expect(plugin.ctx.logger.warn).not.toHaveBeenCalledWith("Could not check which model a run used", expect.anything());
  });
});
