/**
 * Settings the community install (src/profile.ts) works out for itself.
 *
 * The only setting it needs is the bot token. Whatever else is left empty is
 * filled in from Discord when the worker starts, when the gateway identifies
 * again (READY) and after /community resume, never per message:
 *
 * - `defaultGuildId`: the one server the bot is in. In none, or in several,
 *   it stays empty and the error says what to do (an invite link, or which
 *   servers to choose from).
 * - `moderatorUserIds`: the server owner. `intakeDraftApproverIds`: the
 *   moderators.
 * - `intakeForums`: the forums named `bug-reports` and `feature-requests`,
 *   created when missing.
 * - `intakeStaffChannelId`: the private text channel `liaison-drafts`, created
 *   private when missing. An existing one that @everyone can see is refused,
 *   which keeps public replies off.
 * - `intakeLiaisonAgent` and `intakeStaffNames`: the Foglet defaults
 *   (COMMUNITY_DEFAULTS), and the owner's names are always added to the
 *   staff names.
 *
 * Explicit settings always win. What cannot be worked out stays empty, so the
 * existing fail-closed rules apply: no moderator means nobody, no forum means
 * no intake, no staff channel means no public replies.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordRequest } from "./community-outbox.js";
import { COMMUNITY_BOT_PERMISSIONS, COMMUNITY_DEFAULTS, DISCORD_PERMISSION } from "./constants.js";
import { getApplicationId, SEND_BLOCKED_STATUS } from "./discord-api.js";
import type { IntakeKind } from "./forum-intake.js";

const GUILD_TEXT = 0;
const GUILD_FORUM = 15;
const ROLE_OVERWRITE = 0;
const MEMBER_OVERWRITE = 1;
const SNOWFLAKE = /^\d{17,20}$/;

interface DiscordGuild {
  id: string;
  owner_id?: string;
  features?: string[];
  roles?: Array<{ id: string; permissions: string }>;
}

interface PermissionOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

interface DiscordGuildChannel {
  id: string;
  type: number;
  name?: string;
  permission_overwrites?: PermissionOverwrite[];
}

interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
}

export interface CommunitySetup<T> {
  /** The config with every empty setting that could be worked out filled in. */
  config: T;
  /** What could not be worked out, each saying what to do. For plugin health. */
  errors: string[];
  /** The bot is in no server yet, so joining one is worth another try. */
  awaitingGuild: boolean;
}

/** The link that adds the bot to a server with the scopes and permissions it needs. */
export function communityInviteUrl(applicationId: string): string {
  return (
    `https://discord.com/oauth2/authorize?client_id=${applicationId}` +
    `&scope=bot%20applications.commands&permissions=${COMMUNITY_BOT_PERMISSIONS}`
  );
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter((id) => SNOWFLAKE.test(id)) : [];
}

function bits(value: unknown): bigint | null {
  try {
    return typeof value === "string" || typeof value === "number" ? BigInt(value) : null;
  } catch {
    return null;
  }
}

/** The defaults that need nothing from Discord. Validation applies them too. */
export function withCommunityDefaults<T extends object>(config: T): T {
  const raw = config as Record<string, unknown>;
  return {
    ...config,
    intakeLiaisonAgent: text(raw.intakeLiaisonAgent) || COMMUNITY_DEFAULTS.liaisonAgent,
    intakeStaffNames: isEmpty(raw.intakeStaffNames) ? [...COMMUNITY_DEFAULTS.staffNames] : raw.intakeStaffNames,
  };
}

/**
 * Whether @everyone can see the channel: the @everyone role's server-wide
 * permissions, then the channel's @everyone overwrite (deny, then allow, as
 * Discord applies them). Anything unreadable counts as visible.
 */
export function everyoneCanView(guild: DiscordGuild, channel: DiscordGuildChannel): boolean {
  const everyone = bits(guild.roles?.find((role) => role.id === guild.id)?.permissions);
  if (everyone === null || (everyone & DISCORD_PERMISSION.ADMINISTRATOR) !== 0n) return true;
  let view = (everyone & DISCORD_PERMISSION.VIEW_CHANNEL) !== 0n;
  const overwrite = channel.permission_overwrites?.find((entry) => entry.id === guild.id);
  if (overwrite) {
    const deny = bits(overwrite.deny);
    const allow = bits(overwrite.allow);
    if (deny === null || allow === null) return true;
    if ((deny & DISCORD_PERMISSION.VIEW_CHANNEL) !== 0n) view = false;
    if ((allow & DISCORD_PERMISSION.VIEW_CHANNEL) !== 0n) view = true;
  }
  return view;
}

