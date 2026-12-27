/**
 * Server-side reply templates for the community liaison's `community_reply`.
 *
 * The liaison is an AI agent talking to members of a public Discord server, so
 * the routine replies (welcome, logged, asking for details, status updates,
 * duplicates) are written here rather than by the agent. The agent only picks a
 * template and fills fixed slots from short lists of known keys; anything else
 * is refused with a reason that lists the allowed values so it can retry.
 * That keeps promises (dates, fixes, refunds), internal identifiers, links and
 * mentions out of the routine replies entirely.
 *
 * The wording is the approved golden-example text (FOG-125, PhelpsGG's voice
 * sign-off, Dec 26, 2026). Changing any word needs a new approval from Brendan.
 * Templates never restate the problem and carry no pinball nod: both need a
 * person's judgment, so they appear only in drafts a person approves. The
 * plugin adds the AI disclosure line separately, so none appears here.
 */

import { SAFETY_MESSAGE, THREAT_MESSAGE } from "./approved-texts.js";

export const REPLY_KINDS = [
  "welcome",
  "logged",
  "missing_details",
  "status",
  "duplicate",
  "wont_do",
  "apology",
  "safety",
  "other",
] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

/** Kinds that have a server-side template, and may send on their own in templates mode. */
export const TEMPLATE_KINDS = ["welcome", "logged", "missing_details", "status", "duplicate"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

/** Kinds whose text the plugin writes from slots: the templates, plus the fixed safety messages. */
export type SlottedKind = TemplateKind | "safety";

/**
 * Saying no, apologising, safety and free text are sensitive ground: in every
 * mode a person approves these kinds, unless intakeApproveSensitiveReplies is
 * turned off, which lets them send on their own in live mode.
 */
export const SENSITIVE_KINDS: ReadonlySet<ReplyKind> = new Set<ReplyKind>([
  "wont_do",
  "apology",
  "safety",
  "other",
]);

export function isReplyKind(v: unknown): v is ReplyKind {
  return typeof v === "string" && (REPLY_KINDS as readonly string[]).includes(v);
}

export function isTemplateKind(v: unknown): v is TemplateKind {
  return typeof v === "string" && (TEMPLATE_KINDS as readonly string[]).includes(v);
}

export function isSlottedKind(v: unknown): v is SlottedKind {
  return v === "safety" || isTemplateKind(v);
}

/** Where the member hit the problem (the triage form's surface list). */
export const SURFACES: Record<string, string> = {
  web: "the web app",
  tv_board: "the TV Board",
  iphone: "the iPhone app",
  android: "the Android app",
};

/** Questions the liaison may ask in missing_details. */
export const MISSING_FIELDS: Record<string, string> = {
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
};

/** Status updates the liaison may post, with when to use each (shown to the agent). */
export const STATUS_VALUES: Record<string, string> = {
  triaged: "the team has reviewed it and it is on their list",
  planned: "the task is marked Planned (no date is given)",
  in_progress: "the team is working on it now",
  fix_coming: "the fix is done but not yet in a release people have; the bot names the app from the triage form",
  fixed: "the fix is live; only once Backbox has confirmed the release is live",
};

/** The fixed safety messages the `safety` kind can draft. */
export const SAFETY_MESSAGES: Record<string, string> = {
  self_harm: SAFETY_MESSAGE,
  threat: THREAT_MESSAGE,
};

export type ReportKind = "bug" | "feature";

export interface TemplateContext {
  reportKind: ReportKind;
  /** The duplicate thread's Discord link, resolved by the plugin from the `duplicateOf` slot. */
  duplicateUrl?: string | null;
  /**
   * The team's "Public reason:" from the triage task, already checked by outbound
   * safety. A status update quotes it word for word, except a fixed status naming
   * its release (the reason predates the release).
   */
  publicReason?: string | null;
  /** The triage form's surface (a SURFACES key), for fix_coming. Anything else means not on record. */
  surface?: string | null;
}

export type RenderResult = { ok: true; text: string } | { ok: false; reason: string };

const MAX_FIELDS = 3;

const WELCOME_TEXT: Record<ReportKind, string> = {
  bug: "Thanks for the report. I'm getting it ready for the team and may ask a couple of quick questions first.",
  feature: "Thanks for the idea. I'm getting it ready for the team and may ask a couple of quick questions first.",
};

const LOGGED_TEXT: Record<ReportKind, string> = {
  bug: "Logged. The team will look at it, and I'll post here when there's an update.",
  feature: "Logged. The team reviews feature requests and decides which ones to take on. I'll post the decision here.",
};

/** Each status update as its news and its closing line; the team's public reason goes between them. */
const STATUS_TEXT: Record<string, { news: string; close: string }> = {
  triaged: {
    news: "Update: the team has reviewed this and it's on their list.",
    close: "There's no date yet; I'll post here when that changes.",
  },
  planned: { news: "Update: this is now marked *Planned*.", close: "That isn't a date, but I'll post here when there's more to share." },
  in_progress: { news: "Update: the team is working on this now.", close: "I'll post here once it's live." },
  fix_coming: { news: "", close: "I'll post here once it's out." },
  fixed: {
    news: "This is fixed and live now.",
    close: "If you still see it after refreshing the page or restarting the app, reply here.",
  },
};

/** Where a finished fix will reach people, by the triage form's surface (FOG-179, Brendan's wording). */
const FIX_COMING_RELEASE: Record<string, string> = {
  android: "an upcoming release of the Android app",
  iphone: "an upcoming release of the iPhone app",
  web: "an upcoming update of the web app",
  tv_board: "an upcoming update of the TV Board",
};

function statusNews(status: string, ctx: TemplateContext): string {
  if (status !== "fix_coming") return STATUS_TEXT[status]!.news;
  const release = ctx.surface && Object.hasOwn(FIX_COMING_RELEASE, ctx.surface) ? FIX_COMING_RELEASE[ctx.surface] : "an upcoming release";
  return `Update: the fix is done and will be in ${release}.`;
}

/** The team's words, ending as a sentence so the closing line reads on from them. */
function fromTheTeam(reason: string): string {
  return `From the team: ${reason}${/[.!?)"'\u201D]$/.test(reason) ? "" : "."}`;
}

/**
 * A release version: two or three numbers joined by dots, with an optional
 * build suffix (1.4.2, 1.0.23+20, 1.4.2-rc.1). Four numbers are refused: they
 * read as an IP address, which outbound safety would block.
 */
const RELEASE_VERSION = /^\d{1,4}(?:\.\d{1,4}){1,2}(?:[+-][0-9A-Za-z]{1,16}(?:\.[0-9A-Za-z]{1,16}){0,3})?$/;
export const RELEASE_VERSION_HINT = "a version number such as 1.4.2 (digits and dots, with an optional build suffix such as 1.4.2+45)";

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === "string" && RELEASE_VERSION.test(value);
}

