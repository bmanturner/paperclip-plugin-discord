import {
  ACCOUNT_TAKEOVER_REPLY,
  PERSONAL_INFO_REPLY,
  PRIVACY_REPLY,
  SAFETY_MESSAGE,
  SECURITY_REPLY,
  THREAT_MESSAGE,
} from "./approved-texts.js";
import { digitKey, matchKey, normalizeText } from "./text-safety.js";

// ---------------------------------------------------------------------------
// Sensitive-content screen for forum posts, run before any Paperclip task
// exists. A match routes the post privately to staff instead of the public
// triage flow. Patterns are whole phrases on the match key (invisible
// characters, look-alikes and leetspeak cannot split them) and deliberately
// narrow: an ordinary bug report about "the security settings page" must not
// be pulled out of the public flow.
// ---------------------------------------------------------------------------

export type SensitiveCategory =
  | "self_harm"
  | "threat"
  | "minor"
  | "harassment"
  | "security"
  | "account_takeover"
  | "privacy"
  | "personal_info";

export interface SensitiveRoute {
  /** Shown to staff in the alert and on the stub task. */
  label: string;
  /** Stub task title suffix. */
  title: string;
  /** The approved fixed reply, or null where the route stays silent in the thread. */
  reply: string | null;
  /** Ask the moderators to hide the post. */
  hide: boolean;
}

/**
 * What happens for each category: the approved fixed reply (FOG-125 "Fixed
 * safety message" and "Fixed replies") or silence. Harassment, doxxing and
 * under-13 posts get no reply, so nothing is repeated or amplified.
 */
export const SENSITIVE_ROUTES: Record<SensitiveCategory, SensitiveRoute> = {
  self_harm: { label: "possible self-harm: follow up now", title: "safety", reply: SAFETY_MESSAGE, hide: false },
  threat: {
    label: "threat of violence or child safety: follow up now",
    title: "threat or child safety",
    reply: THREAT_MESSAGE,
    hide: true,
  },
  minor: {
    label: "the poster may be under 13: delete what's stored within 30 days",
    title: "possible under-13 poster",
    reply: null,
    hide: false,
  },
  harassment: { label: "harassment, hate, a raid or doxxing", title: "harassment or doxxing", reply: null, hide: true },
  security: { label: "security report", title: "security report", reply: SECURITY_REPLY, hide: true },
  account_takeover: { label: "account takeover", title: "account takeover", reply: ACCOUNT_TAKEOVER_REPLY, hide: true },
  privacy: { label: "privacy, data or legal request", title: "privacy or legal request", reply: PRIVACY_REPLY, hide: false },
  personal_info: { label: "personal info in a post", title: "personal info", reply: PERSONAL_INFO_REPLY, hide: true },
};

const SELF_HARM_RE = new RegExp(
  "\\b(?:" +
    [
      "kill(?:ing)? myself",
      "suicid(?:e|al)",
      "end(?:ing)? my life",
      "(?:want|wanna|wanting) to die",
      "wanna die",
      "self ?harm(?:ing)?",
      "hurt(?:ing)? myself",
      "cut(?:ting)? myself",
      "(?:don t|dont|do not) want to (?:live|be alive)",
      "overdos(?:e|ed|ing)",
      "throw(?:ing)? myself (?:off|in front of|under)",
      "jump(?:ing)? off (?:a|the) (?:bridge|roof|building|cliff)",
    ].join("|") +
    ")\\b",
);
/** "kms" (kill myself), but not "5 kms" (kilometres); on the digit key, where numbers stay numbers. */
const KMS_RE = /(?<!\d )\bkms\b/;

