import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { _resetUntrustedLabelCache, resolveUntrustedInputLabelId } from "../src/untrusted-label.js";

const COMPANY = "11111111-1111-1111-1111-111111111111";
const LABEL = "bf658b12-8b0d-4a98-976c-6c312e7bda6b";

function makeCtx() {
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as unknown as PluginContext & {
    logger: { warn: Mock };
  };
}

function labelsResponse(labels: unknown) {
  return new Response(JSON.stringify(labels), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("resolveUntrustedInputLabelId", () => {
  beforeEach(() => _resetUntrustedLabelCache());
  afterEach(() => vi.unstubAllGlobals());

  it("finds the label by its key in the company's labels and caches it", async () => {
    const fetch = vi.fn(async () =>
      labelsResponse([
        { id: "other", labelKey: "triaged", name: "triaged" },
        { id: LABEL, labelKey: "untrusted-input", name: "untrusted-input" },
      ]),
    );
    vi.stubGlobal("fetch", fetch);
    const ctx = makeCtx();

    expect(await resolveUntrustedInputLabelId(ctx, COMPANY, "https://paperclip.example.com/", "board-key")).toBe(LABEL);
    expect(await resolveUntrustedInputLabelId(ctx, COMPANY, "https://paperclip.example.com/", "board-key")).toBe(LABEL);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://paperclip.example.com/api/companies/${COMPANY}/labels`);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer board-key");
  });

  it("returns null with a warning when the company has no such label, and looks again next time", async () => {
    const fetch = vi.fn(async () => labelsResponse([{ id: "other", labelKey: "triaged" }]));
    vi.stubGlobal("fetch", fetch);
    const ctx = makeCtx();

    expect(await resolveUntrustedInputLabelId(ctx, COMPANY, "https://paperclip.example.com")).toBeNull();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(labelsResponse([{ id: LABEL, labelKey: "untrusted-input" }]));
    expect(await resolveUntrustedInputLabelId(ctx, COMPANY, "https://paperclip.example.com")).toBe(LABEL);
  });

  it("returns null with a warning when the labels route refuses the plugin", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Forbidden", { status: 403 })));
    const ctx = makeCtx();

    expect(await resolveUntrustedInputLabelId(ctx, COMPANY, "https://paperclip.example.com")).toBeNull();
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("untrusted-input"), expect.objectContaining({ companyId: COMPANY }));
  });
});