/** Slot names each kind accepts; anything else is refused. */
const SLOTS: Record<SlottedKind, readonly string[]> = {
  welcome: [],
  logged: [],
  missing_details: ["fields"],
  status: ["status", "version"],
  duplicate: ["duplicateOf"],
  safety: ["message"],
};

function listKeys(table: Record<string, string>): string {
  return Object.keys(table).join(", ");
}

class SlotError extends Error {}

/** A key from `table`, or a SlotError naming the allowed keys. */
function pickKey(table: Record<string, string>, value: unknown, slot: string): string {
  if (typeof value !== "string" || !Object.hasOwn(table, value)) {
    const shown = typeof value === "string" ? "free text" : `a ${Array.isArray(value) ? "list" : value === null ? "null" : typeof value}`;
    throw new SlotError(`The "${slot}" slot got ${shown}; it must be one of: ${listKeys(table)}.`);
  }
  return value;
}

/** Optional slot: absent, undefined or null all mean "not given". */
function isGiven(slots: Record<string, unknown>, name: string): boolean {
  return Object.hasOwn(slots, name) && slots[name] !== undefined && slots[name] !== null;
}

function requireSlot(slots: Record<string, unknown>, name: string, allowed: string): unknown {
  if (!isGiven(slots, name)) throw new SlotError(`The "${name}" slot is required; it must be ${allowed}.`);
  return slots[name];
}

function pickFields(value: unknown): string[] {
  const allowed = `a list of 1 to ${MAX_FIELDS} different values from: ${listKeys(MISSING_FIELDS)}`;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FIELDS) {
    throw new SlotError(`The "fields" slot must be ${allowed}.`);
  }
  const seen = new Set<string>();
  for (const item of value) {
    const key = pickKey(MISSING_FIELDS, item, "fields");
    if (seen.has(key)) throw new SlotError(`The "fields" slot lists "${key}" twice; it must be ${allowed}.`);
    seen.add(key);
  }
  return [...seen];
}

/** The resolved duplicate link: a single https URL with nothing else in it. */
function duplicateLink(ctx: TemplateContext): string {
  const url = ctx.duplicateUrl?.trim();
  if (!url || !/^https:\/\/\S+$/.test(url)) {
    throw new SlotError(
      'The "duplicateOf" slot could not be turned into a thread link. Use the thread or issue this duplicates, or pick another template.',
    );
  }
  return url;
}

