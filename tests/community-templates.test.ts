import { describe, expect, it } from "vitest";
import {
  ALWAYS_DRAFT_KINDS,
  MISSING_FIELDS,
  REPLY_KINDS,
  STATUS_VALUES,
  SURFACES,
  TEMPLATE_KINDS,
  describeTemplates,
  isReplyKind,
  isTemplateKind,
  renderTemplate,
  type RenderResult,
  type ReportKind,
  type TemplateKind,
} from "../src/community-templates.js";

const DUP_URL = "https://discord.com/channels/111/222";
const REPORT_KINDS: ReportKind[] = ["bug", "feature"];

function ok(result: RenderResult): string {
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result.text;
}

function refused(result: RenderResult): string {
  if (result.ok) throw new Error(`expected refusal, got: ${result.text}`);
  return result.reason;
}

/** Every valid rendering we can produce, for the content checks below. */
function allRenderings(): string[] {
  const out: string[] = [];
  for (const reportKind of REPORT_KINDS) {
    const ctx = { reportKind, duplicateUrl: DUP_URL };
    for (const kind of ["welcome", "logged"] as const) {
      out.push(ok(renderTemplate(kind, {}, ctx)));
      for (const surface of Object.keys(SURFACES)) out.push(ok(renderTemplate(kind, { surface }, ctx)));
    }
    const fieldKeys = Object.keys(MISSING_FIELDS);
    for (let i = 0; i < fieldKeys.length; i += 5) {
      out.push(ok(renderTemplate("missing_details", { fields: fieldKeys.slice(i, i + 5) }, ctx)));
    }
    for (const status of Object.keys(STATUS_VALUES)) out.push(ok(renderTemplate("status", { status }, ctx)));
    out.push(ok(renderTemplate("duplicate", { duplicateOf: "thread-abc" }, ctx)));
  }
  return out;
}

describe("kind lists", () => {
  it("templates are reply kinds and always-draft kinds have no template", () => {
    for (const kind of TEMPLATE_KINDS) expect(isReplyKind(kind)).toBe(true);
    for (const kind of ALWAYS_DRAFT_KINDS) expect(isTemplateKind(kind)).toBe(false);
    expect([...ALWAYS_DRAFT_KINDS].sort()).toEqual(["apology", "other", "safety", "wont_do"]);
    expect(REPLY_KINDS.filter((k) => !isTemplateKind(k) && !ALWAYS_DRAFT_KINDS.has(k))).toEqual([]);
  });

  it("guards reject junk", () => {
    for (const v of ["Welcome", "", null, undefined, 3, ["welcome"], { kind: "welcome" }, "toString"]) {
      expect(isReplyKind(v)).toBe(false);
      expect(isTemplateKind(v)).toBe(false);
    }
  });
});

describe("renderTemplate: valid slots", () => {
  it("renders every kind", () => {
    const ctx = { reportKind: "bug" as const, duplicateUrl: DUP_URL };
    expect(ok(renderTemplate("welcome", undefined, ctx))).toContain("person");
    expect(ok(renderTemplate("logged", { surface: "iphone" }, ctx))).toContain("bug report about the iPhone app is logged");
    expect(ok(renderTemplate("logged", { surface: "tv_board" }, ctx))).toContain("bug report about the TV Board is logged");
    expect(ok(renderTemplate("logged", {}, { reportKind: "feature" }))).toContain("feature request is logged");
    expect(ok(renderTemplate("missing_details", { fields: ["steps", "page_url"] }, ctx))).toContain(
      "\n- the steps that lead to it\n- the page address (URL)\n",
    );
    expect(ok(renderTemplate("status", { status: "triaged" }, ctx))).toContain("queue");
    expect(ok(renderTemplate("duplicate", { duplicateOf: "x" }, ctx)).split("\n")).toContain(DUP_URL);
  });

  it("treats null optional slots as not given", () => {
    const ctx = { reportKind: "bug" as const };
    expect(ok(renderTemplate("welcome", { surface: null }, ctx))).toBe(ok(renderTemplate("welcome", {}, ctx)));
  });

  it("planned and in_progress promise no date or shipping", () => {
    for (const reportKind of REPORT_KINDS) {
      for (const status of ["planned", "in_progress"]) {
        const text = ok(renderTemplate("status", { status }, { reportKind }));
        expect(text).toMatch(/no date yet/);
        expect(text).not.toMatch(/\b(will (ship|be (released|fixed|available))|soon|next (week|month|release)|fixed)\b/i);
      }
    }
  });

  it("says fixed/live only for fixed_live, and asks to report if it still happens", () => {
    const text = ok(renderTemplate("status", { status: "fixed_live" }, { reportKind: "bug" }));
    expect(text).toMatch(/live for users/);
    expect(text).toMatch(/still happens/);
    for (const reportKind of REPORT_KINDS) {
      for (const status of Object.keys(STATUS_VALUES).filter((s) => s !== "fixed_live")) {
        expect(ok(renderTemplate("status", { status }, { reportKind }))).not.toMatch(/\b(fix|fixed|live)\b/i);
      }
    }
  });

  it("rendered texts carry no mentions, task ids, URLs (other than duplicateUrl), emoji or exclamation marks", () => {
    for (const text of allRenderings()) {
      expect(text).not.toContain("@");
      expect(text).not.toContain("!");
      expect(text).not.toMatch(/\b[A-Za-z]+-\d+\b/);
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
      const withoutDup = text.replace(DUP_URL, "");
      expect(withoutDup).not.toMatch(/https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|app|dev|ai|co)\b/i);
      expect(text).not.toMatch(/\b(AI|bot)\b/);
    }
  });
});

