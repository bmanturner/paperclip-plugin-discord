import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleInteraction, type CommandContext } from "../src/commands.js";

// ---------------------------------------------------------------------------
// FOG-122: every slash command, autocomplete and button is authorized by the
// caller's Discord user ID, and every id a user supplies is format-checked
// before it reaches a Paperclip or Discord URL.
// ---------------------------------------------------------------------------

const mockPaperclipFetch = vi.fn();
vi.mock("../src/paperclip-fetch.js", () => ({
  paperclipFetch: (...args: unknown[]) => mockPaperclipFetch(...args),
}));

const MODERATOR_ID = "100000000000000001";
const OUTSIDER_ID = "100000000000000999";
const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "33333333-3333-4333-8333-333333333333";
const ESCALATION_ID = "esc_1700000000000_abc123";

/** The moderator as Discord shows them. Anyone can take the same names. */
const moderatorNames = { username: "brendan", global_name: "Brendan" };

beforeEach(() => {
  mockPaperclipFetch.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: () => Promise.resolve(""),
  });
});

function makeCtx() {
  return {
    metrics: { write: vi.fn().mockResolvedValue(undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    agents: {
      list: vi.fn().mockResolvedValue([{ id: "agent-1", name: "Builder" }]),
      invoke: vi.fn(),
      sessions: { create: vi.fn(), sendMessage: vi.fn(), close: vi.fn() },
    },
    issues: { list: vi.fn().mockResolvedValue([]), get: vi.fn().mockResolvedValue(null), update: vi.fn() },
    companies: { list: vi.fn().mockResolvedValue([{ id: COMPANY_ID, name: "Acme" }]) },
    projects: { list: vi.fn().mockResolvedValue([]) },
    state: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(undefined) },
    events: { emit: vi.fn() },
    http: { fetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "thread-1" }) }) },
  } as any;
}

const cmdCtx: CommandContext = {
  baseUrl: "http://localhost:3100",
  companyId: COMPANY_ID,
  token: "test-token",
  paperclipBoardApiKey: "board-key",
  defaultChannelId: "1490608926423646298",
  moderatorUserIds: new Set([MODERATOR_ID]),
};

function asMember(id: string, names = moderatorNames) {
  return { member: { user: { id, ...names } } };
}

function clipApprove(id: string) {
  return { type: 2, data: { name: "clip", options: [{ name: "approve", options: [{ name: "id", value: id }] }] } };
}

function button(customId: string) {
  return { type: 3, data: { name: "button", custom_id: customId, component_type: 2 } };
}

const acpSpawn = {
  type: 2,
  data: {
    name: "acp",
    options: [{ name: "spawn", options: [{ name: "agent", value: "Builder" }, { name: "task", value: "rm -rf" }] }],
  },
};

/** Nothing reached Paperclip, Discord, an agent or plugin state. */
function expectNothingRan(ctx: ReturnType<typeof makeCtx>) {
  expect(mockPaperclipFetch).not.toHaveBeenCalled();
  expect(ctx.http.fetch).not.toHaveBeenCalled();
  expect(ctx.agents.invoke).not.toHaveBeenCalled();
  expect(ctx.agents.sessions.create).not.toHaveBeenCalled();
  expect(ctx.issues.update).not.toHaveBeenCalled();
  expect(ctx.state.get).not.toHaveBeenCalled();
  expect(ctx.state.set).not.toHaveBeenCalled();
  expect(ctx.events.emit).not.toHaveBeenCalled();
}

function expectRefusal(result: any) {
  expect(result.type).toBe(4);
  expect(result.data.flags).toBe(64);
  expect(result.data.content).toContain("moderators");
}

