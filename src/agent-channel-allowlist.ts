import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch } from "./discord-api.js";

// ---------------------------------------------------------------------------
// `agentChannelAllowlist`: which Discord channels each Paperclip agent's tools
// may post to when the agent itself picks the channel (handoff_to_agent,
// discuss_with_agent, register_watch). Agent UUID -> channel IDs. An agent
// with no entry may not post anywhere (fail closed). A thread is allowed when
// its own ID or its parent channel's ID is listed.
// ---------------------------------------------------------------------------

/** Agent UUID (lower-cased) -> allowed Discord channel IDs. */
export type AgentChannelAllowlist = ReadonlyMap<string, ReadonlySet<string>>;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SNOWFLAKE_REGEX = /^\d{17,20}$/;
/** Discord channel types for announcement, public and private threads. */
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);

/** Config errors for `agentChannelAllowlist`; empty when the value is valid or unset. */
export function agentChannelAllowlistErrors(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) {
    return ["agentChannelAllowlist must be an object mapping agent IDs to arrays of Discord channel IDs"];
  }
  const errors: string[] = [];
  for (const [agentId, channelIds] of Object.entries(value as Record<string, unknown>)) {
    if (!UUID_REGEX.test(agentId)) {
      errors.push(`agentChannelAllowlist key "${agentId}" is not a Paperclip agent ID (UUID)`);
    }
    if (!Array.isArray(channelIds)) {
      errors.push(`agentChannelAllowlist["${agentId}"] must be an array of Discord channel IDs`);
      continue;
    }
    for (const channelId of channelIds) {
      if (typeof channelId !== "string" || !SNOWFLAKE_REGEX.test(channelId)) {
        errors.push(`agentChannelAllowlist["${agentId}"] has "${String(channelId)}", which is not a Discord channel ID`);
      }
    }
  }
  return errors;
}

/** Parse the configured allowlist, dropping any malformed entry (fail closed). */
export function parseAgentChannelAllowlist(value: unknown): AgentChannelAllowlist {
  const allowlist = new Map<string, Set<string>>();
  if (!value || typeof value !== "object" || Array.isArray(value)) return allowlist;
  for (const [agentId, channelIds] of Object.entries(value as Record<string, unknown>)) {
    if (!UUID_REGEX.test(agentId) || !Array.isArray(channelIds)) continue;
    const channels = new Set(
      channelIds.filter((id): id is string => typeof id === "string" && SNOWFLAKE_REGEX.test(id)),
    );
    if (channels.size > 0) allowlist.set(agentId.toLowerCase(), channels);
  }
  return allowlist;
}

/**
 * Whether `agentId` may post to `channelId`. Returns the refusal message, or
 * null when allowed. Looks the channel up through the Discord API only when it
 * is not listed itself, to see whether it is a thread of a listed channel.
 */
export async function agentChannelRefusal(
  ctx: PluginContext,
  token: string,
  allowlist: AgentChannelAllowlist,
  agentId: string,
  channelId: string,
): Promise<string | null> {
  if (!SNOWFLAKE_REGEX.test(channelId)) {
    return `"${channelId}" is not a Discord channel or thread ID.`;
  }
  const allowed = allowlist.get(agentId.toLowerCase());
  if (!allowed) {
    return `This agent may not post to Discord channels: it has no entry in the plugin's agentChannelAllowlist.`;
  }
  if (allowed.has(channelId)) return null;

  const parentId = await threadParentId(ctx, token, channelId);
  if (parentId && allowed.has(parentId)) return null;
  return `This agent may not post to Discord channel ${channelId}: it is not in the agent's agentChannelAllowlist entry.`;
}

async function threadParentId(ctx: PluginContext, token: string, channelId: string): Promise<string | null> {
  try {
    const response = await discordFetch(ctx, token, `/channels/${encodeURIComponent(channelId)}`);
    if (!response.ok) return null;
    const channel = (await response.json()) as { type?: number; parent_id?: string | null };
    if (typeof channel.type !== "number" || !THREAD_CHANNEL_TYPES.has(channel.type)) return null;
    return typeof channel.parent_id === "string" ? channel.parent_id : null;
  } catch (err) {
    ctx.logger.warn("Could not look up a Discord channel for the agent channel allowlist", {
      channelId,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
