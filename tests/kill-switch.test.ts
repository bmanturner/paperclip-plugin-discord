import { describe, it, expect, vi, afterEach } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { KillSwitch } from "../src/kill-switch.js";
import { discordFetch, postEmbed, setDiscordSendGate, SEND_BLOCKED_STATUS } from "../src/discord-api.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const POST_IN_THREAD = ["POST", "/channels/500000000000000001/messages"] as const;

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

function makeCtx(saved: unknown = null) {
  const fake = {
    state: { get: vi.fn(async () => saved), set: vi.fn(async () => undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: { write: vi.fn(async () => undefined) },
    http: {
      fetch: vi.fn(async () => new Response(JSON.stringify({ id: "1" }), { status: 200 })),
    },
  };
  // Discord is called with the runtime's fetch (src/discord-api.ts).
  vi.stubGlobal("fetch", fake.http.fetch);
  // The fake implements only what the kill switch and discordFetch touch.
  return Object.assign(fake as unknown as PluginContext, { fake });
}

afterEach(() => {
  setDiscordSendGate(null);
  vi.unstubAllGlobals();
});

describe("KillSwitch state", () => {
  it("starts closed: nothing is sent before the saved state is read", () => {
    const ks = new KillSwitch();
    expect(ks.current).toBe("unknown");
    expect(ks.blockReason()).toMatch(/kill switch/);
    expect(ks.gate(...POST_IN_THREAD)).toMatch(/stays silent/);
  });

  it("loads running when it was never stopped, or when the last change resumed it", async () => {
    const never = new KillSwitch();
    expect(await never.load(makeCtx(null), COMPANY)).toBe("running");
    expect(never.gate(...POST_IN_THREAD)).toBeNull();

    const resumed = new KillSwitch();
    const ctx = makeCtx({ stopped: false, by: "300000000000000001", at: "2026-12-01T00:00:00.000Z" });
    expect(await resumed.load(ctx, COMPANY)).toBe("running");
    expect(resumed.lastChange?.by).toBe("300000000000000001");
    expect(ctx.fake.state.get).toHaveBeenCalledWith({ scopeKind: "company", scopeId: COMPANY, stateKey: "community_kill_switch" });
  });

  it("loads stopped after a restart that followed /community stop", async () => {
    const ks = new KillSwitch();
    expect(await ks.load(makeCtx({ stopped: true, by: "300000000000000001", at: "x" }), COMPANY)).toBe("stopped");
    expect(ks.gate(...POST_IN_THREAD)).toMatch(/stopped by its kill switch/);
  });

  it("stays closed when the state cannot be read", async () => {
    const ks = new KillSwitch();
    const ctx = makeCtx();
    ctx.fake.state.get.mockRejectedValue(new Error("state store down"));
    expect(await ks.load(ctx, COMPANY)).toBe("unknown");
    expect(ks.gate(...POST_IN_THREAD)).not.toBeNull();
    expect(ctx.fake.logger.error).toHaveBeenCalled();
  });

  it("stops in memory before the stop is saved, and stays stopped when saving fails", async () => {
    const ks = new KillSwitch(() => Date.parse("2026-12-26T10:00:00Z"));
    const ctx = makeCtx();
    await ks.load(ctx, COMPANY);
    const save = deferred();
    ctx.fake.state.set.mockReturnValueOnce(save.promise);

    const stopping = ks.stop(ctx, COMPANY, "300000000000000001");
    // The save has not finished, yet nothing may go out already.
    expect(ks.current).toBe("stopped");
    expect(ks.gate(...POST_IN_THREAD)).not.toBeNull();
    save.resolve();
    expect(await stopping).toBe(true);
    expect(ctx.fake.state.set).toHaveBeenCalledWith(expect.objectContaining({ stateKey: "community_kill_switch" }), {
      stopped: true,
      by: "300000000000000001",
      at: "2026-12-26T10:00:00.000Z",
    });

    const failing = new KillSwitch();
    await failing.load(ctx, COMPANY);
    ctx.fake.state.set.mockRejectedValueOnce(new Error("write failed"));
    expect(await failing.stop(ctx, COMPANY, "300000000000000001")).toBe(false);
    expect(failing.current).toBe("stopped");
    expect(failing.gate(...POST_IN_THREAD)).not.toBeNull();
  });

  it("resumes only once the resume is saved", async () => {
    const ks = new KillSwitch();
    const ctx = makeCtx({ stopped: true, by: "1", at: "x" });
    await ks.load(ctx, COMPANY);
    const save = deferred();
    ctx.fake.state.set.mockReturnValueOnce(save.promise);

    const resuming = ks.resume(ctx, COMPANY, "300000000000000001");
    expect(ks.current).toBe("stopped");
    expect(ks.gate(...POST_IN_THREAD)).not.toBeNull();
    save.resolve();
    expect(await resuming).toBe(true);
    expect(ks.current).toBe("running");
    expect(ks.gate(...POST_IN_THREAD)).toBeNull();

    ctx.fake.state.set.mockRejectedValueOnce(new Error("write failed"));
    await ks.stop(ctx, COMPANY, "300000000000000001");
    ctx.fake.state.set.mockRejectedValueOnce(new Error("write failed"));
    expect(await ks.resume(ctx, COMPANY, "300000000000000001")).toBe(false);
    expect(ks.current).toBe("stopped");
  });
});

describe("KillSwitch gate", () => {
  const stopped = new KillSwitch();
  void stopped.stop(makeCtx(), COMPANY, "300000000000000001");

  it.each([
    ["GET", "/channels/500000000000000001"],
    ["HEAD", "/channels/500000000000000001"],
    ["DELETE", "/channels/500000000000000001/messages/600000000000000001"],
    ["delete", "/channels/500000000000000001/messages/600000000000000001"],
    ["PUT", "/applications/700000000000000001/guilds/100000000000000001/commands"],
    ["PATCH", "/webhooks/700000000000000001/aW50ZXJhY3Rpb24.tok_en-1/messages/@original"],
  ])("lets %s %s through while stopped", (method, path) => {
    expect(stopped.gate(method, path)).toBeNull();
  });

  it.each([
    ["POST", "/channels/500000000000000001/messages"],
    ["post", "/channels/500000000000000001/messages"],
    ["PATCH", "/channels/500000000000000001"],
    ["PATCH", "/channels/500000000000000001/messages/600000000000000001"],
    ["PUT", "/channels/500000000000000001/pins/600000000000000001"],
    ["PUT", "/channels/500000000000000001/messages/600000000000000001/reactions/%F0%9F%91%8D/@me"],
    ["PUT", "/applications/700000000000000001/commands"],
    ["PUT", "/applications/700000000000000001/guilds/100000000000000001/commands/800000000000000001"],
    ["POST", "/webhooks/700000000000000001/token"],
    ["PATCH", "/webhooks/700000000000000001/token/messages/600000000000000001"],
    ["PATCH", "/webhooks/700000000000000001/token/messages/@original/../../../channels/1"],
    ["POST", "/channels/500000000000000001/threads"],
  ])("blocks %s %s while stopped", (method, path) => {
    expect(stopped.gate(method, path)).toMatch(/kill switch/);
  });
});

describe("discordFetch behind the gate", () => {
  it("refuses a blocked request with 423 without touching the network", async () => {
    const ks = new KillSwitch();
    setDiscordSendGate(ks.gate);
    const ctx = makeCtx();

    const res = await discordFetch(ctx, "token", "/channels/500000000000000001/messages", {
      method: "POST",
      body: { content: "hello" },
    });
    expect(res.status).toBe(SEND_BLOCKED_STATUS);
    expect(res.ok).toBe(false);
    expect((await res.json()).message).toMatch(/stays silent/);
    expect(ctx.fake.http.fetch).not.toHaveBeenCalled();

    // Reads still work, so the bot can look things up while silent.
    const read = await discordFetch(ctx, "token", "/channels/500000000000000001");
    expect(read.status).toBe(200);
    expect(ctx.fake.http.fetch).toHaveBeenCalledTimes(1);
  });

  it("is not retried by the senders built on discordFetch", async () => {
    const ks = new KillSwitch();
    setDiscordSendGate(ks.gate);
    const ctx = makeCtx();
    expect(await postEmbed(ctx, "token", "500000000000000001", { content: "hi" })).toBe(false);
    expect(ctx.fake.http.fetch).not.toHaveBeenCalled();
  });

  it("lets everything through once running, and nothing when the gate is removed and reinstalled stopped", async () => {
    const ks = new KillSwitch();
    const ctx = makeCtx();
    await ks.load(ctx, COMPANY);
    setDiscordSendGate(ks.gate);
    expect((await discordFetch(ctx, "token", POST_IN_THREAD[1], { method: "POST", body: { content: "a" } })).status).toBe(200);
    await ks.stop(ctx, COMPANY, "300000000000000001");
    expect((await discordFetch(ctx, "token", POST_IN_THREAD[1], { method: "POST", body: { content: "b" } })).status).toBe(423);
    expect(ctx.fake.http.fetch).toHaveBeenCalledTimes(1);
  });
});