describe("authorization by Discord user ID", () => {
  it("still answers PING with PONG", async () => {
    expect(await handleInteraction(makeCtx(), { type: 1 }, cmdCtx)).toEqual({ type: 1 });
  });

  it("/acp spawn from a non-moderator does nothing", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(ctx, { ...acpSpawn, ...asMember(OUTSIDER_ID) }, cmdCtx);
    expectRefusal(result);
    expectNothingRan(ctx);
    expect(ctx.agents.list).not.toHaveBeenCalled();
  });

  it("/acp spawn from a moderator runs", async () => {
    const ctx = makeCtx();
    await handleInteraction(ctx, { ...acpSpawn, ...asMember(MODERATOR_ID) }, cmdCtx);
    expect(ctx.http.fetch).toHaveBeenCalled();
  });

  it("refuses an interaction that names no user", async () => {
    const ctx = makeCtx();
    expectRefusal(await handleInteraction(ctx, clipApprove(APPROVAL_ID), cmdCtx));
    expectNothingRan(ctx);
  });

  it("refuses everyone while no moderators are configured", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(
      ctx,
      { ...clipApprove(APPROVAL_ID), ...asMember(MODERATOR_ID) },
      { ...cmdCtx, moderatorUserIds: new Set() },
    );
    expectRefusal(result);
    expectNothingRan(ctx);
  });

  it("reads the user from `user` in a DM", async () => {
    const ctx = makeCtx();
    await handleInteraction(ctx, { ...clipApprove(APPROVAL_ID), user: { id: MODERATOR_ID } }, cmdCtx);
    expect(mockPaperclipFetch).toHaveBeenCalledTimes(1);

    mockPaperclipFetch.mockClear();
    const outsider = makeCtx();
    expectRefusal(await handleInteraction(outsider, { ...clipApprove(APPROVAL_ID), user: { id: OUTSIDER_ID } }, cmdCtx));
    expectNothingRan(outsider);
  });

  it("gives a non-moderator no autocomplete choices", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(
      ctx,
      {
        type: 4,
        data: { name: "clip", options: [{ name: "connect", options: [{ name: "company", value: "", focused: true }] }] },
        ...asMember(OUTSIDER_ID),
      },
      cmdCtx,
    );
    expect(result).toEqual({ type: 8, data: { choices: [] } });
    expect(ctx.companies.list).not.toHaveBeenCalled();
  });

  it("refuses every button from a non-moderator", async () => {
    for (const customId of [
      `approval_reject_${APPROVAL_ID}`,
      `esc_dismiss_${COMPANY_ID}_${ESCALATION_ID}`,
      "wf_approve_wf_1700000000000_abc123",
      "handoff_approve_hoff_1700000000000_abc123",
      "disc_end_disc_1700000000000_abc123",
      `issue_reopen_${APPROVAL_ID}`,
      `digest_blocked_${COMPANY_ID}`,
    ]) {
      const ctx = makeCtx();
      expectRefusal(await handleInteraction(ctx, { ...button(customId), ...asMember(OUTSIDER_ID) }, cmdCtx));
      expectNothingRan(ctx);
      expect(ctx.issues.list).not.toHaveBeenCalled();
    }
  });

  it("leaves another app's slash command alone, whoever runs it", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(
      ctx,
      { type: 2, data: { name: "status", options: [] }, ...asMember(OUTSIDER_ID) },
      cmdCtx,
    );
    expect(result).toBeUndefined();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});

describe("a look-alike of a moderator (same username and global_name, different ID)", () => {
  it("cannot approve with the button", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(
      ctx,
      { ...button(`approval_approve_${APPROVAL_ID}`), ...asMember(OUTSIDER_ID, moderatorNames) },
      cmdCtx,
    );
    expectRefusal(result);
    expectNothingRan(ctx);
  });

  it("cannot approve with /clip approve", async () => {
    const ctx = makeCtx();
    const result = await handleInteraction(
      ctx,
      { ...clipApprove(APPROVAL_ID), ...asMember(OUTSIDER_ID, moderatorNames) },
      cmdCtx,
    );
    expectRefusal(result);
    expectNothingRan(ctx);
  });
});

