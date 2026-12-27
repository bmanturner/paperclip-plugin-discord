import type { PluginContext } from "@paperclipai/plugin-sdk";
import { DISCORD_API_BASE, METRIC_NAMES } from "./constants.js";

const GATEWAY_VERSION = "10";
const GATEWAY_ENCODING = "json";
const GUILD_INTENT = 1;
const GUILD_VOICE_STATES_INTENT = 128;
const GUILD_MESSAGES_INTENT = 512;
const DIRECT_MESSAGES_INTENT = 4096;
const MESSAGE_CONTENT_INTENT = 32768;

// --- Reconnect policy tuning (exported for tests) ---
export const BASE_RECONNECT_MS = 5_000;
export const MAX_BACKOFF_MS = 15 * 60_000;
// A connection must stay READY/RESUMED this long before we consider it stable
// and reset the backoff. Resetting on READY alone is what let the 2026-07-22
// storm run at full speed: sockets reached READY, died seconds later, and every
// reconnect used the base delay.
export const STABLE_CONNECTION_MS = 60_000;
export const RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
// A new socket must reach READY/RESUMED within this window or it is torn down
// and retried. Handshake failures do not reliably emit a close event (observed
// 2026-07-23: an error during CONNECTING with no close left the gateway hung
// for 8+ hours), so recovery cannot depend on onclose alone.
export const CONNECT_TIMEOUT_MS = 60_000;
// Discord resets the bot token after 1000 identifies in 24h. Budget well below
// that so a bug can never burn the token again.
export const IDENTIFY_BUDGET_MAX = 500;
export const IDENTIFY_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;
const REPEATED_FAILURE_LOG_THRESHOLD = 5;

// Close codes that no amount of reconnecting can recover from: retrying would
// only burn identify budget (and eventually the bot token itself).
const FATAL_CLOSE_CODES: Record<number, string> = {
  4004: "Authentication failed",
  4010: "Invalid shard",
  4011: "Sharding required",
  4012: "Invalid API version",
  4013: "Invalid intents",
  4014: "Disallowed intents",
};

// Close codes after which the old session is gone — reconnect must re-identify.
const NON_RESUMABLE_CLOSE_CODES = new Set([4007, 4009]);
const RATE_LIMITED_CLOSE_CODE = 4008;

interface GatewayPayload {
  op: number;
  d: unknown;
  s: number | null;
  t: string | null;
}

interface ReadyEvent {
  session_id: string;
  resume_gateway_url: string;
}

export interface InteractionCreateEvent {
  id: string;
  token: string;
  type: number;
  application_id?: string;
  data?: Record<string, unknown>;
  member?: { user: { username: string } };
  guild_id?: string;
  channel_id?: string;
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  url: string;
  size?: number;
  content_type?: string;
}

export interface MessageCreateEvent {
  id: string;
  channel_id: string;
  /** Absent for a direct message. */
  guild_id?: string;
  /** Discord message type: 0 is an ordinary message, 19 a reply. */
  type?: number;
  /** Set when a webhook, not a user, posted the message. */
  webhook_id?: string;
  content: string;
  author: { id: string; username: string; global_name?: string | null; bot?: boolean };
  attachments?: DiscordAttachment[];
  message_reference?: {
    message_id: string;
    channel_id: string;
    guild_id?: string;
  };
}

/** THREAD_CREATE dispatch payload. A forum post arrives as one of these. */
export interface ThreadCreateEvent {
  id: string;
  guild_id?: string;
  /** The forum or text channel the thread belongs to. */
  parent_id?: string | null;
  name: string;
  owner_id?: string;
  /** Present and true only when the thread was just created. */
  newly_created?: boolean;
  applied_tags?: string[];
}

/** MESSAGE_UPDATE dispatch payload. Discord sends partial updates; `content` is present when the text changed. */
export interface MessageUpdateEvent {
  id: string;
  channel_id: string;
  guild_id?: string;
  content?: string;
  author?: { id: string; username: string; global_name?: string | null; bot?: boolean };
  attachments?: DiscordAttachment[];
}

/** MESSAGE_DELETE and MESSAGE_DELETE_BULK dispatch payloads, as one list of ids. */
export interface MessageDeleteEvent {
  ids: string[];
  channel_id: string;
  guild_id?: string;
}

/** THREAD_DELETE dispatch payload. */
export interface ThreadDeleteEvent {
  id: string;
  guild_id?: string;
  parent_id?: string | null;
}

/** VOICE_STATE_UPDATE dispatch payload (op 0, t = VOICE_STATE_UPDATE). */
export interface VoiceStateUpdateEvent {
  guild_id?: string;
  channel_id: string | null;
  user_id: string;
  session_id: string;
  // Other fields exist (member, mute, deaf, ...) but a voice adapter only needs the above.
  [key: string]: unknown;
}

/** VOICE_SERVER_UPDATE dispatch payload (op 0, t = VOICE_SERVER_UPDATE). */
export interface VoiceServerUpdateEvent {
  token: string;
  guild_id: string;
  endpoint: string | null;
  [key: string]: unknown;
}

