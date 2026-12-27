import { hostAccess } from "./host-access.js";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  /** The longest wait a `Retry-After` header may ask for. */
  maxRetryAfterMs?: number;
  /**
   * No retry starts whose wait would end after this time (epoch ms): the last
   * error is thrown instead. Defaults to the running tool call's Discord
   * deadline (src/host-access.ts), so a rate-limited tool call answers before
   * the host gives up on it.
   */
  deadlineAt?: number | null;
}

/**
 * A `Retry-After` longer than this is not waited out in full: Discord's global
 * limit can ask for minutes, and nothing waiting here should hold a thread's
 * queue or a tool call that long.
 */
export const MAX_RETRY_AFTER_MS = 10_000;

interface RetryableError {
  status?: number;
  headers?: { get(name: string): string | null };
}

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503]);

function isRetryable(error: unknown): { retryable: boolean; retryAfterMs?: number } {
  if (error && typeof error === "object" && "status" in error) {
    const e = error as RetryableError;
    if (e.status && RETRYABLE_STATUS_CODES.has(e.status)) {
      let retryAfterMs: number | undefined;
      if (e.status === 429 && e.headers) {
        const retryAfter = e.headers.get("Retry-After");
        if (retryAfter) {
          const seconds = parseFloat(retryAfter);
          if (!isNaN(seconds)) retryAfterMs = seconds * 1000;
        }
      }
      return { retryable: true, retryAfterMs };
    }
  }
  return { retryable: false };
}

/**
 * Throw a retryable error if the response has a status code that withRetry
 * can retry (429, 500, 502, 503).  Native fetch resolves on non-OK responses
 * rather than throwing, so callers inside a withRetry callback should call
 * this to enable status-code-based retry.
 */
export function throwOnRetryableStatus(resp: Response): void {
  if (RETRYABLE_STATUS_CODES.has(resp.status)) {
    const err = new Error(`HTTP ${resp.status}`) as Error & RetryableError;
    err.status = resp.status;
    err.headers = resp.headers;
    throw err;
  }
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  const deadlineAt = opts.deadlineAt === undefined ? hostAccess.toolDeadline() : opts.deadlineAt;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (attempt >= maxRetries) break;

      const { retryable, retryAfterMs } = isRetryable(error);
      if (!retryable) throw error;

      const delay =
        retryAfterMs === undefined ? baseDelayMs * Math.pow(2, attempt) : Math.min(retryAfterMs, maxRetryAfterMs);
      if (deadlineAt !== null && Date.now() + delay > deadlineAt) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}