describe("records carry the moderator's user ID", () => {
  it("/clip approve records discord:<id> and shows a mention", async () => {
    const ctx = makeCtx();
    const result = (await handleInteraction(
      ctx,
      { ...clipApprove(APPROVAL_ID), ...asMember(MODERATOR_ID) },
      cmdCtx,
    )) as any;
    const [url, init] = mockPaperclipFetch.mock.calls[0]!;
    expect(url).toBe(`http://localhost:3100/api/approvals/${APPROVAL_ID}/approve`);
    expect(JSON.parse(init.body)).toEqual({ decidedByUserId: `discord:${MODERATOR_ID}` });
    expect(result.data.embeds[0].description).toContain(`<@${MODERATOR_ID}>`);
    expect(result.data.embeds[0].description).not.toContain("brendan");
  });

  it("the reject button records discord:<id>", async () => {
    const ctx = makeCtx();
    await handleInteraction(ctx, { ...button(`approval_reject_${APPROVAL_ID}`), ...asMember(MODERATOR_ID) }, cmdCtx);
    const [url, init] = mockPaperclipFetch.mock.calls[0]!;
    expect(url).toBe(`http://localhost:3100/api/approvals/${APPROVAL_ID}/reject`);
    expect(JSON.parse(init.body)).toEqual({ decidedByUserId: `discord:${MODERATOR_ID}` });
  });

  it("an escalation button records and reports resolvedBy as discord:<id>", async () => {
    const ctx = makeCtx();
    ctx.state.get.mockResolvedValue({
      escalationId: ESCALATION_ID,
      companyId: COMPANY_ID,
      agentName: "Support",
      reason: "needs a human",
      status: "pending",
    });
    await handleInteraction(
      ctx,
      { ...button(`esc_dismiss_${COMPANY_ID}_${ESCALATION_ID}`), ...asMember(MODERATOR_ID) },
      cmdCtx,
    );
    expect(ctx.state.get).toHaveBeenCalledWith(
      expect.objectContaining({ scopeId: COMPANY_ID, stateKey: `escalation_${ESCALATION_ID}` }),
    );
    expect(ctx.state.set).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resolvedBy: `discord:${MODERATOR_ID}`, resolution: "dismissed" }),
    );
    expect(ctx.events.emit).toHaveBeenCalledWith(
      "escalation-resolved",
      COMPANY_ID,
      expect.objectContaining({ resolvedBy: `discord:${MODERATOR_ID}` }),
    );
  });
});

describe("user-supplied ids are format-checked before any fetch", () => {
  it("/clip approve id:../x makes no fetch", async () => {
    const ctx = makeCtx();
    const result = (await handleInteraction(ctx, { ...clipApprove("../x"), ...asMember(MODERATOR_ID) }, cmdCtx)) as any;
    expect(result.data.flags).toBe(64);
    expect(result.data.content).toContain("not valid");
    expectNothingRan(ctx);
  });

  it("/clip approve with a traversal to another company's API makes no fetch", async () => {
    const ctx = makeCtx();
    await handleInteraction(
      ctx,
      { ...clipApprove(`../../companies/${COMPANY_ID}/secrets`), ...asMember(MODERATOR_ID) },
      cmdCtx,
    );
    expectNothingRan(ctx);
  });

  it.each([
    "approval_approve_../x",
    "approval_reject_../../companies/x",
    `approval_approve_${APPROVAL_ID}/../x`,
    "issue_reopen_../x",
    "issue_assign_not-a-uuid",
    "digest_blocked_../x",
    `esc_dismiss_${COMPANY_ID}_../x`,
    "esc_reply_esc_1/../x",
    "esc_explode_esc_1700000000000_abc123",
    "wf_approve_../x",
    "wf_reject_wf_1700000000000_abc/../x",
    "handoff_approve_../x",
    "handoff_approve_hoff_1_a_b",
    "disc_end_../x",
    "disc_continue_disc_1700000000000_ABC",
  ])("refuses the malformed button id %s before doing anything", async (customId) => {
    const ctx = makeCtx();
    const result = (await handleInteraction(ctx, { ...button(customId), ...asMember(MODERATOR_ID) }, cmdCtx)) as any;
    expect(result.type).toBe(4);
    expect(result.data.flags).toBe(64);
    expect(result.data.content).toContain("not valid");
    expectNothingRan(ctx);
    expect(ctx.issues.list).not.toHaveBeenCalled();
    expect(ctx.issues.get).not.toHaveBeenCalled();
    expect(ctx.companies.list).not.toHaveBeenCalled();
  });
});
