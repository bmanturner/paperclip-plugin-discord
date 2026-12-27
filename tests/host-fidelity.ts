import { AsyncLocalStorage } from "node:async_hooks";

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

/**
 * The host's invocation-scope rule, for the fake hosts in these tests.
 *
 * While an agent's tool call is running, the Paperclip host refuses every
 * worker→host call that does not carry that call's invocation id, and one that
 * carries the id of a call that already ended ("Missing or unknown invocation
 * scope", server plugin-worker-manager `contextForWorkerMessage`). The plugin
 * SDK stamps the id from the async context the call is made in, as
 * `toolCall` does here. A harness without this rule lets a gateway event
 * write state in the middle of a tool call, which the real host never allows.
 */
export function fakeInvocationHost() {
  const invocation = new AsyncLocalStorage<string>();
  const active = new Set<string>();
  /** Host calls refused, by client path (`state.set`, `issues.create`...). */
  const refused: string[] = [];
  let seq = 0;

  function admit(name: string): void {
    const id = invocation.getStore();
    if (id ? active.has(id) : active.size === 0) return;
    refused.push(name);
    throw new Error("Missing or unknown invocation scope");
  }

  function wrap<T extends object>(client: T, path: string): T {
    return new Proxy(client, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof prop !== "string") return value;
        const name = path ? `${path}.${prop}` : prop;
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            admit(name);
            return value.apply(target, args);
          };
        }
        if (value && typeof value === "object" && !(path === "" && prop === "logger")) return wrap(value, name);
        return value;
      },
    });
  }

  return {
    refused,
    /** A ctx whose host clients (everything but the logger) follow the rule. */
    scope<T extends object>(ctx: T): T {
      return wrap(ctx, "");
    },
    /** Run `work` as an agent's tool call: its own host calls carry its id; everyone else's are refused until it ends. */
    async toolCall<T>(work: () => Promise<T>): Promise<T> {
      const id = `invocation-${++seq}`;
      active.add(id);
      try {
        return await invocation.run(id, work);
      } finally {
        active.delete(id);
      }
    },
    /** Hold an agent's tool call open with nothing running in it. Returns its end. */
    holdToolCall(): () => void {
      const id = `invocation-${++seq}`;
      active.add(id);
      return () => active.delete(id);
    },
  };
}
