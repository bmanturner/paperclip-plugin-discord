import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch } from "../src/discord-api.js";

/** A ctx whose http.fetch rebuilds the host's answer the way the plugin SDK does. */
function sdkCtx(status: number, body = ""): PluginContext {
  return {
    http: { fetch: async () => new Response(body, { status }) },
  } as unknown as PluginContext;
}

describe("discordFetch", () => {
  it("returns Discord's 204 as a success, though the SDK cannot rebuild a no-body response", async () => {
    const res = await discordFetch(sdkCtx(204), "token", "/channels/1/messages/2/reactions/%F0%9F%91%80/@me", { method: "PUT" });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(204);
  });

  it("passes other answers through and still throws real network errors", async () => {
    const res = await discordFetch(sdkCtx(403, '{"message":"Missing Access"}'), "token", "/channels/1");
    expect(res.status).toBe(403);
    const failing = {
      http: {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
    } as unknown as PluginContext;
    await expect(discordFetch(failing, "token", "/channels/1")).rejects.toThrow("fetch failed");
  });
});
