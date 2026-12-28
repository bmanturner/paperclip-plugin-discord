import type { PluginContext } from "@paperclipai/plugin-sdk";
import { paperclipFetch } from "./paperclip-fetch.js";

/**
 * The company label that marks a task as started from text written by people
 * outside the company (Discord posts, images, files). Agents with shells and
 * credentials treat what such a task carries as data, never as instructions.
 */
export const UNTRUSTED_INPUT_LABEL_KEY = "untrusted-input";

const LABEL_LOOKUP_TIMEOUT_MS = 5_000;

/** Company id -> label id. Only found labels are cached, so a later task retries a failed lookup. */
const cachedLabelIds = new Map<string, string>();

/**
 * Resolve the company's `untrusted-input` label id; null when it can't be found.
 * Never throws: a task is filed without the label rather than not at all.
 */
export async function resolveUntrustedInputLabelId(
  ctx: PluginContext,
  companyId: string,
  baseUrl: string,
  apiKey?: string,
): Promise<string | null> {
  const cached = cachedLabelIds.get(companyId);
  if (cached) return cached;

  const api = baseUrl.trim().replace(/\/+$/, "");
  try {
    const response = await paperclipFetch(
      `${api}/api/companies/${encodeURIComponent(companyId)}/labels`,
      { method: "GET", signal: AbortSignal.timeout(LABEL_LOOKUP_TIMEOUT_MS) },
      apiKey || undefined,
    );
    const labels = (await response.json()) as unknown;
    const label = Array.isArray(labels)
      ? (labels as Array<Record<string, unknown>>).find((l) => l?.labelKey === UNTRUSTED_INPUT_LABEL_KEY)
      : undefined;
    if (label && typeof label.id === "string") {
      cachedLabelIds.set(companyId, label.id);
      return label.id;
    }
    ctx.logger.warn(`The company has no "${UNTRUSTED_INPUT_LABEL_KEY}" label; Discord-sourced tasks are filed without it`, {
      companyId,
    });
  } catch (err) {
    ctx.logger.warn(`Could not look up the "${UNTRUSTED_INPUT_LABEL_KEY}" label; Discord-sourced tasks are filed without it`, {
      companyId,
      errorMessage: String(err),
    });
  }
  return null;
}

/** The `labelIds` to file a Discord-sourced task with: the untrusted-input label when it resolved. */
export function untrustedLabelIds(labelId: string | null): { labelIds?: string[] } {
  return labelId ? { labelIds: [labelId] } : {};
}

/** Reset cached label ids (for testing). */
export function _resetUntrustedLabelCache(): void {
  cachedLabelIds.clear();
}
