import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch, postEmbed } from "../src/discord-api.js";
import { hostAccess, withHostAccess } from "../src/host-access.js";
import { MAX_RETRY_AFTER_MS, throwOnRetryableStatus, withRetry } from "../src/retry.js";
import { CommunityOutbox } from "../src/community-outbox.js";
import { OutboundLimiter } from "../src/outbound-safety.js";
import { fakeInvocationHost } from "./host-fidelity.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A ctx whose only host client fails the test if Discord traffic goes through it. */
function hostCtx(): PluginContext & { hostFetch: Mock } {
  const hostFetch = vi.fn(async () => {
    throw new Error("Missing or unknown invocation scope");
  });
  return {
    http: { fetch: hostFetch },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: { write: vi.fn(async () => undefined) },
    hostFetch,
  } as unknown as PluginContext & { hostFetch: Mock };
}

describe("discordFetch", () => {
  it("returns Discord's 204 as a success", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    const res = await discordFetch(hostCtx(), "token", "/channels/1/messages/2/reactions/%F0%9F%91%80/@me", { method: "PUT" });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(204);
  });

  it("calls Discord directly, so it works while an agent's tool call holds the host", async () => {
    // The host refuses every id-less worker call during an agent's tool call;
    // a Discord request made from a gateway event must not depend on it.
    const host = fakeInvocationHost();
    const ctx = hostCtx();
    const discord = vi.fn(async () => new Response('{"id":"9"}', { status: 200 }));
    vi.stubGlobal("fetch", discord);
    const release = host.holdToolCall();
    const res = await discordFetch(ctx, "token", "/channels/1/messages", { method: "POST", body: { content: "hi" } });
    release();
    expect(res.status).toBe(200);
    expect(ctx.hostFetch).not.toHaveBeenCalled();
    const [url, init] = discord.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://discord.com/api/v10/channels/1/messages");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bot token");
  });

  it("passes other answers through and still throws real network errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"message":"Missing Access"}', { status: 403 })));
    expect((await discordFetch(hostCtx(), "token", "/channels/1")).status).toBe(403);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    await expect(discordFetch(hostCtx(), "token", "/channels/1")).rejects.toThrow("fetch failed");
  });

  it("logs a refused send and reports it failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"message":"Missing Access"}', { status: 403 })));
    const ctx = hostCtx();
    expect(await postEmbed(ctx, "token", "1", { content: "x" })).toBe(false);
    expect(ctx.logger.warn).toHaveBeenCalledWith("Discord API error", expect.objectContaining({ status: 403 }));
    expect(ctx.logger.error).toHaveBeenCalledWith("Discord notification delivery failed", expect.anything());
  });
});

function rateLimited(retryAfterSeconds: string): Response {
  return new Response('{"message":"You are being rate limited."}', {
    status: 429,
    headers: { "Retry-After": retryAfterSeconds },
  });
}

describe("Discord rate limits", () => {
  it("never waits out a Retry-After longer than the cap", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = withRetry(async () => {
      calls += 1;
      const res = calls === 1 ? rateLimited("600") : new Response("{}", { status: 200 });
      throwOnRetryableStatus(res);
      return res;
    }, { deadlineAt: null });
    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS);
    expect((await done).status).toBe(200);
    expect(calls).toBe(2);
  });

  it("gives up inside a tool call's deadline and says nothing was sent", async () => {
    // The host fails a tool call after 30 s, whatever the plugin does later; a
    // send stuck behind a long Retry-After must answer well before that.
    vi.useFakeTimers();
    const discord = vi.fn(async () => rateLimited("8"));
    vi.stubGlobal("fetch", discord);
    // The worker's own gate: its tool calls carry the deadline every Discord call reads.
    const ctx = withHostAccess(hostCtx(), hostAccess);
    const outbox = new CommunityOutbox({
      ctx,
      companyId: "c1",
      token: "token",
      killSwitch: null,
      policy: { allowedLinkHosts: [], taskPrefixes: [], internalHosts: [], guildId: null },
      limiter: new OutboundLimiter({ perChannelPerHour: 0, perHour: 0, maxInARow: 0 }),
    });
    const started = Date.now();
    let answeredAfter = Infinity;
    const sent = hostAccess.tool(() => outbox.send({ channelId: "1", text: "hi", kind: "logged" }));
    void sent.then(() => (answeredAfter = Date.now() - started));
    await vi.advanceTimersByTimeAsync(30_000);
    // Two 8 s waits fit in the 20 s budget; a third would end past it.
    expect(discord).toHaveBeenCalledTimes(3);
    expect(await sent).toEqual({
      ok: false,
      reason: "Discord is rate limiting the bot right now, so nothing was sent to Discord.",
    });
    expect(answeredAfter).toBeLessThan(20_000);
  }, 10_000);
});
