export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  jitterRatio?: number;
  random?: () => number;
}

/**
 * Computes exponential backoff with bounded jitter to avoid thundering-herd reconnect loops.
 */
export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const {
    baseDelayMs = 1_000,
    maxDelayMs = 60_000,
    factor = 2,
    jitterRatio = 0.3,
    random = Math.random,
  } = options;

  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(factor, safeAttempt));
  const jitterWindow = exponential * Math.max(0, Math.min(1, jitterRatio));
  const offset = (random() * 2 - 1) * jitterWindow;
  return Math.max(250, Math.round(Math.min(maxDelayMs, exponential + offset)));
}
