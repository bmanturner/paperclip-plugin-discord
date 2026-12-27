import { describe, expect, it } from "vitest";
import { SAFETY_MESSAGE, THREAT_MESSAGE } from "../src/approved-texts.js";
import {
  SENSITIVE_KINDS,
  REPLY_KINDS,
  ROUTINE_KINDS,
  STATUS_VALUES,
  TEMPLATE_KINDS,
  describeTemplates,
  isReplyKind,
  isRoutineKind,
  isTemplateKind,
  renderTemplate,
  type RenderResult,
  type SlottedKind,
} from "../src/community-templates.js";

const DUP_URL = "https://discord.com/channels/111/222";
const bug = { reportKind: "bug" as const, duplicateUrl: DUP_URL };
const feature = { reportKind: "feature" as const, duplicateUrl: DUP_URL };

function ok(result: RenderResult): string {
  if (!result.ok) throw new Error(`expected ok, got: ${result.reason}`);
  return result.text;
}

function refused(result: RenderResult): string {
  if (result.ok) throw new Error(`expected a refusal, got: ${result.text}`);
  return result.reason;
}

// The approved golden-example text (FOG-125, Dec 26, 2026), word for word.
describe("renderTemplate: the approved wording", () => {
  it("welcome", () => {
    expect(ok(renderTemplate("welcome", {}, bug))).toBe("Thanks for the report. It's going to the team now.");
    expect(ok(renderTemplate("welcome", undefined, feature))).toBe("Thanks for the idea. I'm passing it to the team.");
  });

  it("logged", () => {
    expect(ok(renderTemplate("logged", {}, bug))).toBe(
      "Logged. The team will look at it, and I'll post here when there's an update.",
    );
    expect(ok(renderTemplate("logged", {}, feature))).toBe(
      "Logged. The team reviews feature requests and decides which ones to take on. I'll post the decision here.",
    );
  });

  it("status, the same for bugs and feature requests", () => {
    const expected: Record<string, string> = {
      triaged: "Update: the team has reviewed this and it's on their list. There's no date yet; I'll post here when that changes.",
      planned: "Update: this is now marked *Planned*. That isn't a date, but I'll post here when there's more to share.",
      in_progress: "Update: the team is working on this now. I'll post here once it's live.",
      fix_coming: "Update: the fix is done and will be in an upcoming release. I'll post here once it's out.",
    };
    // fixed is covered below: it needs the release gate.
    expect(Object.keys(STATUS_VALUES)).toEqual([...Object.keys(expected), "fixed"]);
    for (const [status, text] of Object.entries(expected)) {
      expect(ok(renderTemplate("status", { status }, bug))).toBe(text);
      expect(ok(renderTemplate("status", { status }, feature))).toBe(text);
      // No public reason on the triage task: the plain template.
      expect(ok(renderTemplate("status", { status }, { ...bug, publicReason: null }))).toBe(text);
    }
  });

  it("status quotes the team's public reason between its news and its closing line (FOG-179)", () => {
    const publicReason = "You can already set a venue by editing the score from its ⋮ menu.";
    expect(ok(renderTemplate("status", { status: "planned" }, { ...bug, publicReason }))).toBe(
      `Update: this is now marked *Planned*. From the team: ${publicReason} That isn't a date, but I'll post here when there's more to share.`,
    );
    // A reason without closing punctuation still ends as a sentence.
    expect(ok(renderTemplate("status", { status: "in_progress" }, { ...bug, publicReason: "It only happens on tablets" }))).toBe(
      "Update: the team is working on this now. From the team: It only happens on tablets. I'll post here once it's live.",
    );
    // A fixed status names its release and never carries an older reason.
    expect(ok(renderTemplate("status", { status: "fixed" }, { ...bug, publicReason, release: "1.4.2" }))).not.toContain("From the team");
  });

  it("fix_coming names the app from the triage form's surface (FOG-179)", () => {
    const fixComing = (surface: string | null) => ok(renderTemplate("status", { status: "fix_coming" }, { ...bug, surface }));
    expect(fixComing("android")).toBe(
      "Update: the fix is done and will be in an upcoming release of the Android app. I'll post here once it's out.",
    );
    expect(fixComing("iphone")).toBe("Update: the fix is done and will be in an upcoming release of the iPhone app. I'll post here once it's out.");
    expect(fixComing("web")).toBe("Update: the fix is done and will be in an upcoming update of the web app. I'll post here once it's out.");
    expect(fixComing("tv_board")).toBe("Update: the fix is done and will be in an upcoming update of the TV Board. I'll post here once it's out.");
    for (const none of [null, "unknown", "constructor"]) {
      expect(fixComing(none)).toBe("Update: the fix is done and will be in an upcoming release. I'll post here once it's out.");
    }
    expect(ok(renderTemplate("status", { status: "fix_coming" }, { ...bug, surface: "android", publicReason: "Until then, use the web app." }))).toBe(
      "Update: the fix is done and will be in an upcoming release of the Android app. From the team: Until then, use the web app. I'll post here once it's out.",
    );
  });

  it("fixed says live only with the release from the triage task's released label (FOG-170, FOG-185)", () => {
    for (const release of ["1.4.2", "1.0.23+20", "2.0", " 1.4.2 "]) {
      expect(ok(renderTemplate("status", { status: "fixed" }, { ...feature, release }))).toBe(
        `This is fixed in version ${release.trim()}, live now. If you still see it after refreshing the page or restarting the app, reply here.`,
      );
    }
    // A Fixed verdict with no released label never becomes "live now", whatever the team's reason says.
    for (const release of [undefined, null, "", "  "]) {
      const reason = refused(renderTemplate("status", { status: "fixed" }, { ...bug, release, publicReason: "It has been fixed." }));
      expect(reason).toMatch(/labelled the triage task "released" .* no such label yet/);
    }
    for (const release of ["next week", "v1.4.2", "10.0.0.1", "142", "1.4.2, live now"]) {
      expect(refused(renderTemplate("status", { status: "fixed" }, { ...bug, release }))).toMatch(/"released" label isn't a version number/);
    }
  });

  it("duplicate", () => {
    expect(ok(renderTemplate("duplicate", { duplicateOf: "FOG-9" }, bug))).toBe(
      `Thanks! This one's already being tracked here: ${DUP_URL}. Anything you add there helps.`,
    );
  });

  it("safety: the approved safety message and its companion", () => {
    expect(ok(renderTemplate("safety", { message: "self_harm" }, bug))).toBe(SAFETY_MESSAGE);
    expect(ok(renderTemplate("safety", { message: "threat" }, bug))).toBe(THREAT_MESSAGE);
  });
});

describe("renderTemplate: refusals", () => {
  const cases: Array<[string, SlottedKind, unknown, RegExp]> = [
    ["a slot on welcome", "welcome", { surface: "web" }, /no slot "surface"\. Allowed slots: none/],
    ["free text in a slot", "status", { status: "shipping Friday" }, /got free text; it must be one of: triaged, planned, in_progress, fix_coming, fixed/],
    ["the retired fixed_live status", "status", { status: "fixed_live" }, /got free text/],
    ["a wrong-case value", "status", { status: "Triaged" }, /got free text/],
    ["a prototype key", "status", { status: "constructor" }, /got free text/],
    ["an object value", "status", { status: { x: 1 } }, /got a object/],
    ["missing status", "status", {}, /"status" slot is required/],
    ["slots as an array", "status", ["triaged"], /must be an object with: status/],
    ["a safety message not on the list", "safety", { message: "Please call me" }, /one of: self_harm, threat/],
    ["safety without its slot", "safety", {}, /"message" slot is required/],
    // The liaison can't name a release: only the triage task's label can (FOG-185).
    ["a version slot", "status", { status: "fixed", version: "1.4.2" }, /no slot "version"\. Allowed slots: status/],
  ];
  for (const [name, kind, slots, reason] of cases) {
    it(`refuses ${name}`, () => {
      expect(refused(renderTemplate(kind, slots, bug))).toMatch(reason);
    });
  }

  it("refuses a duplicate without a resolved https link", () => {
    for (const duplicateUrl of [null, "", "http://discord.com/x", "https://a b"]) {
      expect(refused(renderTemplate("duplicate", { duplicateOf: "FOG-9" }, { reportKind: "bug", duplicateUrl }))).toMatch(
        /could not be turned into a thread link/,
      );
    }
  });

  it("refuses a kind with no template", () => {
    expect(refused(renderTemplate("apology" as SlottedKind, {}, bug))).toMatch(/Templates: welcome, logged, status, duplicate, safety\./);
    // The liaison writes its own follow-up questions (FOG-186): there is no missing_details template.
    expect(refused(renderTemplate("missing_details" as SlottedKind, { fields: ["surface"] }, bug))).toMatch(/no template/);
  });
});

describe("kinds", () => {
  it("wont_do, apology, safety and other are the sensitive kinds", () => {
    expect([...SENSITIVE_KINDS].sort()).toEqual(["apology", "other", "safety", "wont_do"]);
    expect(REPLY_KINDS.filter((k) => !SENSITIVE_KINDS.has(k))).toEqual([...ROUTINE_KINDS]);
    expect(ROUTINE_KINDS.filter((k) => !isTemplateKind(k))).toEqual(["missing_details"]);
    expect(isReplyKind("safety")).toBe(true);
    expect(isRoutineKind("safety")).toBe(false);
    expect(isTemplateKind("safety")).toBe(false);
  });
});

describe("describeTemplates", () => {
  it("has one line per slotted kind naming its allowed values", () => {
    const lines = describeTemplates().split("\n");
    expect(lines.map((l) => l.split(":")[0])).toEqual([...TEMPLATE_KINDS, "safety"]);
    const text = lines.join("\n");
    for (const key of [...Object.keys(STATUS_VALUES), "self_harm", "threat"]) {
      expect(text).toContain(key);
    }
  });
});
