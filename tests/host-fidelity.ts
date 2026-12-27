/**
 * How the Paperclip host hands saved plugin state back, for the fake hosts in
 * these tests. The host stores state in a Postgres jsonb column and its reader
 * JSON-parses any string it reads, so a saved "500000000000000001" comes back as
 * the rounded number 500000000000000000. A fake that returns what was saved
 * hides that, and the plugin then works in tests but not in production.
 */
export function readStateLikeHost(saved: unknown): unknown {
  if (saved === undefined) return null;
  const copy = structuredClone(saved);
  if (typeof copy !== "string") return copy;
  try {
    return JSON.parse(copy);
  } catch {
    return copy;
  }
}
