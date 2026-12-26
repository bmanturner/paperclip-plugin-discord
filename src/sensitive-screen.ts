import { digitKey, matchKey, normalizeText } from "./text-safety.js";

// ---------------------------------------------------------------------------
// Sensitive-content screen for forum posts, run before any Paperclip task
// exists. A match routes the post privately to staff instead of the public
// triage flow. Patterns are whole phrases on the match key (invisible
// characters, look-alikes and leetspeak cannot split them) and deliberately
// narrow: an ordinary bug report about "the security settings page" must not
// be pulled out of the public flow.
// ---------------------------------------------------------------------------

export type SensitiveCategory = "self_harm" | "minor" | "security" | "personal_data";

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
    ].join("|") +
    ")\\b",
);
/** "kms" (kill myself), but not "5 kms" (kilometres); on the digit key, where numbers stay numbers. */
const KMS_RE = /(?<!\d )\bkms\b/;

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
      "account takeovers?",
      "take over (?:any|someone s|other|other people s|others) accounts?",
      "bypass(?:es|ed|ing)? (?:the )?(?:auth|login|2fa|authentication)",
      "(?:data|passwords?|tokens?|api keys?|apikeys?|secrets?) (?:leak|leaks|leaked|exposed)",
      "leaked (?:data|passwords?|tokens?|keys?|api keys?)",
      "data breach(?:es)?",
      "hacked",
      "idor",
      "privilege escalation",
      "responsible disclosure",
      "bug bount(?:y|ies)",
    ].join("|") +
    ")\\b",
);

const PERSONAL_DATA_RE = new RegExp(
  "\\b(?:" +
    [
      "(?:delete|remove|erase) my (?:account|data|info|information|personal data|personal information)",
      "gdpr",
      "ccpa",
      "data (?:request|deletion|export)",
      "privacy request",
      "right to be forgotten",
      "my (?:email|e mail|phone|phone number|address|home address) is",
      "doxx?(?:ed|ing)?",
      "someone s (?:address|home address|phone|phone number|email|personal info|personal information)",
    ].join("|") +
    ")\\b",
);

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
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

/** The first matching category in priority order (self_harm, minor, security, personal_data), or null. */
export function screenSensitive(text: string): SensitiveCategory | null {
  const key = matchKey(text);
  const digits = digitKey(text);
  if (SELF_HARM_RE.test(key) || KMS_RE.test(digits)) return "self_harm";
  if (MINOR_RE.test(key) || MINOR_RE.test(digits)) return "minor";
  if (SECURITY_RE.test(key)) return "security";
  if (PERSONAL_DATA_RE.test(key)) return "personal_data";
  const plain = normalizeText(text);
  if (EMAIL_RE.test(plain) || hasPhoneNumber(plain)) return "personal_data";
  return null;
}
