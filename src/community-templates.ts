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
 * Voice: calm, short, plain, no promises, always offers a person. The plugin
 * adds any AI disclosure line separately, so none appears here.
 */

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

/** Kinds that have a server-side template. */
export const TEMPLATE_KINDS = ["welcome", "logged", "missing_details", "status", "duplicate"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

/**
 * Kinds a person always approves, whatever the mode: they are free text on
 * sensitive ground (saying no, apologising, safety), so no template can cover them.
 */
export const ALWAYS_DRAFT_KINDS: ReadonlySet<ReplyKind> = new Set<ReplyKind>([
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

/** Where the member hit the problem. */
export const SURFACES: Record<string, string> = {
  web: "the web app",
  tv_board: "the TV Board",
  iphone: "the iPhone app",
  android: "the Android app",
};

/** Details the liaison may ask for, phrased for a member. */
export const MISSING_FIELDS: Record<string, string> = {
  app_version: 'your app version (header menu → About → "Version x.y.z")',
  browser: "your browser and its version",
  os: "your operating system and its version",
  device: "your device model",
  page_url: "the page address (URL)",
  steps: "the steps that lead to it",
  expected: "what you expected to happen",
  actual: "what happened instead",
  screenshot: "a screenshot or screen recording",
  time: "roughly when it happened (with your time zone)",
};

/** Status updates the liaison may post, with when to use each (shown to the agent). */
export const STATUS_VALUES: Record<string, string> = {
  triaged: "the team has reviewed it and it is in the queue",
  planned: "it is on the team's plans (no date is given)",
  in_progress: "the team is working on it now (no date is given)",
  needs_info: "the team needs more information from the member",
  fixed_live: "the fix or change is live for users (only when it really is live)",
  not_reproducible: "the team could not reproduce it so far",
};

export type ReportKind = "bug" | "feature";

export interface TemplateContext {
  reportKind: ReportKind;
  /** The duplicate thread's Discord link, resolved by the plugin from the `duplicateOf` slot. */
  duplicateUrl?: string | null;
}

export type RenderResult = { ok: true; text: string } | { ok: false; reason: string };

const MAX_FIELDS = 5;

const OFFER_PERSON = "If you'd like a person to look at this, just say so.";

const STATUS_TEXT: Record<ReportKind, Record<string, string>> = {
  bug: {
    triaged: "Update: the team has reviewed this bug report and it is in the queue.",
    planned: "Update: this bug is on the team's list to work on. There is no date yet, and plans can change.",
    in_progress: "Update: the team is working on this bug now. There is no date yet, and plans can change.",
    needs_info: "Update: the team needs a bit more information to look into this. Anything you can add here helps.",
    fixed_live: "Update: a fix for this is now live for users. If it still happens for you, please say so here.",
    not_reproducible:
      "Update: the team has not been able to reproduce this so far. If it keeps happening, steps or a screenshot would help.",
  },
  feature: {
    triaged: "Update: the team has reviewed this feature request and it is on the list to consider.",
    planned: "Update: this feature request is on the team's plans. There is no date yet, and plans can change.",
    in_progress: "Update: the team is working on this feature request now. There is no date yet, and plans can change.",
    needs_info: "Update: the team needs a bit more information to understand this request. Anything you can add here helps.",
    fixed_live: "Update: this change is now live for users. If something still does not work the way you expected, please say so here.",
    not_reproducible:
      "Update: the team has not been able to see the behaviour described here so far. Steps or a screenshot would help.",
  },
};

/** Slot names each template accepts; anything else is refused. */
const TEMPLATE_SLOTS: Record<TemplateKind, readonly string[]> = {
  welcome: ["surface"],
  logged: ["surface"],
  missing_details: ["fields"],
  status: ["status"],
  duplicate: ["duplicateOf"],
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

function optionalSurface(slots: Record<string, unknown>): string | null {
  return isGiven(slots, "surface") ? SURFACES[pickKey(SURFACES, slots.surface, "surface")] : null;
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

function render(kind: TemplateKind, slots: Record<string, unknown>, ctx: TemplateContext): string {
  switch (kind) {
    case "welcome": {
      const surface = optionalSurface(slots);
      const about = surface ? ` about ${surface}` : "";
      return `Thanks for posting${about}, and welcome. The team reads the threads here. ${OFFER_PERSON}`;
    }
    case "logged": {
      const surface = optionalSurface(slots);
      const about = surface ? ` about ${surface}` : "";
      const forTeam = ctx.reportKind === "bug" ? "for the team" : "for the team to consider";
      const noun = ctx.reportKind === "bug" ? "bug report" : "feature request";
      return `Thanks — this ${noun}${about} is logged ${forTeam}. If you have more details or you'd like a person to look at this, just say so.`;
    }
    case "missing_details": {
      const fields = pickFields(requireSlot(slots, "fields", `a list of 1 to ${MAX_FIELDS} values from: ${listKeys(MISSING_FIELDS)}`));
      const lead =
        ctx.reportKind === "bug"
          ? "Thanks. To look into this, it would help to know:"
          : "Thanks. To understand this request better, it would help to know:";
      const list = fields.map((f) => `- ${MISSING_FIELDS[f]}`).join("\n");
      return `${lead}\n${list}\n\nIf you'd rather talk it through with a person, just say so.`;
    }
    case "status": {
      const status = pickKey(STATUS_VALUES, requireSlot(slots, "status", `one of: ${listKeys(STATUS_VALUES)}`), "status");
      return `${STATUS_TEXT[ctx.reportKind][status]} ${OFFER_PERSON}`;
    }
    case "duplicate": {
      const ref = requireSlot(slots, "duplicateOf", "the thread or issue this duplicates");
      if (typeof ref !== "string" || ref.trim() === "") {
        throw new SlotError('The "duplicateOf" slot must be the thread or issue this duplicates, as text.');
      }
      const url = duplicateLink(ctx);
      const what = ctx.reportKind === "bug" ? "issue" : "request";
      return (
        `Thanks. This looks like the same ${what} as an existing thread, so the team is following it there:\n` +
        `${url}\n\n` +
        "Adding your details in that thread helps. If you think this is different, just say so and a person will take a look."
      );
    }
  }
}

/**
 * Render a template. `slots` comes straight from the agent and is untrusted:
 * - unknown slot names → refuse; every value must be from the fixed lists above (exact key match, case-sensitive keys as listed);
 * - free text anywhere → refuse (a string that is not a listed key is free text);
 * - welcome: optional `surface`; logged: optional `surface`; missing_details: required `fields` (1-5 distinct keys of MISSING_FIELDS);
 *   status: required `status` (key of STATUS_VALUES); duplicate: required `duplicateOf` (a string the plugin already resolved: refuse if ctx.duplicateUrl is empty).
 * Reasons list the allowed values so the agent can retry.
 */
export function renderTemplate(kind: TemplateKind, slots: unknown, ctx: TemplateContext): RenderResult {
  if (!isTemplateKind(kind)) {
    return { ok: false, reason: `There is no template called "${String(kind)}". Templates: ${TEMPLATE_KINDS.join(", ")}.` };
  }
  const allowedSlots = TEMPLATE_SLOTS[kind];
  const allowedText = allowedSlots.join(", ");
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

/** One line per template kind describing its slots, for the tool description. */
export function describeTemplates(): string {
  const surfaces = listKeys(SURFACES).replaceAll(", ", " | ");
  return [
    `welcome: greets a new poster. Optional surface: ${surfaces}.`,
    `logged: says the report is logged for the team. Optional surface: ${surfaces}.`,
    `missing_details: asks for details. Required fields: a list of 1 to ${MAX_FIELDS} different values from ${listKeys(MISSING_FIELDS).replaceAll(", ", " | ")}.`,
    `status: posts a status update. Required status, one of: ${Object.entries(STATUS_VALUES)
      .map(([key, meaning]) => `${key} (${meaning})`)
      .join("; ")}.`,
    "duplicate: points to the existing thread. Required duplicateOf: the thread or issue this duplicates; the plugin turns it into the link.",
  ].join("\n");
}