/** Arbitrary gateway payload (used by voice.sendPayload to emit op 4 voice state updates). */
export interface GatewaySendPayload {
  op: number;
  d: unknown;
}

type InteractionHandler = (interaction: InteractionCreateEvent) => Promise<unknown>;
type MessageHandler = (message: MessageCreateEvent) => Promise<void>;
type ThreadCreateHandler = (thread: ThreadCreateEvent) => Promise<void>;
type ThreadUpdateHandler = (thread: ThreadCreateEvent) => Promise<void>;
type ThreadDeleteHandler = (thread: ThreadDeleteEvent) => Promise<void>;
type MessageUpdateHandler = (message: MessageUpdateEvent) => Promise<void>;
type MessageDeleteHandler = (event: MessageDeleteEvent) => Promise<void>;
type VoiceStateUpdateHandler = (event: VoiceStateUpdateEvent) => void;
type VoiceServerUpdateHandler = (event: VoiceServerUpdateEvent) => void;
type GatewayReadyHandler = () => void;

/**
 * Voice primitives surfaced on the gateway handle when `enableVoice` is true.
 * They plug straight into a @discordjs/voice DiscordGatewayAdapterCreator.
 *
 * This is deliberately the ONLY seam voice gets into the gateway: it may send a
 * frame on whichever socket is current and subscribe to two dispatch events. It
 * never sees the socket, the reconnect policy, or the session state, so voice
 * can neither open a second gateway connection nor perturb reconnect behaviour.
 */
export interface GatewayVoiceHandle {
  /**
   * Send a raw gateway payload (typically op 4 voice-state-update) on the
   * current socket. Returns false when there is no OPEN socket right now —
   * callers must treat a false return as "not sent", never as fire-and-forget.
   */
  sendPayload(payload: GatewaySendPayload): boolean;
  /** Subscribe to VOICE_STATE_UPDATE dispatch events. Returns an unsubscribe function. */
  onVoiceStateUpdate(handler: VoiceStateUpdateHandler): () => void;
  /** Subscribe to VOICE_SERVER_UPDATE dispatch events. Returns an unsubscribe function. */
  onVoiceServerUpdate(handler: VoiceServerUpdateHandler): () => void;
  /**
   * Subscribe to the gateway's READY/RESUMED boundary. Returns an unsubscribe
   * function.
   *
   * Voice signalling is only deliverable once the socket has identified: an op-4
   * sent before that is either refused by `sendPayload` (no OPEN socket yet) or
   * written to a socket Discord has no session for, and @discordjs/voice treats
   * an undelivered join as terminal rather than retrying when the adapter later
   * becomes usable. So joining is driven from here and from nowhere else — the
   * first signal starts voice, and every later one (a resume, or a fresh
   * identify after a reconnect) rejoins.
   *
   * This is a notification, not a control surface: handlers cannot influence
   * reconnect, which stays owned by `scheduleReconnect` alone.
   */
  onGatewayReady(handler: GatewayReadyHandler): () => void;
}

export interface GatewayHandle {
  close: () => void;
  /** Present only when `options.enableVoice` was true and a socket was established. */
  voice?: GatewayVoiceHandle;
}

export interface GatewayOptions {
  listenForMessages?: boolean;
  includeMessageContent?: boolean;
  /** Also take direct messages (the DIRECT_MESSAGES intent). Defaults to `listenForMessages`. */
  listenForDirectMessages?: boolean;
  /**
   * Add the GUILD_VOICE_STATES intent and dispatch VOICE_STATE_UPDATE /
   * VOICE_SERVER_UPDATE to subscribers via the returned `voice` handle.
   * Defaults to false — existing callers see no behaviour change.
   */
  enableVoice?: boolean;
  /**
   * Receives THREAD_CREATE dispatches. Needs no extra intent: threads arrive
   * with GUILDS, which is always requested.
   */
  onThreadCreate?: ThreadCreateHandler;
  /** Receives THREAD_UPDATE dispatches (a renamed forum post, for one). GUILDS carries them. */
  onThreadUpdate?: ThreadUpdateHandler;
  /** Receives THREAD_DELETE dispatches. GUILDS carries them. */
  onThreadDelete?: ThreadDeleteHandler;
  /** Receives MESSAGE_UPDATE dispatches. Needs `listenForMessages`. */
  onMessageUpdate?: MessageUpdateHandler;
  /** Receives MESSAGE_DELETE and MESSAGE_DELETE_BULK dispatches. Needs `listenForMessages`. */
  onMessageDelete?: MessageDeleteHandler;
  /**
   * Called after each READY, when a new session starts, and never after
   * RESUMED: Discord replays the events a resumed session missed, while a new
   * session's are gone. Forum intake uses it to pick up posts made while the
   * bot was offline. Not awaited, so dispatch keeps flowing while it runs.
   */
  onSessionReady?: () => void | Promise<void>;
  /**
   * Called when the gateway gives up permanently (fatal close code or identify
   * budget exhausted). The worker uses this to surface plugin health instead of
   * silently running without a gateway connection.
   */
  onPermanentFailure?: (message: string, details?: Record<string, unknown>) => void;
  /**
   * Runs every dispatch handler (interactions, messages, threads, edits and
   * deletes) as background work, so none starts while an agent's tool call is
   * running on the host (src/host-access.ts). Omitted, handlers run at once.
   */
  hostAccess?: GatewayHostAccess;
  /**
   * Sees every interaction the moment it arrives, before it may wait behind a
   * tool call. Must not call the host. The community kill switch stops sends
   * here, so `/community stop` never waits to take effect.
   */
  onInteractionArrived?: (interaction: InteractionCreateEvent) => void;
  /** Test seam — production callers omit this. */
  reconnectPolicy?: ReconnectPolicy;
}

