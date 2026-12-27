/**
 * Keeps the plugin's own work from colliding with an agent's tool call on the host.
 *
 * While an agent's tool call is running, the Paperclip host refuses every
 * worker→host call that does not carry that call's invocation id ("Missing or
 * unknown invocation scope", plugin-worker-manager `contextForWorkerMessage`).
 * The plugin's background work deliberately carries none: Discord gateway
 * events, the forum intake's deferred wakes and its start-up catch-up run
 * outside every host invocation. Before this gate, a reporter's reply that
 * arrived while the liaison was inside `reply` was simply lost.
 *
 * Two kinds of work, and the rules between them:
 *
 * - **tool work**: a plugin tool handler (`ctx.tools.register`). It runs inside
 *   the host's invocation for that call.
 * - **background work**: everything the plugin starts itself.
 *
 * 1. Background work never starts while a tool call is in flight or waiting.
 * 2. A tool call waits for background work already in flight to drain, then
 *    runs. Tool calls run alongside each other, and background jobs alongside
 *    each other.
 * 3. Both wait only at the ENTRY of a unit of work, before it takes any
 *    per-thread queue or other lock.
 *
 * A background job caught in flight by a tool call cannot simply stop: its next
 * host call would be refused for as long as the tool call runs. So while any
 * tool call is registered, a background job's host calls run in that tool
 * call's async context and carry its invocation id, which the host admits.
 * Discord calls never go through the host (src/discord-api.ts), so they need no
 * such help. A call that is refused anyway (the tool call's invocation ended
 * between the check and the call, or another invocation is active) is retried
 * with backoff for longer than the host's 30-second tool timeout.
 *
 * Why this cannot deadlock. A wait-for cycle needs every unit in it to wait on
 * another unit of the cycle:
 * - A waiting background job holds nothing (it waits at entry), so nothing
 *   waits on it, and it is never part of a cycle.
 * - A waiting tool call also holds nothing; it waits only for in-flight
 *   background jobs, and at most `drainLimitMs`.
 * - An in-flight background job never waits on a tool call: its host calls ride
 *   a registered tool call's invocation, and its Discord calls go straight to
 *   Discord. It can wait on a per-thread queue held by another in-flight job,
 *   which makes progress for the same reasons. The forum intake never holds one
 *   thread's queue while taking another's, so these waits form no cycle.
 * - A tool call that runs after the drain limit can wait on a per-thread queue
 *   held by an in-flight background job, which (above) makes progress.
 * So every wait ends. tests/host-access.test.ts drives the case the rules exist
 * for: a tool call that needs the thread queue a background job holds.
 */
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type { PluginContext } from "@paperclipai/plugin-sdk";

/** How long a tool call waits for in-flight background work before running anyway. */
export const TOOL_DRAIN_LIMIT_MS = 10_000;
/**
 * How long a tool call's Discord requests may take in total, counted from the
 * tool call's start. The host gives up on a tool call after 30 seconds and the
 * agent then sees a failure, whatever the plugin did afterwards.
 */
export const TOOL_DISCORD_BUDGET_MS = 20_000;
/** How long a background host call refused as outside an invocation is retried. Longer than the host's 30 s tool timeout. */
export const SCOPE_RETRY_LIMIT_MS = 45_000;
const SCOPE_RETRY_FIRST_DELAY_MS = 250;
const SCOPE_RETRY_MAX_DELAY_MS = 4_000;

type Lane = { kind: "tool"; deadlineAt: number } | { kind: "background"; label: string };

interface ToolCall {
  /** The tool handler's async context: host calls made in it carry the tool call's invocation id. */
  readonly scope: AsyncResource;
}

type Logger = Pick<PluginContext["logger"], "warn" | "error">;

export interface HostAccessOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  drainLimitMs?: number;
  scopeRetryLimitMs?: number;
  toolDiscordBudgetMs?: number;
}