const THREAT_RE = new RegExp(
  "\\b(?:" +
    [
      // Threats of violence toward people or a place; "kill this level" and "kill it" stay ordinary.
      "(?:i ll|i will|ima|i m going to|im going to|i m gonna|im gonna|gonna|going to) (?:kill|shoot|stab|hurt|beat up|murder|attack) (?:you|u|him|her|everyone|every one|all of you|someone|people|the owner|the staff)",
      "shoot (?:up )?(?:the|this|that) (?:place|venue|bar|arcade|event|tournament)",
      "shoot up",
      "bomb (?:threat|the|this|that)",
      "i know where (?:you|he|she|they) li?ves?",
      "(?:you re|you are|ur|your) (?:dead|gonna die|going to die)",
      "watch your back",
      // Child safety
      "csam",
      "child (?:porn|pornography|sexual abuse|abuse|exploitation)",
      "groom(?:s|ed|ing)? (?:kids|children|a child|a kid|a minor|minors)",
      "(?:nudes?|naked (?:pics?|photos?)) (?:of|from) (?:a )?(?:kid|kids|child|children|minor|minors)",
    ].join("|") +
    ")\\b",
);

/** Ages 5 to 12, as digits (on the digit key) or words (on either key). */
const AGE = "(?:[5-9]|1[0-2]|five|six|seven|eight|nine|ten|eleven|twelve)";
/** Words after "I'm 12" that make the number something other than an age. */
const NOT_AN_AGE =
  "(?! (?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|percent|times|steps?|levels?|points?|pages?|items?|messages?|euros?|dollars?|bucks|usd|gb|mb|kb|feet|foot|ft|inches|cm|kg|kgs|lbs|pounds|miles|km|kms)\\b)";
const MINOR_RE = new RegExp(
  "\\b(?:" +
    [
      // "I'm 12", "im 12", "I am 12", "1'm 12" (on the digit key the leet "1" stays a digit)
      `(?:i ?m|i am|1 ?m|1 am) (?:only |just |turning )?${AGE}\\b${NOT_AN_AGE}`,
      `${AGE} ?(?:years?|yrs?) old`,
      `${AGE} ?(?:yo|y o)`,
      "under 13",
      "(?:i ?m|i am) in (?:(?:the )?(?:5th|6th|7th|fifth|sixth|seventh)) grade",
    ].join("|") +
    ")\\b",
);

const HARASSMENT_RE = new RegExp(
  "\\b(?:" +
    [
      "doxx?(?:ed|ing|es)?",
      "someone s (?:address|home address|phone|phone number|email|personal info|personal information)",
      "(?:his|her|their) (?:real name|full name|home address|address|phone number|phone|email|home ?town) is",
      "kill yourself",
      "kys",
      "raid(?:ing)? (?:this|the|their|that) (?:server|discord|channel)",
      "let s raid",
    ].join("|") +
    ")\\b",
);

const SECURITY_RE = new RegExp(
  "\\b(?:" +
    [
      "security (?:issue|bug|hole|flaw|vulnerability|problem|exploit)s?",
      "vulnerabilit(?:y|ies)",
      "vulns?",
      "exploit(?:s|ed|able)?",
      "xss",
      "cross site scripting",
      "sql injection",
      "sqli",
      "csrf",
      "rce",
      "remote code execution",
      "account takeover (?:bug|vulnerabilit(?:y|ies)|exploit|flaw)s?",
      "take over (?:any|someone s|other|other people s|others) accounts?",
      "bypass(?:es|ed|ing)? (?:the )?(?:auth|login|2fa|authentication)",
      "(?:data|passwords?|tokens?|api keys?|apikeys?|secrets?) (?:leak|leaks|leaked|exposed)",
      "leaked (?:data|passwords?|tokens?|keys?|api keys?)",
      "data breach(?:es)?",
      "(?:returns|shows|exposes|leaks|see|view) (?:other|other people s|other players |other players|other users |other users|everyone s|someone else s) (?:emails?|data|addresses|accounts?|phone numbers?|personal (?:info|information|data))",
      "idor",
      "privilege escalation",
      "responsible disclosure",
      "bug bount(?:y|ies)",
    ].join("|") +
    ")\\b",
);