/** The part of src/host-access.ts the gateway uses. */
export interface GatewayHostAccess {
  admitsBackground(): boolean;
  background<T>(label: string, work: () => Promise<T>): Promise<T>;
}

/** Interaction types (Discord API). */
const APPLICATION_COMMAND = 2;
const AUTOCOMPLETE = 4;
/** Interaction response types (Discord API). */
const CHANNEL_MESSAGE = 4;
const DEFERRED_CHANNEL_MESSAGE = 5;
const DEFERRED_UPDATE_MESSAGE = 6;
const UPDATE_MESSAGE = 7;
const AUTOCOMPLETE_RESULT = 8;
const MODAL = 9;
const EPHEMERAL_FLAG = 64;

/**
 * Deliver an interaction's answer after it was acknowledged with a deferral,
 * through the interaction's own webhook. Like the callback, this answers the
 * person who pressed or typed and does not go through the host.
 *
 * - a message answer to a command edits the deferred "thinking" reply;
 * - a message answer to a button or form is a private follow-up;
 * - a message update edits the message the button is on;
 * - a form (modal) cannot open after a deferral: the person is told to press again;
 * - a deferral of the handler's own already delivers itself.
 */
export async function deliverDeferredResponse(
  ctx: PluginContext,
  interaction: { type: number; token: string; application_id?: string },
  response: unknown,
): Promise<void> {
  const answer = (response ?? {}) as { type?: number; data?: Record<string, unknown> };
  const webhook = interaction.application_id
    ? `${DISCORD_API_BASE}/webhooks/${interaction.application_id}/${interaction.token}`
    : null;
  let request: { method: string; url: string; body: unknown } | null = null;
  if (webhook && answer.type === CHANNEL_MESSAGE) {
    request =
      interaction.type === APPLICATION_COMMAND
        ? { method: "PATCH", url: `${webhook}/messages/@original`, body: answer.data ?? {} }
        : { method: "POST", url: webhook, body: { ...answer.data, flags: EPHEMERAL_FLAG } };
  } else if (webhook && answer.type === UPDATE_MESSAGE) {
    request = { method: "PATCH", url: `${webhook}/messages/@original`, body: answer.data ?? {} };
  } else if (webhook && answer.type === MODAL) {
    request = {
      method: "POST",
      url: webhook,
      body: {
        content: "The bot was busy for a moment, so the form could not open. Press the button again.",
        flags: EPHEMERAL_FLAG,
        allowed_mentions: { parse: [] },
      },
    };
  } else if (answer.type === DEFERRED_CHANNEL_MESSAGE || answer.type === DEFERRED_UPDATE_MESSAGE) {
    return;
  }
  if (!request) {
    ctx.logger.warn("Discord interaction: the answer could not be delivered after the deferral", {
      responseType: answer.type ?? null,
      hasApplicationId: Boolean(interaction.application_id),
    });
    return;
  }
  try {
    const res = await fetch(request.url, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    if (!res.ok) {
      ctx.logger.warn("Discord interaction: the deferred answer was refused", {
        status: res.status,
        body: await res.text().catch(() => ""),
      });
    }
  } catch (error) {
    ctx.logger.error("Discord interaction: the deferred answer could not be sent", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Backoff + identify-budget bookkeeping, kept separate from socket plumbing so
 * it can be unit-tested with a fake clock.
 */
export class ReconnectPolicy {
  private backoffMs = BASE_RECONNECT_MS;
  private identifyTimes: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Delay before the next reconnect attempt. `wasStable` means the previous
   * connection stayed up for STABLE_CONNECTION_MS after READY/RESUMED — only
   * that resets the backoff; consecutive unstable connections double it up to
   * MAX_BACKOFF_MS. The 50–100% jitter avoids thundering-herd reconnects.
   */
  nextDelay(wasStable: boolean): number {
    if (wasStable) this.backoffMs = BASE_RECONNECT_MS;
    const delay = Math.floor(this.backoffMs * (0.5 + Math.random() * 0.5));
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    return delay;
  }

  /** Push the backoff straight to the cap (rate-limit close 4008). */
  penalize(): void {
    this.backoffMs = MAX_BACKOFF_MS;
  }

  /**
   * Returns true (and records the spend) if an IDENTIFY may be sent now.
   * RESUME attempts do not count — Discord's limit applies to identifies only.
   */
  tryConsumeIdentify(): boolean {
    const cutoff = this.now() - IDENTIFY_BUDGET_WINDOW_MS;
    this.identifyTimes = this.identifyTimes.filter((t) => t > cutoff);
    if (this.identifyTimes.length >= IDENTIFY_BUDGET_MAX) return false;
    this.identifyTimes.push(this.now());
    return true;
  }

  identifiesInWindow(): number {
    const cutoff = this.now() - IDENTIFY_BUDGET_WINDOW_MS;
    return this.identifyTimes.filter((t) => t > cutoff).length;
  }
}

export async function respondViaCallback(
  ctx: PluginContext,
  interactionId: string,
  interactionToken: string,
  responseData: unknown,
): Promise<void> {
  const url = `${DISCORD_API_BASE}/interactions/${interactionId}/${interactionToken}/callback`;
  try {
    // Use native fetch instead of ctx.http.fetch because Discord returns 204
    // on success.  The SDK's http.fetch reconstructs a Response object via
    // `new Response(body, { status })` which throws when the body is non-null
    // and the status is a null-body status (204).  Native fetch handles this
    // correctly and the interaction callback does not need SDK audit tracing.
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(responseData),
    });
    if (!response.ok) {
      const text = await response.text();
      ctx.logger.warn("Interaction callback failed", {
        status: response.status,
        body: text,
      });
    }
  } catch (error) {
    ctx.logger.error("Interaction callback error", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Per-connection state. Every timer and flag lives on the connection that owns
 * it — never in variables shared across connections. The 2026-07-22 reconnect
 * storm (276k connects/day) and the months-long ~50s baseline close cycle both
 * came from overlapping sockets sharing one `ws`/`heartbeatInterval`/
 * `heartbeatAckTimeout`: stale handlers cleared the live socket's heartbeat
 * timers, Discord zombie-closed the silent socket (code 1000) every
 * ~heartbeat interval, and each stale onclose scheduled its own reconnect loop.
 */
interface GatewaySocket {
  gen: number;
  ws: WebSocket;
  connectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatStartTimer: ReturnType<typeof setTimeout> | null;
  heartbeatInterval: ReturnType<typeof setInterval> | null;
  awaitingAck: boolean;
  readyAt: number | null;
}

export async function connectGateway(
  ctx: PluginContext,
  token: string,
  onInteraction: InteractionHandler,
  onMessage?: MessageHandler,
  options: GatewayOptions = {},
): Promise<GatewayHandle> {
  if (typeof WebSocket === "undefined") {
    ctx.logger.warn(
      "WebSocket is not available in this environment (requires Node.js >= 21). " +
      "Gateway connection disabled — interactions will only work via webhook.",
    );
    return { close: () => {} };
  }

  // Throws when Discord gives no address: the caller must see a failed
  // connection, not a handle that silently never receives anything.
  const gatewayUrl = await getGatewayUrl(token);

  const policy = options.reconnectPolicy ?? new ReconnectPolicy();

  // Session state shared across reconnects (only the current socket may write it).
  let sequence: number | null = null;
  let sessionId: string | null = null;
  let resumeUrl: string | null = null;
  let closed = false;
  let permanentlyDown = false;
  let consecutiveFailures = 0;
  let generation = 0;
  let currentSocket: GatewaySocket | null = null;
  // Exactly one reconnect may ever be pending. Multiple pending setTimeout
  // reconnects are how one flapping connection multiplied into parallel loops.
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const listenForMessages = options.listenForMessages ?? Boolean(onMessage);
  const includeMessageContent = options.includeMessageContent ?? listenForMessages;
  const listenForDirectMessages = options.listenForDirectMessages ?? listenForMessages;
  const enableVoice = options.enableVoice ?? false;
  const intents =
    GUILD_INTENT |
    (enableVoice ? GUILD_VOICE_STATES_INTENT : 0) |
    (listenForMessages ? GUILD_MESSAGES_INTENT : 0) |
    (listenForDirectMessages ? DIRECT_MESSAGES_INTENT : 0) |
    (includeMessageContent ? MESSAGE_CONTENT_INTENT : 0);

  // Voice dispatch subscribers. Sets (not arrays) so subscribers can be removed
  // when a voice connection is destroyed — a leaked handler would keep firing
  // across reconnects and outlive the connection it was registered for.
  const voiceStateUpdateHandlers = new Set<VoiceStateUpdateHandler>();
  const voiceServerUpdateHandlers = new Set<VoiceServerUpdateHandler>();
  const gatewayReadyHandlers = new Set<GatewayReadyHandler>();
  /**
   * Whether the current socket has reached READY/RESUMED.
   *
   * Kept so a subscriber that arrives after the boundary is not left waiting for
   * the next one — on a reused connection there may never be a next one.
   */
  let gatewayReady = false;

  const hostAccess = options.hostAccess ?? null;

  /** Run a handler as background work (see `GatewayOptions.hostAccess`). */
  function inBackground<T>(label: string, handler: () => Promise<T>): Promise<T> {
    return hostAccess ? hostAccess.background(`the gateway ${label} handler`, handler) : handler();
  }

  /** Run one dispatch handler; a throwing handler is logged and never breaks the dispatch loop. */
  async function runDispatch(label: string, handler: () => Promise<void>, errorLabel = `Gateway ${label} handler error`): Promise<void> {
    try {
      await inBackground(label, handler);
    } catch (error) {
      ctx.logger.error(errorLabel, {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Answer an interaction. Discord drops one not acknowledged within 3
   * seconds, and a tool call can hold background work for longer. So when the
   * handler cannot start at once, the interaction is acknowledged first (a
   * private "thinking" reply for a command, a silent deferral for a button or
   * form), with no host call, and the handler's answer follows through the
   * interaction's webhook once it has run. Autocomplete cannot be deferred: it
   * gets no suggestions.
   */
  async function dispatchInteraction(interaction: InteractionCreateEvent): Promise<void> {
    try {
      options.onInteractionArrived?.(interaction);
      if (!hostAccess || hostAccess.admitsBackground()) {
        const response = await inBackground("interaction", () => onInteraction(interaction));
        await respondViaCallback(ctx, interaction.id, interaction.token, response);
        return;
      }
      if (interaction.type === AUTOCOMPLETE) {
        await respondViaCallback(ctx, interaction.id, interaction.token, { type: AUTOCOMPLETE_RESULT, data: { choices: [] } });
        return;
      }
      await respondViaCallback(
        ctx,
        interaction.id,
        interaction.token,
        interaction.type === APPLICATION_COMMAND
          ? // Private: the answer may be meant for the moderator alone, and a deferral fixes who sees it.
            { type: DEFERRED_CHANNEL_MESSAGE, data: { flags: EPHEMERAL_FLAG } }
          : { type: DEFERRED_UPDATE_MESSAGE },
      );
      const response = await inBackground("interaction", () => onInteraction(interaction));
      await deliverDeferredResponse(ctx, interaction, response);
    } catch (error) {
      ctx.logger.error("Gateway interaction handler error", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function dispatchVoice<T>(
    handlers: Set<(event: T) => void>,
    event: T,
    label: string,
  ): void {
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        // A throwing voice handler must never break gateway dispatch — the
        // message/interaction path shares this switch.
        ctx.logger.error(`${label} handler error`, {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  function isCurrent(sock: GatewaySocket): boolean {
    return !closed && currentSocket === sock;
  }

  function clearHeartbeat(sock: GatewaySocket): void {
    if (sock.heartbeatStartTimer) {
      clearTimeout(sock.heartbeatStartTimer);
      sock.heartbeatStartTimer = null;
    }
    if (sock.heartbeatInterval) {
      clearInterval(sock.heartbeatInterval);
      sock.heartbeatInterval = null;
    }
  }

  function clearConnectTimer(sock: GatewaySocket): void {
    if (sock.connectTimer) {
      clearTimeout(sock.connectTimer);
      sock.connectTimer = null;
    }
  }

  /**
   * Tear a socket down so it can never act again: kill its timers, detach its
   * handlers (a stale socket must not log, reconnect, or touch session state),
   * then close it. Close code 4000 keeps the Discord session resumable; 1000
   * is only used for deliberate shutdown.
   */
  function destroySocket(sock: GatewaySocket, code: number, reason: string): void {
    clearHeartbeat(sock);
    clearConnectTimer(sock);
    sock.ws.onopen = null;
    sock.ws.onmessage = null;
    sock.ws.onerror = null;
    sock.ws.onclose = null;
    try {
      if (
        sock.ws.readyState === WebSocket.OPEN ||
        sock.ws.readyState === WebSocket.CONNECTING
      ) {
        sock.ws.close(code, reason);
      }
    } catch {
      // Already closing/closed — nothing to do.
    }
  }

  function goPermanentlyDown(message: string, details?: Record<string, unknown>): void {
    permanentlyDown = true;
    gatewayReady = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (currentSocket) {
      destroySocket(currentSocket, 1000, "Gateway permanently disabled");
      currentSocket = null;
    }
    ctx.logger.error(`Gateway permanently disabled: ${message}`, details ?? {});
    options.onPermanentFailure?.(message, details);
  }

  function scheduleReconnect(reason: string, delayMs: number, resumeIntent: boolean): void {
    if (closed || permanentlyDown) return;
    if (reconnectTimer) return; // one pending reconnect at a time — first wins
    ctx.logger.info("Scheduling Gateway reconnect", { reason, delayMs, resume: resumeIntent });
    ctx.metrics.write(METRIC_NAMES.gatewayReconnections, 1).catch(() => {});
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect(resumeIntent && resumeUrl ? resumeUrl : gatewayUrl!, resumeIntent);
    }, delayMs);
  }

  // ws.send throws InvalidStateError ("Sent before connected") if the socket
  // is CONNECTING (0), CLOSING (2), or CLOSED (3) — guard every send.
  // Returns true if the frame was actually sent.
  function safeSend(sock: GatewaySocket, payload: object): boolean {
    if (sock.ws.readyState !== WebSocket.OPEN) return false;
    try {
      sock.ws.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      ctx.logger.warn("Gateway ws.send failed", {
        readyState: sock.ws.readyState,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  function startHeartbeat(sock: GatewaySocket, intervalMs: number): void {
    clearHeartbeat(sock);

    const sendHeartbeat = () => {
      if (!isCurrent(sock)) {
        // Stale timer that outlived its socket — kill it and do nothing else.
        clearHeartbeat(sock);
        return;
      }
      if (sock.awaitingAck) {
        // The previous heartbeat was never acked: the connection is zombied.
        // Close it (non-1000 keeps the session resumable) and let onclose
        // drive exactly one reconnect through the normal backoff path.
        ctx.logger.warn("Heartbeat ACK not received, forcing reconnect", {
          generation: sock.gen,
        });
        try {
          sock.ws.close(4000, "Heartbeat ACK timeout");
        } catch {
          // Already closing — onclose will still fire.
        }
        return;
      }
      if (safeSend(sock, { op: 1, d: sequence })) {
        sock.awaitingAck = true;
      }
    };

    // First heartbeat after `interval * jitter` per the gateway spec, then a
    // steady interval. Both timers are tracked on the socket so a reconnect
    // can always cancel them — the old untracked jitter timeout is what let
    // heartbeat state leak across connections.
    sock.heartbeatStartTimer = setTimeout(() => {
      sock.heartbeatStartTimer = null;
      sendHeartbeat();
      sock.heartbeatInterval = setInterval(sendHeartbeat, intervalMs);
    }, Math.floor(Math.random() * intervalMs));
  }

  function connect(url: string, resumeIntent: boolean): void {
    if (closed || permanentlyDown) return;

    // A new socket has not identified yet; the previous one's readiness says
    // nothing about it.
    gatewayReady = false;

    if (currentSocket) {
      // Defensive: no path should get here with a live socket, but if one
      // does, supersede it cleanly instead of leaking a parallel connection.
      destroySocket(currentSocket, 4000, "Superseded by new connection");
      currentSocket = null;
    }

    const resume = resumeIntent && sessionId !== null;
    const gen = ++generation;
    const wsUrl = `${url}/?v=${GATEWAY_VERSION}&encoding=${GATEWAY_ENCODING}`;
    ctx.logger.info("Connecting to Discord Gateway", {
      resume,
      consecutiveFailures,
      generation: gen,
    });

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (error) {
      ctx.logger.error("Gateway WebSocket construction failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      consecutiveFailures++;
      scheduleReconnect("construct-failed", policy.nextDelay(false), resumeIntent);
      return;
    }

    const sock: GatewaySocket = {
      gen,
      ws,
      connectTimer: null,
      heartbeatStartTimer: null,
      heartbeatInterval: null,
      awaitingAck: false,
      readyAt: null,
    };
    currentSocket = sock;

    // Watchdog: if this socket has not reached READY/RESUMED in time, tear it
    // down and retry. Covers CONNECTING hangs, handshakes that error without a
    // close event, and a HELLO/READY that never arrives.
    sock.connectTimer = setTimeout(() => {
      sock.connectTimer = null;
      if (!isCurrent(sock)) return;
      ctx.logger.warn("Gateway connection not ready within timeout, retrying", {
        generation: gen,
        readyState: ws.readyState,
        timeoutMs: CONNECT_TIMEOUT_MS,
      });
      currentSocket = null;
      destroySocket(sock, 4000, "Connect timeout");
      consecutiveFailures++;
      scheduleReconnect("connect-timeout", policy.nextDelay(false), true);
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (!isCurrent(sock)) return;
      ctx.logger.info("Gateway WebSocket connected", { generation: gen });
    };

    ws.onmessage = async (event) => {
      if (!isCurrent(sock)) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(String(event.data)) as GatewayPayload;
      } catch (error) {
        ctx.logger.warn("Gateway sent unparseable frame", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      if (payload.s !== null) {
        sequence = payload.s;
      }

      switch (payload.op) {
        case 10: {
          const heartbeatMs = (payload.d as { heartbeat_interval: number }).heartbeat_interval;
          startHeartbeat(sock, heartbeatMs);

          if (resume && sessionId) {
            safeSend(sock, {
              op: 6,
              d: { token: `Bot ${token}`, session_id: sessionId, seq: sequence },
            });
          } else {
            if (!policy.tryConsumeIdentify()) {
              goPermanentlyDown(
                `Discord identify budget exhausted (${IDENTIFY_BUDGET_MAX}/24h) — ` +
                  "refusing to reconnect so the bot token is not reset. " +
                  "Restart the plugin worker after diagnosing the reconnect churn.",
                { identifiesInWindow: policy.identifiesInWindow() },
              );
              return;
            }
            safeSend(sock, {
              op: 2,
              d: {
                token: `Bot ${token}`,
                intents,
                properties: {
                  os: "linux",
                  browser: "paperclip-plugin-discord",
                  device: "paperclip-plugin-discord",
                },
              },
            });
          }
          break;
        }

        case 0: {
          if (payload.t === "READY") {
            const ready = payload.d as ReadyEvent;
            sessionId = ready.session_id;
            resumeUrl = ready.resume_gateway_url;
            sock.readyAt = Date.now();
            clearConnectTimer(sock);
            ctx.logger.info("Gateway ready", { sessionId, generation: gen });
            gatewayReady = true;
            if (enableVoice) dispatchVoice(gatewayReadyHandlers, undefined, "Gateway ready");
            if (options.onSessionReady) {
              const onSessionReady = options.onSessionReady;
              void Promise.resolve()
                .then(() => onSessionReady())
                .catch((error: unknown) => {
                  ctx.logger.error("Gateway session ready handler error", {
                    error: error instanceof Error ? error.message : String(error),
                  });
                });
            }
          }

          if (payload.t === "RESUMED") {
            sock.readyAt = Date.now();
            clearConnectTimer(sock);
            ctx.logger.info("Gateway resumed successfully", { generation: gen });
            gatewayReady = true;
            if (enableVoice) dispatchVoice(gatewayReadyHandlers, undefined, "Gateway ready");
          }

          if (payload.t === "INTERACTION_CREATE") {
            const interaction = payload.d as InteractionCreateEvent;
            ctx.logger.debug("Gateway interaction received", {
              type: interaction.type,
              name: interaction.data?.name ?? null,
              guildId: interaction.guild_id ?? null,
            });
            await dispatchInteraction(interaction);
          }

          if (enableVoice && payload.t === "VOICE_STATE_UPDATE") {
            dispatchVoice(
              voiceStateUpdateHandlers,
              payload.d as VoiceStateUpdateEvent,
              "Voice state update",
            );
          }

          if (enableVoice && payload.t === "VOICE_SERVER_UPDATE") {
            dispatchVoice(
              voiceServerUpdateHandlers,
              payload.d as VoiceServerUpdateEvent,
              "Voice server update",
            );
          }

          if (payload.t === "THREAD_CREATE" && options.onThreadCreate) {
            await runDispatch(
              "thread create",
              () => options.onThreadCreate!(payload.d as ThreadCreateEvent),
              "Gateway thread handler error",
            );
          }

          if (payload.t === "THREAD_UPDATE" && options.onThreadUpdate) {
            await runDispatch("thread update", () => options.onThreadUpdate!(payload.d as ThreadCreateEvent));
          }

          if (payload.t === "THREAD_DELETE" && options.onThreadDelete) {
            await runDispatch("thread delete", () => options.onThreadDelete!(payload.d as ThreadDeleteEvent));
          }

          if (payload.t === "MESSAGE_UPDATE" && options.onMessageUpdate) {
            await runDispatch("message update", () => options.onMessageUpdate!(payload.d as MessageUpdateEvent));
          }

          if ((payload.t === "MESSAGE_DELETE" || payload.t === "MESSAGE_DELETE_BULK") && options.onMessageDelete) {
            const d = payload.d as { id?: string; ids?: string[]; channel_id: string; guild_id?: string };
            const ids = payload.t === "MESSAGE_DELETE" ? (d.id ? [d.id] : []) : (d.ids ?? []);
            await runDispatch("message delete", () =>
              options.onMessageDelete!({ ids, channel_id: d.channel_id, guild_id: d.guild_id }),
            );
          }

          if (payload.t === "MESSAGE_CREATE" && onMessage) {
            const message = payload.d as MessageCreateEvent;
            await runDispatch("message", () => onMessage(message));
          }
          break;
        }

        case 1: {
          safeSend(sock, { op: 1, d: sequence });
          break;
        }

        case 7: {
          ctx.logger.info("Gateway requested reconnect", { generation: gen });
          // Per the gateway spec: close with a non-1000 code and resume. The
          // old socket is torn down BEFORE the new connect so its onclose can
          // never schedule a second, parallel reconnect loop.
          destroySocket(sock, 4000, "Reconnect requested by Discord");
          currentSocket = null;
          scheduleReconnect("server-requested", 500 + Math.floor(Math.random() * 2000), true);
          break;
        }

        case 9: {
          const resumable = payload.d as boolean;
          ctx.logger.info("Invalid session", { resumable, generation: gen });
          if (!resumable) {
            sessionId = null;
            sequence = null;
          }
          destroySocket(sock, 4000, "Invalid session");
          currentSocket = null;
          consecutiveFailures++;
          scheduleReconnect("invalid-session", policy.nextDelay(false), resumable);
          break;
        }

        case 11: {
          sock.awaitingAck = false;
          break;
        }
      }
    };

    ws.onclose = (event) => {
      // The socket's own timers always die with it, current or not.
      clearHeartbeat(sock);
      clearConnectTimer(sock);
      if (!isCurrent(sock)) return; // stale socket: never log, never reconnect
      currentSocket = null;
      gatewayReady = false;
      ctx.logger.info("Gateway WebSocket closed", {
        code: event.code,
        reason: event.reason,
        generation: gen,
      });
      if (closed) return;

      const fatal = FATAL_CLOSE_CODES[event.code];
      if (fatal) {
        goPermanentlyDown(`Discord closed the gateway with fatal code ${event.code} (${fatal})`, {
          code: event.code,
          reason: event.reason,
        });
        return;
      }

      if (NON_RESUMABLE_CLOSE_CODES.has(event.code)) {
        sessionId = null;
        sequence = null;
      }

      const wasStable =
        sock.readyAt !== null && Date.now() - sock.readyAt >= STABLE_CONNECTION_MS;
      consecutiveFailures = wasStable ? 0 : consecutiveFailures + 1;

      if (event.code === RATE_LIMITED_CLOSE_CODE) {
        policy.penalize();
        ctx.logger.error("Gateway rate limited by Discord (close 4008), cooling down", {
          cooldownMs: RATE_LIMIT_COOLDOWN_MS,
        });
        scheduleReconnect("rate-limited", RATE_LIMIT_COOLDOWN_MS, true);
        return;
      }

      const delay = policy.nextDelay(wasStable);
      if (consecutiveFailures >= REPEATED_FAILURE_LOG_THRESHOLD) {
        ctx.logger.error("Gateway reconnection failing repeatedly, backing off", {
          consecutiveFailures,
          delayMs: delay,
        });
      }
      scheduleReconnect(`close-${event.code}`, delay, true);
    };

    ws.onerror = (event) => {
      if (!isCurrent(sock)) return;
      ctx.logger.warn("Gateway WebSocket error", {
        errorMessage: String(event),
        generation: gen,
        readyState: ws.readyState,
      });
      // An error on a socket that is not established is terminal: handshake
      // failures do not reliably emit a close event, and waiting for one left
      // the gateway hung in CONNECTING for 8+ hours on 2026-07-23. Established
      // sockets keep letting onclose drive recovery (it carries the close code).
      if (ws.readyState !== WebSocket.OPEN) {
        currentSocket = null;
        destroySocket(sock, 4000, "Socket error before established");
        consecutiveFailures++;
        scheduleReconnect("connect-error", policy.nextDelay(false), true);
      }
    };
  }

  connect(gatewayUrl, false);

  const handle: GatewayHandle = {
    close: () => {
      closed = true;
      gatewayReady = false;
      voiceStateUpdateHandlers.clear();
      voiceServerUpdateHandlers.clear();
      gatewayReadyHandlers.clear();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (currentSocket) {
        destroySocket(currentSocket, 1000, "Plugin shutting down");
        currentSocket = null;
      }
    },
  };

  if (enableVoice) {
    handle.voice = {
      // Resolves `currentSocket` at call time and goes through safeSend, so a
      // voice frame is never written to a superseded socket and never to one
      // that is not OPEN. Capturing a socket here is what would reintroduce the
      // unguarded-send and parallel-connection failures fixed in #71.
      sendPayload(payload: GatewaySendPayload): boolean {
        if (closed || permanentlyDown || !currentSocket) return false;
        return safeSend(currentSocket, payload);
      },
      onVoiceStateUpdate(handler: VoiceStateUpdateHandler): () => void {
        voiceStateUpdateHandlers.add(handler);
        return () => voiceStateUpdateHandlers.delete(handler);
      },
      onVoiceServerUpdate(handler: VoiceServerUpdateHandler): () => void {
        voiceServerUpdateHandlers.add(handler);
        return () => voiceServerUpdateHandlers.delete(handler);
      },
      onGatewayReady(handler: GatewayReadyHandler): () => void {
        gatewayReadyHandlers.add(handler);
        // Already past the boundary: deliver it now rather than wait for a next
        // one that a healthy connection has no reason to produce. Deferred by a
        // microtask so subscribing never runs the handler re-entrantly.
        if (gatewayReady) {
          queueMicrotask(() => {
            if (gatewayReady && gatewayReadyHandlers.has(handler)) {
              dispatchVoice(new Set([handler]), undefined, "Gateway ready");
            }
          });
        }
        return () => gatewayReadyHandlers.delete(handler);
      },
    };
  }

  return handle;
}

/**
 * Discord's gateway address for this bot.
 *
 * Uses native fetch, not ctx.http.fetch: the worker opens the gateway outside
 * any host invocation (see rootAsyncScope in worker.ts), and the host denies a
 * call without an invocation while one is in flight — which the configChanged
 * call starting the gateway always is. Through the host this read failed with
 * "Missing or unknown invocation scope" on every start, and the bot never
 * connected.
 */
async function getGatewayUrl(token: string): Promise<string> {
  const response = await fetch(`${DISCORD_API_BASE}/gateway/bot`, {
    headers: { Authorization: `Bot ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Discord answered ${response.status} when asked for the gateway address`);
  }
  const data = (await response.json()) as { url?: unknown };
  if (typeof data.url !== "string" || data.url === "") {
    throw new Error("Discord returned no gateway address");
  }
  return data.url;
}