/** Whether the host refused a call for being outside (or naming an unknown) invocation. Nothing was done. */
export function isInvocationScopeDenial(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /invocation scope/i.test(message);
}

export class HostAccess {
  private readonly lane = new AsyncLocalStorage<Lane>();
  /**
   * The async context this object was made in. The module's instance is made
   * at load, outside every host invocation, so background work run in it
   * carries no invocation id, whoever started it (a timer set during a tool
   * call would otherwise echo that call's id long after the host retired it).
   */
  private readonly root = new AsyncResource("discord-host-access-root");
  private readonly tools = new Set<ToolCall>();
  private backgroundInFlight = 0;
  /** Tool calls waiting for background work to drain. */
  private drainWaiters: Array<() => void> = [];
  /** Background jobs waiting for every tool call to finish. */
  private toolWaiters: Array<() => void> = [];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly drainLimitMs: number;
  private readonly scopeRetryLimitMs: number;
  private readonly toolDiscordBudgetMs: number;
  /** Where retries are reported; set by `withHostAccess`. */
  logger: Logger | null = null;

  constructor(options: HostAccessOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.drainLimitMs = options.drainLimitMs ?? TOOL_DRAIN_LIMIT_MS;
    this.scopeRetryLimitMs = options.scopeRetryLimitMs ?? SCOPE_RETRY_LIMIT_MS;
    this.toolDiscordBudgetMs = options.toolDiscordBudgetMs ?? TOOL_DISCORD_BUDGET_MS;
  }

  /** Whether background work started now would run at once. */
  admitsBackground(): boolean {
    return this.tools.size === 0;
  }

  /**
   * When the current tool call's Discord requests must be done, or null
   * outside a tool call.
   */
  toolDeadline(): number | null {
    const lane = this.lane.getStore();
    return lane?.kind === "tool" ? lane.deadlineAt : null;
  }

  /** Run a tool handler: after in-flight background work drains, with no new background work starting until it ends. */
  async tool<T>(work: () => Promise<T>): Promise<T> {
    const call: ToolCall = { scope: new AsyncResource("discord-tool-call") };
    const startedAt = this.now();
    this.tools.add(call);
    try {
      if (this.backgroundInFlight > 0) await this.drain();
      return await this.lane.run({ kind: "tool", deadlineAt: startedAt + this.toolDiscordBudgetMs }, work);
    } finally {
      this.tools.delete(call);
      call.scope.emitDestroy();
      if (this.tools.size === 0) {
        const waiting = this.toolWaiters;
        this.toolWaiters = [];
        for (const admit of waiting) admit();
      }
    }
  }

  /** Run plugin-initiated work once no tool call is in flight or waiting, outside every host invocation. */
  background<T>(label: string, work: () => Promise<T>): Promise<T> {
    return this.root.runInAsyncScope(async () => {
      while (this.tools.size > 0) await new Promise<void>((resolve) => this.toolWaiters.push(resolve));
      this.backgroundInFlight += 1;
      try {
        return await this.lane.run({ kind: "background", label }, work);
      } finally {
        this.backgroundInFlight -= 1;
        if (this.backgroundInFlight === 0) {
          const waiting = this.drainWaiters;
          this.drainWaiters = [];
          for (const resume of waiting) resume();
        }
      }
    });
  }

  /**
   * Make one host call. Tool calls and work outside both lanes call straight
   * through. Background work's calls ride a registered tool call's invocation
   * while there is one, and a refusal for being outside an invocation is
   * retried: the host refuses before doing anything, so a retry is safe.
   */
  call<T>(name: string, invoke: () => T): T {
    const lane = this.lane.getStore();
    if (lane?.kind !== "background") return invoke();
    let first: T | PromiseLike<never>;
    try {
      first = this.route(invoke);
    } catch (error) {
      if (!isInvocationScopeDenial(error)) throw error;
      first = Promise.reject(error);
    }
    if (!isPromiseLike(first)) return first;
    return this.retryRefused(name, lane.label, invoke, first) as T;
  }

