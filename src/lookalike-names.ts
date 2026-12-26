import { matchKey } from "./text-safety.js";

// ---------------------------------------------------------------------------
// Look-alike names: a member called "Brendаn" (Cyrillic а), "Br3ndan" or
// "Apron Card Official" can pass for staff or the bot in a public thread.
// Names are compared on the match key with spaces removed, so invisible
// characters, look-alike letters, leetspeak and punctuation do not hide them.
// ---------------------------------------------------------------------------

/**
 * Words nobody but staff should wear, whatever the configured staff list.
 * Matched as whole words ("Flippd Staff", "M0derator"), never inside another
 * word, so "Steam_Gamer" and "Staffordshire" pass.
 */
const BUILT_IN_PROTECTED = ["admin", "administrator", "moderator", "mod team", "staff", "support", "official", "team"];

/** Below this length a protected key must match exactly: "contains" would flag ordinary names. */
const MIN_CONTAINS_LENGTH = 4;

/**
 * The protected name a Discord member's names imitate, or null.
 * `names` are the member's display name and username; `protectedNames` are
 * staff names, the bot's and the liaison agent's names. The built-in names
 * above are always protected too. Configured names are checked first, so the
 * most specific match is the one reported.
 */
export function imitatedName(
  names: readonly (string | null | undefined)[],
  protectedNames: readonly string[],
): string | null {
  const wordKeys = names.flatMap((name) => (name ? [matchKey(name)] : [])).filter((k) => k !== "");
  if (wordKeys.length === 0) return null;
  const keys = wordKeys.map((key) => key.replaceAll(" ", ""));
  for (const protectedName of protectedNames) {
    const protectedKey = matchKey(protectedName).replaceAll(" ", "");
    if (protectedKey === "") continue;
    const imitates =
      protectedKey.length < MIN_CONTAINS_LENGTH
        ? keys.includes(protectedKey)
        : keys.some((key) => key.includes(protectedKey));
    if (imitates) return protectedName;
  }
  for (const word of BUILT_IN_PROTECTED) {
    if (wordKeys.some((key) => ` ${key} `.includes(` ${word} `))) return word;
  }
  return null;
}