describe("renderTemplate: refusals", () => {
  const ctx = { reportKind: "bug" as const, duplicateUrl: DUP_URL };
  const cases: [string, TemplateKind, unknown, RegExp][] = [
    ["unknown slot name", "welcome", { surface: "web", note: "hi" }, /no slot "note".*Allowed slots: surface/],
    ["wrong-case slot name", "status", { Status: "triaged" }, /no slot "Status".*Allowed slots: status/],
    ["free text status", "status", { status: "fixed tomorrow, promise" }, /free text.*triaged, planned, in_progress/],
    ["wrong-case value", "logged", { surface: "Web" }, /free text.*web, tv_board, iphone, android/],
    ["prototype key", "logged", { surface: "toString" }, /web, tv_board, iphone, android/],
    ["number value", "status", { status: 1 }, /a number.*triaged/],
    ["object value", "logged", { surface: { web: true } }, /an? object.*web, tv_board, iphone/],
    ["array value", "status", { status: ["triaged"] }, /a list.*triaged/],
    ["missing status", "status", {}, /"status" slot is required.*triaged/],
    ["missing fields", "missing_details", {}, /"fields" slot is required.*app_version/],
    ["fields not a list", "missing_details", { fields: "steps" }, /list of 1 to 5.*app_version/],
    ["empty fields", "missing_details", { fields: [] }, /list of 1 to 5.*steps/],
    ["duplicate fields", "missing_details", { fields: ["steps", "steps"] }, /twice.*app_version/],
    ["six fields", "missing_details", { fields: ["app_version", "browser", "os", "device", "steps", "time"] }, /1 to 5/],
    ["free text field", "missing_details", { fields: ["steps", "your password"] }, /free text.*screenshot/],
    ["junk in fields", "missing_details", { fields: ["steps", 7] }, /a number.*steps/],
    ["missing duplicateOf", "duplicate", {}, /"duplicateOf" slot is required/],
    ["non-string duplicateOf", "duplicate", { duplicateOf: 12 }, /duplicateOf/],
    ["slots as array", "welcome", ["web"], /must be an object with: surface/],
    ["slots as string", "status", "triaged", /must be an object with: status/],
  ];
  for (const [name, kind, slots, reason] of cases) {
    it(`refuses ${name}`, () => {
      expect(refused(renderTemplate(kind, slots, ctx))).toMatch(reason);
    });
  }

  it("refuses duplicate without a resolved link", () => {
    for (const duplicateUrl of [undefined, null, "", "  ", "not a url", "https://a.b/x y"]) {
      expect(refused(renderTemplate("duplicate", { duplicateOf: "x" }, { reportKind: "bug", duplicateUrl }))).toMatch(
        /could not be turned into a thread link/,
      );
    }
  });

  it("refuses an unknown template kind", () => {
    expect(refused(renderTemplate("apology" as TemplateKind, {}, ctx))).toMatch(/welcome, logged, missing_details/);
  });
});

describe("describeTemplates", () => {
  it("has one line per template kind naming its allowed values", () => {
    const lines = describeTemplates().split("\n");
    expect(lines.map((l) => l.split(":")[0])).toEqual([...TEMPLATE_KINDS]);
    const text = lines.join("\n");
    for (const key of [...Object.keys(SURFACES), ...Object.keys(MISSING_FIELDS), ...Object.keys(STATUS_VALUES)]) {
      expect(text).toContain(key);
    }
  });
});