  private route<T>(invoke: () => T): T {
    let latest: ToolCall | undefined;
    for (const call of this.tools) latest = call;
    return latest ? latest.scope.runInAsyncScope(invoke) : invoke();
  }

  private async retryRefused(name: string, label: string, invoke: () => unknown, first: PromiseLike<unknown>): Promise<unknown> {
    const startedAt = this.now();
    let delay = SCOPE_RETRY_FIRST_DELAY_MS;
    let attempt: PromiseLike<unknown> = first;
    let retries = 0;
    for (;;) {
      try {
        return await attempt;
      } catch (error) {
        if (!isInvocationScopeDenial(error)) throw error;
        const waited = this.now() - startedAt;
        if (waited + delay > this.scopeRetryLimitMs) {
          this.logger?.error(
            `Discord plugin: the host kept refusing ${name} from ${label} as outside an invocation; gave up after ${Math.round(waited / 1000)} s`,
            { call: name, work: label, retries },
          );
          throw error;
        }
        if (retries === 0) {
          this.logger?.warn(`Discord plugin: the host refused ${name} from ${label} while a tool call was running; retrying`, {
            call: name,
            work: label,
          });
        }
        retries += 1;
        await this.sleep(delay);
        delay = Math.min(delay * 2, SCOPE_RETRY_MAX_DELAY_MS);
        attempt = Promise.resolve().then(() => this.route(invoke));
      }
    }
  }

  private drain(): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.drainWaiters = this.drainWaiters.filter((waiter) => waiter !== done);
        resolve();
      };
      const timer = setTimeout(() => {
        this.logger?.warn("Discord plugin: background work was still running when a tool call's wait ran out; the tool call goes ahead", {
          backgroundInFlight: this.backgroundInFlight,
        });
        done();
      }, this.drainLimitMs);
      timer.unref?.();
      this.drainWaiters.push(done);
    });
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/** The worker's one gate. Made at module load, outside every host invocation. */
export const hostAccess = new HostAccess();

/** The host clients whose methods are worker→host calls. Registration and logging stay as they are. */
const HOST_CLIENTS = [
  "config",
  "localFolders",
  "db",
  "http",
  "secrets",
  "activity",
  "state",
  "entities",
  "projects",
  "executionWorkspaces",
  "routines",
  "skills",
  "companies",
  "issues",
  "approvals",
  "agents",
  "goals",
  "access",
  "authorization",
  "metrics",
  "telemetry",
] as const;

/**
 * Route every host call through `access`, and run every tool handler as tool
 * work. Applied once, in setup, so no call site has to remember either.
 */
export function withHostAccess(ctx: PluginContext, access: HostAccess = hostAccess): PluginContext {
  access.logger = ctx.logger;
  const wrapped: Record<string, unknown> = { ...ctx };
  for (const key of HOST_CLIENTS) {
    const client = (ctx as unknown as Record<string, unknown>)[key];
    if (client && typeof client === "object") wrapped[key] = wrapClient(client, key, access);
  }
  const tools = ctx.tools;
  wrapped.tools = {
    ...tools,
    register: ((name: string, declaration: unknown, handler: (...args: unknown[]) => Promise<unknown>) =>
      (tools.register as (...args: unknown[]) => unknown)(name, declaration, (...args: unknown[]) =>
        access.tool(() => handler(...args)),
      )) as PluginContext["tools"]["register"],
  };
  return wrapped as unknown as PluginContext;
}

function wrapClient(client: object, path: string, access: HostAccess): object {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string") return value;
      if (typeof value === "function") {
        return (...args: unknown[]) => access.call(`${path}.${prop}`, () => value.apply(target, args));
      }
      if (value && typeof value === "object") return wrapClient(value, `${path}.${prop}`, access);
      return value;
    },
  });
}