/** Fill in every empty community setting that Discord can answer. Never throws. */
export async function resolveCommunitySetup<T extends object>(
  ctx: PluginContext,
  token: string,
  stored: T,
): Promise<CommunitySetup<T>> {
  const config = withCommunityDefaults(stored) as Record<string, unknown>;
  const errors: string[] = [];
  const done = (awaitingGuild = false): CommunitySetup<T> => ({ config: config as T, errors, awaitingGuild });
  const get = <R>(path: string) => discordRequest<R>(ctx, token, "GET", path);

  let guildId = text(config.defaultGuildId);
  if (!guildId) {
    const guilds = await get<Array<{ id: string; name?: string }>>("/users/@me/guilds");
    if (!guilds.ok || !Array.isArray(guilds.data)) {
      errors.push("Could not list the servers the bot is in. Set defaultGuildId to your server's ID.");
      return done();
    }
    if (guilds.data.length === 0) {
      errors.push(await inviteError(ctx, token, "The bot is in no Discord server yet."));
      return done(true);
    }
    if (guilds.data.length > 1) {
      const names = guilds.data.map((guild) => `${text(guild.name) || "unnamed"} (${guild.id})`).join(", ");
      errors.push(
        `The bot is in ${guilds.data.length} servers: ${names}. Set defaultGuildId to the ID of the one it serves.`,
      );
      return done();
    }
    guildId = guilds.data[0].id;
    config.defaultGuildId = guildId;
  }

  const fetched = await get<DiscordGuild>(`/guilds/${guildId}`);
  const guild = fetched.ok && fetched.data && fetched.data.id === guildId ? fetched.data : null;
  if (!guild) {
    errors.push(await inviteError(ctx, token, `The bot can't see the server ${guildId}.`));
    return done();
  }

  const ownerId = SNOWFLAKE.test(text(guild.owner_id)) ? text(guild.owner_id) : null;
  if (isEmpty(config.moderatorUserIds)) {
    if (ownerId) config.moderatorUserIds = [ownerId];
    else errors.push("Could not tell who owns the server, so nobody is a moderator. Set moderatorUserIds.");
  }
  if (isEmpty(config.intakeDraftApproverIds)) config.intakeDraftApproverIds = idList(config.moderatorUserIds);
  if (ownerId) await addOwnerNames(ctx, token, ownerId, config);

  const needForums = isEmpty(config.intakeForums);
  if (!needForums && text(config.intakeStaffChannelId)) return done();
  const listed = await get<DiscordGuildChannel[]>(`/guilds/${guildId}/channels`);
  if (!listed.ok || !Array.isArray(listed.data)) {
    errors.push("Could not list the server's channels, so forum intake and the staff channel are not set up.");
    return done();
  }
  const channels = listed.data;

  if (needForums) {
    const forums: Array<{ channelId: string; kind: IntakeKind }> = [];
    for (const kind of ["bug", "feature"] as const) {
      const channelId = await forumFor(ctx, token, guild, channels, kind, errors);
      if (channelId) forums.push({ channelId, kind });
    }
    config.intakeForums = forums;
  }
  if (!text(config.intakeStaffChannelId) && !isEmpty(config.intakeForums)) {
    config.intakeStaffChannelId = (await staffChannelFor(ctx, token, guild, channels, config, errors)) ?? "";
  }
  return done();
}

async function inviteError(ctx: PluginContext, token: string, lead: string): Promise<string> {
  const applicationId = await getApplicationId(ctx, token);
  return applicationId
    ? `${lead} Invite it with ${communityInviteUrl(applicationId)}`
    : `${lead} Invite it with the scopes bot and applications.commands and the permissions ${COMMUNITY_BOT_PERMISSIONS}.`;
}

