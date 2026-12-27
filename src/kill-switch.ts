/**
 * The community bot's kill switch.
 *
 * A moderator stops the bot with `/community stop`. From that moment no
 * message, edit, tag change or anything else that writes to Discord leaves the
 * process (deleting the bot's own posts is still allowed, so a wrong reply can
 * be taken down), and the liaison agents are paused, which cancels their
 * in-flight runs. The block sits in `discordFetch` (src/discord-api.ts), below
 * every feature, so nothing can route around it.
 *
 * It fails closed: until the saved state has been read, or when reading it
 * fails, the bot counts as stopped. Only `/community resume` starts it again.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { DiscordSendGate } from "./discord-api.js";

export type KillSwitchState = "unknown" | "running" | "stopped";

export interface KillSwitchRecord {
  stopped: boolean;
  /** Discord user ID of the moderator who last changed it. */
  by: string;
  at: string;
}

const STATE_KEY = "community_kill_switch";

/** Writes that never post or change anything people read. */
function isAlwaysAllowed(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "DELETE") return true;
  // Registering the bot's own slash commands (so moderators can resume).
  if (verb === "PUT" && /^\/applications\/\d+\/guilds\/\d+\/commands$/.test(path)) return true;
  // Finishing a moderator's own private /community reply.
  return verb === "PATCH" && /^\/webhooks\/\d+\/[A-Za-z0-9_.-]+\/messages\/@original$/.test(path);
}

export class KillSwitch {
  private state: KillSwitchState = "unknown";
  private record: KillSwitchRecord | null = null;

  constructor(
    private readonly now: () => number = Date.now,
  ) {}

  get current(): KillSwitchState {
    return this.state;
  }

  get lastChange(): KillSwitchRecord | null {
    return this.record;
  }

  /** Why nothing may be sent right now, or null when the bot is running. */
  blockReason(): string | null {
    if (this.state === "running") return null;
    if (this.state === "stopped") {
      return "The community bot is stopped by its kill switch (a moderator used /community stop). Nothing was sent to Discord.";
    }
    return "The community bot could not confirm its kill switch is off, so it stays silent. A moderator can run /community resume.";
  }

  /** The gate for `setDiscordSendGate`. */
  readonly gate: DiscordSendGate = (method, path) => (isAlwaysAllowed(method, path) ? null : this.blockReason());

  /** Read the saved state. Any failure leaves the bot stopped. */
  async load(ctx: PluginContext, companyId: string): Promise<KillSwitchState> {
    try {
      const saved = (await ctx.state.get(scope(companyId))) as KillSwitchRecord | null;
      this.record = saved;
      // Never stopped before means running; a moderator has not asked for silence.
      this.state = saved?.stopped ? "stopped" : "running";
    } catch (error) {
      this.state = "unknown";
      ctx.logger.error("Community kill switch: could not read its state; the bot stays silent", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    return this.state;
  }

  /**
   * Refuse every send from this moment, in memory only. For a moderator's
   * `/community stop` that has to wait before it can run (src/host-access.ts):
   * the block must not wait with it. `stop` then saves it and records who.
   */
  halt(): void {
    this.state = "stopped";
  }

  /**
   * Stop sending. Takes effect in memory before anything else, so a send
   * racing this call is refused even while the state is still being saved.
   * Resolves to whether the stop was saved (a restart keeps it).
   */
  async stop(ctx: PluginContext, companyId: string, by: string): Promise<boolean> {
    this.state = "stopped";
    this.record = { stopped: true, by, at: new Date(this.now()).toISOString() };
    try {
      await ctx.state.set(scope(companyId), this.record);
      return true;
    } catch (error) {
      ctx.logger.error("Community kill switch: stopped, but the stop could not be saved", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Start sending again. Saved first: if saving fails, the bot stays stopped. */
  async resume(ctx: PluginContext, companyId: string, by: string): Promise<boolean> {
    const record: KillSwitchRecord = { stopped: false, by, at: new Date(this.now()).toISOString() };
    try {
      await ctx.state.set(scope(companyId), record);
    } catch (error) {
      ctx.logger.error("Community kill switch: could not save the resume; the bot stays stopped", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    this.record = record;
    this.state = "running";
    return true;
  }
}

function scope(companyId: string) {
  return { scopeKind: "company" as const, scopeId: companyId, stateKey: STATE_KEY };
}