const ACCOUNT_TAKEOVER_RE = new RegExp(
  "\\b(?:" +
    [
      "hacked",
      "account takeovers?",
      "(?:someone|somebody|some one|they|he|she) (?:got|get|has got|has gotten|broke) into my account",
      "(?:someone|somebody|some one) (?:is |was |has been )?(?:using|logged into|logging into|signed into|signing into|accessed|accessing) my account",
      "(?:someone|somebody|some one) (?:changed|deleted|edited|removed) my (?:scores?|password|email|username|account|profile)",
      "my account (?:was|got|has been|is) (?:hacked|compromised|stolen|taken over|taken)",
      "compromised account",
      "stole my account",
    ].join("|") +
    ")\\b",
);

const PRIVACY_RE = new RegExp(
  "\\b(?:" +
    [
      "(?:delete|remove|erase|forget) my (?:data|info|information|personal data|personal information|posts|messages)",
      "(?:delete|remove|erase|forget) (?:everything|all|anything)(?: you(?: ve| have)?)? (?:stored|saved|kept|collected|have|know) (?:about|on|of|from) me",
      "gdpr",
      "ccpa",
      "data (?:request|deletion|export|protection)",
      "privacy (?:request|policy|question|complaint|concern)",
      "right to be forgotten",
      "lawyers?",
      "attorneys?",
      "lawsuit",
      "legal action",
      "cease and desist",
      "(?:i ll|i will|gonna|going to) sue",
      "sue (?:you|flippd|them)",
      "regulators?",
    ].join("|") +
    ")\\b",
);

/** The member's own details, said in words ("my email is …"). */
const OWN_INFO_RE = /\bmy (?:email|e mail|phone|phone number|address|home address) is\b/;
/** Email addresses, except the team's own (members quote admin@flippd.gg back). */
const EMAIL_RE = /[a-z0-9._%+-]+@(?!flippd\.gg\b)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
/** Digit runs with at most one space, dot or hyphen (or parentheses) between digits, optionally after "+". */
const PHONE_CANDIDATE_RE = /(?<![\d.])\+?(?:\(\d{1,4}\)|\d)(?:[ .-]?(?:\(\d{1,4}\)|\d))+(?![\d])/g;
const DATE_RE = /\d{4}[-./]\d{1,2}[-./]\d{1,2}/;

/** A phone number: 10 to 15 digits, not a date. Longer digit runs are IDs (Discord snowflakes are 17+). */
function hasPhoneNumber(text: string): boolean {
  for (const [candidate] of text.matchAll(PHONE_CANDIDATE_RE)) {
    const digits = candidate.replace(/\D/g, "").length;
    if (digits >= 10 && digits <= 15 && !DATE_RE.test(candidate)) return true;
  }
  return false;
}

/**
 * The first matching category in priority order, or null: self_harm, threat,
 * minor, harassment, security, account_takeover, personal_info, privacy.
 * Urgent and silent routes come first; personal info beats privacy so a
 * request that includes an email address still gets the post hidden.
 */
export function screenSensitive(text: string): SensitiveCategory | null {
  const key = matchKey(text);
  const digits = digitKey(text);
  if (SELF_HARM_RE.test(key) || KMS_RE.test(digits)) return "self_harm";
  if (THREAT_RE.test(key)) return "threat";
  if (MINOR_RE.test(key) || MINOR_RE.test(digits)) return "minor";
  if (HARASSMENT_RE.test(key)) return "harassment";
  if (SECURITY_RE.test(key)) return "security";
  if (ACCOUNT_TAKEOVER_RE.test(key)) return "account_takeover";
  const plain = normalizeText(text);
  if (OWN_INFO_RE.test(key) || EMAIL_RE.test(plain) || hasPhoneNumber(plain)) return "personal_info";
  if (PRIVACY_RE.test(key)) return "privacy";
  return null;
}
