import { describe, expect, it } from "vitest";
import { SAFETY_MESSAGE, THREAT_MESSAGE } from "../src/approved-texts.js";
import {
  SENSITIVE_KINDS,
  MISSING_FIELDS,
  REPLY_KINDS,
  STATUS_VALUES,
  TEMPLATE_KINDS,
  describeTemplates,
  isReplyKind,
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
    expect(ok(renderTemplate("welcome", {}, bug))).toBe(
      "Thanks for the report. I'm getting it ready for the team and may ask a couple of quick questions first.",
    );
    expect(ok(renderTemplate("welcome", undefined, feature))).toBe(
      "Thanks for the idea. I'm getting it ready for the team and may ask a couple of quick questions first.",
    );
  });

  it("logged", () => {
    expect(ok(renderTemplate("logged", {}, bug))).toBe(
      "Logged. The team will look at it, and I'll post here when there's an update.",
    );
    expect(ok(renderTemplate("logged", {}, feature))).toBe(
      "Logged. The team reviews feature requests and decides which ones to take on. I'll post the decision here.",
    );
  });

  it("missing_details: the filled example", () => {
    expect(ok(renderTemplate("missing_details", { fields: ["surface", "steps", "screenshot"] }, bug))).toBe(
      [
        "Thanks, that helps. A few more details for the team:",
        "- Was this on the website, the TV Board or a phone app?",
        "- What steps lead to it, starting from opening Flippd?",
        "- Could you add a screenshot? Please crop out any personal info first.",
      ].join("\n"),
    );
  });

  it("missing_details: every question", () => {
    expect(MISSING_FIELDS).toEqual({
      surface: "Was this on the website, the TV Board or a phone app?",
      browser_os: "Which browser and operating system were you using?",
      page_url: "Which page were you on? The address from the top of the browser is perfect.",
      app_version: "Which app version is it? It's under More options → About.",
      device: "Which phone or tablet was it?",
      steps: "What steps lead to it, starting from opening Flippd?",
      expected_actual: "What did you expect to happen, and what happened instead?",
      when: "Roughly when did it happen?",
      where: "Which venue or event was it?",
      game: "Which game was it on?",
      screenshot: "Could you add a screenshot? Please crop out any personal info first.",
    });
  });

  it("status, the same for bugs and feature requests", () => {
    const expected: Record<string, string> = {
      triaged: "Update: the team has reviewed this and it's on their list. There's no date yet; I'll post here when that changes.",
      planned: "Update: this is now marked *Planned*. That isn't a date, but I'll post here when there's more to share.",
      in_progress: "Update: the team is working on this now. I'll post here once it's live.",
      fix_coming: "Update: the fix is done and will be in an upcoming release. I'll post here once it's out.",
      fixed: "This is fixed and live now. If you still see it after refreshing the page or restarting the app, reply here.",
    };
    expect(Object.keys(STATUS_VALUES)).toEqual(Object.keys(expected));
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
    // A fixed status naming its release never carries an older reason.
    expect(ok(renderTemplate("status", { status: "fixed", version: "1.4.2" }, { ...bug, publicReason }))).not.toContain("From the team");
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

  it("fixed with the release it shipped in (FOG-170)", () => {
    for (const version of ["1.4.2", "1.0.23+20", "2.0", " 1.4.2 "]) {
      expect(ok(renderTemplate("status", { status: "fixed", version }, bug))).toBe(
        `This is fixed in version ${version.trim()}, live now. If you still see it after refreshing the page or restarting the app, reply here.`,
      );
    }
    // No version: the approved text above, unchanged.
    expect(ok(renderTemplate("status", { status: "fixed", version: null }, feature))).toBe(
      "This is fixed and live now. If you still see it after refreshing the page or restarting the app, reply here.",
    );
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
    ["fields not a list", "missing_details", { fields: "steps" }, /must be a list of 1 to 3/],
    ["empty fields", "missing_details", { fields: [] }, /must be a list of 1 to 3/],
    ["four fields", "missing_details", { fields: ["surface", "steps", "game", "when"] }, /must be a list of 1 to 3/],
    ["a repeated field", "missing_details", { fields: ["steps", "steps"] }, /lists "steps" twice/],
    ["a field not on the list", "missing_details", { fields: ["your password"] }, /got free text/],
    ["missing status", "status", {}, /"status" slot is required/],
    ["slots as an array", "status", ["triaged"], /must be an object with: status/],
    ["a safety message not on the list", "safety", { message: "Please call me" }, /one of: self_harm, threat/],
    ["safety without its slot", "safety", {}, /"message" slot is required/],
    ["a version on another status", "status", { status: "in_progress", version: "1.4.2" }, /only goes with status fixed/],
    ["a version with words", "status", { status: "fixed", version: "1.4.2, live now" }, /must be a version number such as 1\.4\.2/],
    ["a v-prefixed version", "status", { status: "fixed", version: "v1.4.2" }, /must be a version number/],
    ["a version shaped like an IP address", "status", { status: "fixed", version: "10.0.0.1" }, /must be a version number/],
    ["a single number", "status", { status: "fixed", version: "142" }, /must be a version number/],
    ["a numeric version", "status", { status: "fixed", version: 1.4 }, /must be a version number/],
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
    expect(refused(renderTemplate("apology" as SlottedKind, {}, bug))).toMatch(/welcome, logged, missing_details/);
  });
});

describe("kinds", () => {
  it("wont_do, apology, safety and other are the sensitive kinds", () => {
    expect([...SENSITIVE_KINDS].sort()).toEqual(["apology", "other", "safety", "wont_do"]);
    expect(REPLY_KINDS.filter((k) => !SENSITIVE_KINDS.has(k))).toEqual([...TEMPLATE_KINDS]);
    expect(isReplyKind("safety")).toBe(true);
    expect(isTemplateKind("safety")).toBe(false);
  });
});

describe("describeTemplates", () => {
  it("has one line per slotted kind naming its allowed values", () => {
    const lines = describeTemplates().split("\n");
    expect(lines.map((l) => l.split(":")[0])).toEqual([...TEMPLATE_KINDS, "safety"]);
    const text = lines.join("\n");
    for (const key of [...Object.keys(MISSING_FIELDS), ...Object.keys(STATUS_VALUES), "self_harm", "threat"]) {
      expect(text).toContain(key);
    }
  });
});
