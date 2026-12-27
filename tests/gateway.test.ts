import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { HostAccess } from "../src/host-access.js";

function makeCtx(): PluginContext {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    http: {
      fetch: vi.fn(),
    },
    metrics: { emit: vi.fn(), write: vi.fn(async () => undefined) },
  } as unknown as PluginContext;
}

describe("connectGateway", () => {
  let originalWebSocket: typeof globalThis.WebSocket;

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket;
    // Discord's GET /gateway/bot, which the gateway reads with native fetch.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ url: "wss://gateway.discord.test" }) })),
    );
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.unstubAllGlobals();
  });

  it("returns no-op and warns when WebSocket is not available", async () => {
    // Simulate an environment without WebSocket (Node < 21)
    // @ts-expect-error -- intentionally deleting global for test
    delete globalThis.WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();
    const handler = vi.fn();

    const result = await connectGateway(ctx, "fake-token", handler);

    expect(result).toEqual({ close: expect.any(Function) });
    expect(ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("WebSocket is not available"),
    );
    expect(handler).not.toHaveBeenCalled();
    result.close(); // should not throw
  });

  it("opens the socket without any host call, as it must outside a host invocation", async () => {
    // The worker opens the gateway outside every host invocation, where the
    // host denies a call while the configChanged that started it is in flight.
    // Reading the gateway address through ctx.http.fetch failed there on every
    // start, and the community bot never received a single slash command.
    const urls: string[] = [];
    globalThis.WebSocket = class {
      onopen = null;
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string) {
        urls.push(url);
      }
      send() {}
      close() {}
    } as unknown as typeof WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();
    (ctx.http.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Missing or unknown invocation scope"),
    );

    const result = await connectGateway(ctx, "fake-token", vi.fn());

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("wss://gateway.discord.test");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/gateway/bot"),
      { headers: { Authorization: "Bot fake-token" } },
    );
    result.close();
  });

  it("rejects instead of returning a dead handle when Discord gives no gateway address", async () => {
    // A handle that never connects would let the worker report the gateway as
    // connected while every interaction times out in Discord.
    const urls: string[] = [];
    globalThis.WebSocket = class {
      constructor(url: string) {
        urls.push(url);
      }
    } as unknown as typeof WebSocket;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })));

    const { connectGateway } = await import("../src/gateway.js");

    await expect(connectGateway(makeCtx(), "fake-token", vi.fn())).rejects.toThrow("401");
    expect(urls).toHaveLength(0);
  });

  it("does not throw 'Sent before connected' when a heartbeat tick fires on a CLOSED socket (2026-05-12 crash regression)", async () => {
    // Reproduce the InvalidStateError that crashed the worker for two weeks:
    // a heartbeat scheduled via setInterval fired between onclose firing and
    // the interval being cleared, calling ws.send on a CLOSED socket.
    //
    // Test must fail without the safeSend readyState guard. Two timing
    // constraints make this deterministic and prevent the ACK-timeout
    // teardown from clearing the interval BEFORE the regression-tick fires
    // (which previously made the test pass for the wrong reason):
    //
    //   1. Math.random is mocked to 0 so jitter is zero — first heartbeat
    //      sends at t=0 instead of at jitter ms.
    //   2. heartbeat_interval is large (10_000ms) so the ACK timeout from
    //      the first send is scheduled for t=20_000ms, well after the
    //      regression-exercising tick at t=10_000ms.
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);

    class FlakyFakeWebSocket {
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      static instances: FlakyFakeWebSocket[] = [];

      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];
      readyState = 1; // OPEN

      constructor(_url: string) {
        FlakyFakeWebSocket.instances.push(this);
      }

      send(payload: string) {
        if (this.readyState !== 1) {
          // Mirror the real WHATWG WebSocket behaviour.
          throw new DOMException("Sent before connected.", "InvalidStateError");
        }
        this.sent.push(payload);
      }

      close() {
        this.readyState = 3;
      }
    }

    // Expose OPEN/CLOSED on the static `WebSocket` reference the source reads.
    globalThis.WebSocket = FlakyFakeWebSocket as unknown as typeof WebSocket;

    // Re-import to pick up the patched WebSocket binding.
    vi.resetModules();
    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();
    // Heartbeat ack timeout writes a reconnection metric — stub it.
    (ctx as unknown as { metrics: { write: () => Promise<void> } }).metrics = {
      write: vi.fn().mockResolvedValue(undefined),
    };

    const result = await connectGateway(ctx, "fake-token", vi.fn(), undefined, {
      listenForMessages: false,
      includeMessageContent: false,
    });

    const socket = FlakyFakeWebSocket.instances[0];
    expect(socket).toBeDefined();

    // HELLO with a LARGE interval — keeps the ACK timeout far in the future
    // (at intervalMs * 2 = 20_000ms) so the regression tick at t=10_000ms
    // lands before any teardown clears the heartbeat interval.
    const intervalMs = 10_000;
    socket.onmessage?.({
      data: JSON.stringify({
        op: 10,
        d: { heartbeat_interval: intervalMs },
        s: null,
        t: null,
      }),
    });

    // jitter is 0, so the first heartbeat sends as soon as the next tick runs.
    // Advance 1ms to flush the jitter setTimeout(0) — first send fires here.
    vi.advanceTimersByTime(1);
    const firstSendCount = socket.sent.filter((p) => {
      try {
        return JSON.parse(p).op === 1;
      } catch {
        return false;
      }
    }).length;
    expect(firstSendCount).toBe(1);

    // Simulate the socket transitioning to CLOSED *before* the next interval
    // tick — exactly the race the real bug exercised.
    socket.readyState = FlakyFakeWebSocket.CLOSED;

    // Advance to t=intervalMs, which fires the FIRST interval tick. The ACK
    // timeout from t=0 was scheduled for t=2*intervalMs=20_000, so it has
    // NOT fired yet — the heartbeat interval is still live and tries to tick
    // on the CLOSED socket. Without the readyState guard, ws.send throws
    // InvalidStateError out of the setInterval callback and vitest re-throws
    // from advanceTimersByTime. With the guard, safeSend returns false and
    // no exception escapes.
    expect(() => vi.advanceTimersByTime(intervalMs)).not.toThrow();

    // No additional send happened (safeSend correctly skipped the CLOSED ws).
    const finalSendCount = socket.sent.filter((p) => {
      try {
        return JSON.parse(p).op === 1;
      } catch {
        return false;
      }
    }).length;
    expect(finalSendCount).toBe(firstSendCount);

    result.close();
    randomSpy.mockRestore();
    vi.useRealTimers();
  });

  it("uses guild-only intents when message subscriptions are disabled", async () => {
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];

      constructor(_url: string) {
        FakeWebSocket.instances.push(this);
      }

      send(payload: string) {
        this.sent.push(payload);
      }

      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();

    const result = await connectGateway(ctx, "fake-token", vi.fn(), undefined, {
      listenForMessages: false,
      includeMessageContent: false,
    });

    const socket = FakeWebSocket.instances[0];
    expect(socket).toBeDefined();

    socket.onmessage?.({
      data: JSON.stringify({
        op: 10,
        d: { heartbeat_interval: 10000 },
        s: null,
        t: null,
      }),
    });

    const identify = JSON.parse(socket.sent[0] ?? "{}");
    expect(identify.op).toBe(2);
    expect(identify.d.intents).toBe(1);

    result.close();
  });

  it("requests DIRECT_MESSAGES alongside guild message intents when listening for messages (#54)", async () => {
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];

      constructor(_url: string) {
        FakeWebSocket.instances.push(this);
      }

      send(payload: string) {
        this.sent.push(payload);
      }

      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();

    const onMessage = vi.fn();
    const result = await connectGateway(ctx, "fake-token", vi.fn(), onMessage, {
      listenForMessages: true,
      includeMessageContent: true,
    });

    const socket = FakeWebSocket.instances[0];
    socket.onmessage?.({
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 10000 }, s: null, t: null }),
    });

    const identify = JSON.parse(socket.sent[0] ?? "{}");
    expect(identify.op).toBe(2);
    const DIRECT_MESSAGES = 1 << 12;
    expect(identify.d.intents & DIRECT_MESSAGES).toBe(DIRECT_MESSAGES);
    expect(identify.d.intents).toBe(1 | 512 | 4096 | 32768);

    // A DM dispatch (no guild_id) reaches the message handler.
    const dm = {
      id: "m1",
      channel_id: "dm-1",
      content: "hi",
      author: { id: "u1", username: "alice" },
    };
    socket.onmessage?.({ data: JSON.stringify({ op: 0, d: dm, s: 2, t: "MESSAGE_CREATE" }) });
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(dm));

    result.close();
  });

  it("hands THREAD_CREATE (a new forum post) to onThreadCreate without extra intents", async () => {
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];

      constructor(_url: string) {
        FakeWebSocket.instances.push(this);
      }

      send(payload: string) {
        this.sent.push(payload);
      }

      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();

    const onThreadCreate = vi.fn(async () => {});
    const result = await connectGateway(ctx, "fake-token", vi.fn(), undefined, { onThreadCreate });

    const socket = FakeWebSocket.instances[0];
    socket.onmessage?.({
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 10000 }, s: null, t: null }),
    });
    expect(JSON.parse(socket.sent[0] ?? "{}").d.intents).toBe(1);

    const thread = { id: "t1", parent_id: "forum-1", name: "Crash", newly_created: true };
    socket.onmessage?.({ data: JSON.stringify({ op: 0, d: thread, s: 2, t: "THREAD_CREATE" }) });
    await vi.waitFor(() => expect(onThreadCreate).toHaveBeenCalledWith(thread));

    result.close();
  });

  it("hands message edits and deletes, thread renames and thread deletes to their handlers; a throwing handler breaks nothing", async () => {
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => Promise<void> | void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];

      constructor(_url: string) {
        FakeWebSocket.instances.push(this);
      }

      send(payload: string) {
        this.sent.push(payload);
      }

      close() {}
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const { connectGateway } = await import("../src/gateway.js");
    const ctx = makeCtx();

    // Every handler throws on its first call; dispatch must carry on regardless.
    const failOnce = () => vi.fn<(event: unknown) => Promise<void>>().mockRejectedValueOnce(new Error("handler blew up"));
    const onMessageUpdate = failOnce();
    const onMessageDelete = failOnce();
    const onThreadUpdate = failOnce();
    const onThreadDelete = failOnce();
    const onMessage = vi.fn(async () => {});
    const result = await connectGateway(ctx, "fake-token", vi.fn(), onMessage, {
      listenForMessages: true,
      includeMessageContent: true,
      onMessageUpdate,
      onMessageDelete,
      onThreadUpdate,
      onThreadDelete,
    });

    const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await socket.onmessage?.({
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 10000 }, s: null, t: null }),
    });
    let seq = 1;
    const dispatch = (t: string, d: unknown) => socket.onmessage?.({ data: JSON.stringify({ op: 0, d, s: seq++, t }) });

    const edit = { id: "m1", channel_id: "t1", guild_id: "g1", content: "edited", author: { id: "u1", username: "casey" } };
    const rename = { id: "t1", parent_id: "forum-1", name: "Crash on start" };
    for (let round = 0; round < 2; round++) {
      await dispatch("MESSAGE_UPDATE", edit);
      await dispatch("MESSAGE_DELETE", { id: "m1", channel_id: "t1", guild_id: "g1" });
      await dispatch("MESSAGE_DELETE_BULK", { ids: ["m2", "m3"], channel_id: "t1", guild_id: "g1" });
      await dispatch("THREAD_UPDATE", rename);
      await dispatch("THREAD_DELETE", { id: "t1", guild_id: "g1", parent_id: "forum-1", type: 11 });
    }
    // A later message still reaches its handler after all those failures.
    await dispatch("MESSAGE_CREATE", { id: "m9", channel_id: "t1", guild_id: "g1", content: "hi", author: { id: "u1", username: "casey" } });

    expect(onMessageUpdate).toHaveBeenCalledTimes(2);
    expect(onMessageUpdate).toHaveBeenCalledWith(edit);
    expect(onMessageDelete.mock.calls).toEqual([
      [{ ids: ["m1"], channel_id: "t1", guild_id: "g1" }],
      [{ ids: ["m2", "m3"], channel_id: "t1", guild_id: "g1" }],
      [{ ids: ["m1"], channel_id: "t1", guild_id: "g1" }],
      [{ ids: ["m2", "m3"], channel_id: "t1", guild_id: "g1" }],
    ]);
    expect(onThreadUpdate).toHaveBeenCalledTimes(2);
    expect(onThreadUpdate).toHaveBeenCalledWith(rename);
    expect(onThreadDelete).toHaveBeenCalledTimes(2);
    expect(onThreadDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "t1" }));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "m9" })));
    for (const label of ["message update", "message delete", "thread update", "thread delete"]) {
      expect(ctx.logger.error).toHaveBeenCalledWith(`Gateway ${label} handler error`, { errorMessage: "handler blew up" });
    }

    result.close();
  });

  it("holds events while an agent's tool call runs, and acknowledges an interaction at once, answering it afterwards", async () => {
    // The host refuses the plugin's own calls during an agent's tool call. A
    // gateway event that ran then lost its writes; one that simply waited would
    // leave a moderator's button press unacknowledged past Discord's 3 seconds.
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => Promise<void> | void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        FakeWebSocket.instances.push(this);
      }
      send() {}
      close() {}
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const discord = vi.fn(async (url: string) =>
      url.endsWith("/gateway/bot")
        ? new Response(JSON.stringify({ url: "wss://gateway.discord.test" }), { status: 200 })
        : new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", discord);

    const { connectGateway } = await import("../src/gateway.js");
    const access = new HostAccess();
    const ctx = makeCtx();
    const handled: string[] = [];
    const onInteraction = vi.fn(async (interaction: { type: number }) => {
      handled.push(`interaction ${interaction.type}`);
      return interaction.type === 2
        ? { type: 4, data: { content: "Stopped.", flags: 64 } }
        : { type: 7, data: { content: "Sent. Approved.", components: [] } };
    });
    const onMessage = vi.fn(async () => void handled.push("message"));
    const result = await connectGateway(ctx, "fake-token", onInteraction, onMessage, {
      listenForMessages: true,
      hostAccess: access,
    });
    const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    let seq = 1;
    const dispatch = (t: string, d: unknown) => socket.onmessage?.({ data: JSON.stringify({ op: 0, d, s: seq++, t }) });

    let endTool!: () => void;
    const tool = access.tool(() => new Promise<void>((resolve) => (endTool = resolve)));
    const command = { id: "i1", token: "tok1", application_id: "app1", type: 2, data: { name: "community" } };
    const button = { id: "i2", token: "tok2", application_id: "app1", type: 3, data: { custom_id: "intake:send:d1:h" } };
    const events = [
      dispatch("MESSAGE_CREATE", { id: "m1", channel_id: "t1", guild_id: "g1", content: "hi", author: { id: "u1", username: "casey" } }),
      dispatch("INTERACTION_CREATE", command),
      dispatch("INTERACTION_CREATE", button),
    ];
    await vi.waitFor(() => expect(discord).toHaveBeenCalledTimes(3));

    // Acknowledged with no handler run: a private "thinking" for the command, a silent deferral for the button.
    expect(handled).toEqual([]);
    const call = (n: number) => {
      const [url, init] = discord.mock.calls[n] as unknown as [string, RequestInit];
      return { url, method: init.method, body: JSON.parse(String(init.body)) };
    };
    expect(call(1)).toEqual({
      url: "https://discord.com/api/v10/interactions/i1/tok1/callback",
      method: "POST",
      body: { type: 5, data: { flags: 64 } },
    });
    expect(call(2)).toEqual({ url: "https://discord.com/api/v10/interactions/i2/tok2/callback", method: "POST", body: { type: 6 } });

    endTool();
    await tool;
    await Promise.all(events);
    expect(handled).toEqual(["message", "interaction 2", "interaction 3"]);
    // The answers replace the deferred reply and the button's message.
    expect(call(3)).toEqual({
      url: "https://discord.com/api/v10/webhooks/app1/tok1/messages/@original",
      method: "PATCH",
      body: { content: "Stopped.", flags: 64 },
    });
    expect(call(4)).toEqual({
      url: "https://discord.com/api/v10/webhooks/app1/tok2/messages/@original",
      method: "PATCH",
      body: { content: "Sent. Approved.", components: [] },
    });

    result.close();
  });
});

describe("respondViaCallback", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("handles 204 responses without error (Bug 1 regression)", async () => {
    // Simulate Discord returning 204 No Content on successful callback
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      text: () => Promise.resolve(""),
    }) as unknown as typeof fetch;

    const { respondViaCallback } = await import("../src/gateway.js");
    const ctx = makeCtx();

    await respondViaCallback(ctx, "interaction-1", "token-1", {
      type: 4,
      data: { content: "Hello" },
    });

    // Should not log any error or warning
    expect(ctx.logger.error).not.toHaveBeenCalled();
    expect(ctx.logger.warn).not.toHaveBeenCalled();

    // Should have called native fetch, not ctx.http.fetch
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/interactions/interaction-1/token-1/callback"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(ctx.http.fetch).not.toHaveBeenCalled();
  });

  it("logs warning on non-ok response", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: () => Promise.resolve("Bad Request"),
    }) as unknown as typeof fetch;

    const { respondViaCallback } = await import("../src/gateway.js");
    const ctx = makeCtx();

    await respondViaCallback(ctx, "interaction-1", "token-1", { type: 4 });

    expect(ctx.logger.warn).toHaveBeenCalledWith(
      "Interaction callback failed",
      expect.objectContaining({ status: 400 }),
    );
  });
});
