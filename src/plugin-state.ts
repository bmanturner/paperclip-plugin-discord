/**
 * Plugin state that reads back exactly what was saved.
 *
 * Paperclip keeps plugin state in a Postgres `jsonb` column, and its reader
 * runs `JSON.parse` on every string it reads back. A saved string whose text is
 * itself JSON therefore comes back changed: a Discord id "1586606228321075413"
 * becomes the rounded number 1586606228321075500, and "true" becomes a boolean.
 * Objects, arrays, numbers and booleans round-trip as saved.
 *
 * `withExactState` wraps the state client once, at setup, so a top-level string
 * is saved inside an envelope object and unwrapped on read. Values saved before
 * this layer read back unchanged unless their text parses as JSON, which the
 * host has already altered.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";

const STRING_ENVELOPE = "$string";

export function encodeStateValue(value: unknown): unknown {
  return typeof value === "string" ? { [STRING_ENVELOPE]: value } : value;
}

export function decodeStateValue(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const inner = (value as Record<string, unknown>)[STRING_ENVELOPE];
  return typeof inner === "string" && Object.keys(value).length === 1 ? inner : value;
}

export function withExactState(ctx: PluginContext): PluginContext {
  const state = ctx.state;
  return {
    ...ctx,
    state: {
      get: async (input) => decodeStateValue(await state.get(input)),
      set: (input, value) => state.set(input, encodeStateValue(value)),
      delete: (input) => state.delete(input),
    },
  };
}