function render(kind: SlottedKind, slots: Record<string, unknown>, ctx: TemplateContext): string {
  switch (kind) {
    case "welcome":
      return WELCOME_TEXT[ctx.reportKind];
    case "logged":
      return LOGGED_TEXT[ctx.reportKind];
    case "missing_details": {
      const fields = pickFields(requireSlot(slots, "fields", `a list of 1 to ${MAX_FIELDS} values from: ${listKeys(MISSING_FIELDS)}`));
      return ["Thanks, that helps. A few more details for the team:", ...fields.map((f) => `- ${MISSING_FIELDS[f]}`)].join("\n");
    }
    case "status": {
      const status = pickKey(STATUS_VALUES, requireSlot(slots, "status", `one of: ${listKeys(STATUS_VALUES)}`), "status");
      if (!isGiven(slots, "version")) {
        const reason = ctx.publicReason?.trim();
        return [statusNews(status, ctx), ...(reason ? [fromTheTeam(reason)] : []), STATUS_TEXT[status]!.close].join(" ");
      }
      if (status !== "fixed") throw new SlotError(`The "version" slot only goes with status fixed.`);
      const version = typeof slots.version === "string" ? slots.version.trim() : slots.version;
      if (!isReleaseVersion(version)) throw new SlotError(`The "version" slot must be ${RELEASE_VERSION_HINT}.`);
      // The fixed status naming its release (FOG-170, Brendan's wording).
      return `This is fixed in version ${version}, live now. If you still see it after refreshing the page or restarting the app, reply here.`;
    }
    case "duplicate": {
      const ref = requireSlot(slots, "duplicateOf", "the thread or issue this duplicates");
      if (typeof ref !== "string" || ref.trim() === "") {
        throw new SlotError('The "duplicateOf" slot must be the thread or issue this duplicates, as text.');
      }
      return `Thanks! This one's already being tracked here: ${duplicateLink(ctx)}. Anything you add there helps.`;
    }
    case "safety": {
      const message = pickKey(SAFETY_MESSAGES, requireSlot(slots, "message", `one of: ${listKeys(SAFETY_MESSAGES)}`), "message");
      return SAFETY_MESSAGES[message];
    }
  }
}

/**
 * Render a template or fixed message. `slots` comes straight from the agent and is untrusted:
 * - unknown slot names → refuse; every value must be from the fixed lists above (exact key match);
 * - free text anywhere → refuse (a string that is not a listed key is free text);
 * - welcome, logged: no slots; missing_details: required `fields` (1-3 distinct keys of MISSING_FIELDS);
 *   status: required `status` (key of STATUS_VALUES), optional `version` with fixed only (isReleaseVersion);
 *   duplicate: required `duplicateOf` (a string the plugin already resolved: refuse if ctx.duplicateUrl
 *   is empty); safety: required `message` (key of SAFETY_MESSAGES).
 * Reasons list the allowed values so the agent can retry.
 */
export function renderTemplate(kind: SlottedKind, slots: unknown, ctx: TemplateContext): RenderResult {
  if (!isSlottedKind(kind)) {
    return { ok: false, reason: `There is no template called "${String(kind)}". Templates: ${[...TEMPLATE_KINDS, "safety"].join(", ")}.` };
  }
  const allowedSlots = SLOTS[kind];
  const allowedText = allowedSlots.length ? allowedSlots.join(", ") : "none";
  let record: Record<string, unknown>;
  if (slots === undefined || slots === null) {
    record = {};
  } else if (typeof slots === "object" && !Array.isArray(slots)) {
    record = slots as Record<string, unknown>;
  } else {
    return { ok: false, reason: `Slots for the ${kind} template must be an object with: ${allowedText}.` };
  }
  const unknown = Object.keys(record).filter((name) => !allowedSlots.includes(name));
  if (unknown.length > 0) {
    const names = unknown.map((n) => `"${n}"`).join(", ");
    return { ok: false, reason: `The ${kind} template has no slot ${names}. Allowed slots: ${allowedText}.` };
  }
  try {
    return { ok: true, text: render(kind, record, ctx) };
  } catch (err) {
    if (err instanceof SlotError) return { ok: false, reason: `${err.message} (template: ${kind})` };
    throw err;
  }
}

/** One line per slotted kind describing its slots, for the tool description. */
export function describeTemplates(): string {
  return [
    "welcome: first reply in a new thread, before details are collected. No slots.",
    "logged: only once the triage task exists. No slots.",
    `missing_details: asks for details. Required fields: a list of 1 to ${MAX_FIELDS} different values from ${listKeys(MISSING_FIELDS).replaceAll(", ", " | ")}.`,
    `status: posts a status update. Required status, one of: ${Object.entries(STATUS_VALUES)
      .map(([key, meaning]) => `${key} (${meaning})`)
      .join("; ")}. The bot adds the team's latest "Public reason:" from the triage task word for word (not to a fixed status naming its release); never retype it. "Won't do" is not a status: use wont_do. fixed takes an optional version, the release the fix shipped in: ${RELEASE_VERSION_HINT}. Posting fixed also sets the thread's Fixed tag.`,
    "duplicate: points to the existing thread. Required duplicateOf: the open intake task this duplicates (e.g. one under Possible duplicates on the task, if it really is the same issue); the plugin turns it into the link, sets the Duplicate tag unless you pass another tag, and links the two tasks.",
    `safety: the fixed safety message; never write your own. Required message: self_harm | threat (threats of violence or child safety).`,
  ].join("\n");
}
