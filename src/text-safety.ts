import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Character-level normalization shared by inbound and outbound safety.
//
// Community text is untrusted: invisible characters can split a word so a
// filter misses it ("Appro\u200Bved"), bidi overrides can make a file name read
// backwards ("\u202Egnp.exe"), and Cyrillic or Greek letters can pass for Latin
// ("Аpproved" with a Cyrillic А). Everything that inspects or re-posts text
// goes through these helpers first.
// ---------------------------------------------------------------------------

/**
 * Characters that render as nothing (or as a blank) but change how text is
 * read or matched. \p{Cf} covers zero-width characters, bidi controls, ALM,
 * the BOM, the soft hyphen, the Mongolian vowel separator and the tag block;
 * the rest are invisible letters and marks that are not in \p{Cf}.
 */
const INVISIBLE_RE =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu;
/** Control characters other than \n and \t (newline variants are mapped first). */
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
/** Line breaks that are not \n: CRLF, CR, NEL, vertical tab, form feed, line and paragraph separators. */
const LINE_BREAK_RE = /\r\n?|[\u000B\u000C\u0085\u2028\u2029]/g;
/** Whitespace other than space, \n and \t: every \p{Zs} space (no-break, en/em, thin, ideographic, ...). */
const ODD_SPACE_RE = /[^\S\n\t ]/g;

/** Remove invisible and formatting characters; turn unusual spaces and line breaks into plain ones. */
export function stripInvisible(text: string): string {
  return text
    .replace(LINE_BREAK_RE, "\n")
    .replace(INVISIBLE_RE, "")
    .replace(CONTROL_RE, "")
    .replace(ODD_SPACE_RE, " ");
}

/**
 * Letters from other scripts that look like a Latin letter in common fonts.
 * Written as escapes so the table itself cannot be misread.
 */
const LOOKALIKES: Record<string, string> = {
  // Cyrillic lower case
  "\u0430": "a", // а
  "\u0435": "e", // е
  "\u043E": "o", // о
  "\u0440": "p", // р
  "\u0441": "c", // с
  "\u0443": "y", // у
  "\u0445": "x", // х
  "\u0456": "i", // і
  "\u0458": "j", // ј
  "\u0455": "s", // ѕ
  "\u0501": "d", // ԁ
  "\u051B": "q", // ԛ
  "\u051D": "w", // ԝ
  "\u04BB": "h", // һ
  "\u04CF": "l", // ӏ (palochka)
  "\u04AF": "y", // ү
  // Cyrillic upper case
  "\u0410": "A", // А
  "\u0412": "B", // В
  "\u0415": "E", // Е
  "\u041A": "K", // К
  "\u041C": "M", // М
  "\u041D": "H", // Н
  "\u041E": "O", // О
  "\u0420": "P", // Р
  "\u0421": "C", // С
  "\u0422": "T", // Т
  "\u0423": "Y", // У
  "\u0425": "X", // Х
  "\u0406": "I", // І
  "\u0408": "J", // Ј
  "\u0405": "S", // Ѕ
  "\u051A": "Q", // Ԛ
  "\u051C": "W", // Ԝ
  "\u04BA": "H", // Һ
  "\u04AE": "Y", // Ү
  "\u04C0": "I", // Ӏ (palochka)
  // Greek lower case
  "\u03BF": "o", // ο
  "\u03B1": "a", // α
  "\u03BD": "v", // ν
  "\u03C1": "p", // ρ
  "\u03C4": "t", // τ
  "\u03B9": "i", // ι
  "\u03BA": "k", // κ
  "\u03C5": "u", // υ
  "\u03F3": "j", // ϳ
  // Greek upper case
  "\u0391": "A", // Α
  "\u0392": "B", // Β
  "\u0395": "E", // Ε
  "\u0396": "Z", // Ζ
  "\u0397": "H", // Η
  "\u0399": "I", // Ι
  "\u039A": "K", // Κ
  "\u039C": "M", // Μ
  "\u039D": "N", // Ν
  "\u039F": "O", // Ο
  "\u03A1": "P", // Ρ
  "\u03A4": "T", // Τ
  "\u03A5": "Y", // Υ
  "\u03A7": "X", // Χ
  "\u037F": "J", // Ϳ
  // Armenian
  "\u0585": "o", // օ
  "\u057D": "u", // ս
  "\u0570": "h", // հ
  // Latin letters that pass for plain ones
  "\u0131": "i", // ı (dotless i)
  "\u0251": "a", // ɑ
  "\u0261": "g", // ɡ
};
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "g");

/**
 * NFKC (full-width, styled and superscript letters become plain ones), then
 * map Cyrillic/Greek/other look-alikes to Latin. Emoji and punctuation are left alone.
 */
export function foldLookalikes(text: string): string {
  return text.normalize("NFKC").replace(LOOKALIKE_RE, (c) => LOOKALIKES[c]);
}

/** stripInvisible + foldLookalikes. */
export function normalizeText(text: string): string {
  return foldLookalikes(stripInvisible(text));
}

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };
const LEET_RE = /[013457@$]/g;

/** Normalized, lower-cased, accents dropped, optionally leet-folded, non [a-z0-9] runs collapsed to one space. */
function keyOf(text: string, foldLeet: boolean): string {
  let key = normalizeText(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (foldLeet) key = key.replace(LEET_RE, (c) => LEET[c]);
  return key.replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * For matching only (never shown): normalized, lower-cased, accents dropped,
 * leetspeak folded (0→o 1→i 3→e 4→a 5→s 7→t @→a $→s), every other run of
 * characters collapsed to one space.
 */
export function matchKey(text: string): string {
  return keyOf(text, true);
}

/**
 * Like matchKey but digits kept as digits, for patterns that are about
 * numbers (ages): leetspeak folding would turn "12" into "i2".
 */
export function digitKey(text: string): string {
  return keyOf(text, false);
}

/** sha256 hex of the exact string. */
export function textHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