/** Add the server owner's username and display name to the staff names, once each. */
async function addOwnerNames(
  ctx: PluginContext,
  token: string,
  ownerId: string,
  config: Record<string, unknown>,
): Promise<void> {
  if (!Array.isArray(config.intakeStaffNames)) return;
  const owner = await discordRequest<DiscordUser>(ctx, token, "GET", `/users/${ownerId}`);
  if (!owner.ok || !owner.data) return;
  const names = [...config.intakeStaffNames];
  const seen = new Set(names.map((name) => text(name).toLowerCase()));
  for (const name of [text(owner.data.username), text(owner.data.global_name)]) {
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  config.intakeStaffNames = names;
}

function createRefused(status: number, what: string): string {
  return status === SEND_BLOCKED_STATUS
    ? `Could not create ${what}: the bot is stopped (/community stop). /community resume creates it.`
    : `Could not create ${what}: the bot needs the Manage Channels permission.`;
}

async function forumFor(
  ctx: PluginContext,
  token: string,
  guild: DiscordGuild,
  channels: DiscordGuildChannel[],
  kind: IntakeKind,
  errors: string[],
): Promise<string | null> {
  const name = COMMUNITY_DEFAULTS.forumNames[kind];
  const existing = channels.find((channel) => channel.type === GUILD_FORUM && channel.name?.toLowerCase() === name);
  if (existing) return existing.id;
  const label = kind === "bug" ? "Bug report" : "Feature request";
  if (!guild.features?.includes("COMMUNITY")) {
    errors.push(
      `${label} intake is off: there is no "${name}" forum, and the server can't have forum channels until Community is turned on in Server Settings.`,
    );
    return null;
  }
  const created = await discordRequest<DiscordGuildChannel>(ctx, token, "POST", `/guilds/${guild.id}/channels`, {
    name,
    type: GUILD_FORUM,
  });
  if (created.ok && created.data?.id) return created.data.id;
  errors.push(`${label} intake is off. ${createRefused(created.status, `the "${name}" forum`)}`);
  return null;
}

/**
 * The private staff channel: an existing `liaison-drafts` text channel that
 * @everyone cannot see, or a new one only the bot, the moderators and the
 * approvers can see.
 */
async function staffChannelFor(
  ctx: PluginContext,
  token: string,
  guild: DiscordGuild,
  channels: DiscordGuildChannel[],
  config: Record<string, unknown>,
  errors: string[],
): Promise<string | null> {
  const name = COMMUNITY_DEFAULTS.staffChannelName;
  const existing = channels.find((channel) => channel.type === GUILD_TEXT && channel.name?.toLowerCase() === name);
  if (existing) {
    if (!everyoneCanView(guild, existing)) return existing.id;
    errors.push(
      `The "${name}" channel is visible to @everyone, so drafts can't go there and public replies stay off. Deny View Channel to @everyone on it, or set intakeStaffChannelId to a private channel.`,
    );
    return null;
  }

  const me = await discordRequest<DiscordUser>(ctx, token, "GET", "/users/@me");
  if (!me.ok || !me.data?.id) {
    errors.push(`Could not create the "${name}" staff channel: the bot could not read its own user ID.`);
    return null;
  }
  const { VIEW_CHANNEL, SEND_MESSAGES, READ_MESSAGE_HISTORY } = DISCORD_PERMISSION;
  const staff = new Set([...idList(config.moderatorUserIds), ...idList(config.intakeDraftApproverIds)]);
  staff.delete(me.data.id);
  const overwrites: PermissionOverwrite[] = [
    { id: guild.id, type: ROLE_OVERWRITE, allow: "0", deny: VIEW_CHANNEL.toString() },
    {
      id: me.data.id,
      type: MEMBER_OVERWRITE,
      allow: (VIEW_CHANNEL | SEND_MESSAGES | READ_MESSAGE_HISTORY).toString(),
      deny: "0",
    },
    ...[...staff].map((id) => ({
      id,
      type: MEMBER_OVERWRITE,
      allow: (VIEW_CHANNEL | READ_MESSAGE_HISTORY).toString(),
      deny: "0",
    })),
  ];
  const created = await discordRequest<DiscordGuildChannel>(ctx, token, "POST", `/guilds/${guild.id}/channels`, {
    name,
    type: GUILD_TEXT,
    permission_overwrites: overwrites,
  });
  if (created.ok && created.data?.id) return created.data.id;
  errors.push(
    `Public replies stay off. ${createRefused(created.status, `the private "${name}" staff channel`)}`,
  );
  return null;
}
