/**
 * Retry policy for a pending meeting.
 *
 * A meeting can fail for two very different reasons, and each one calls for
 * a different kind of patience:
 *
 *   - TRANSCRIPT: the source doesn't have the transcript yet. That's normal
 *     for the first few hours and it's retried on every run, but if it still
 *     hasn't shown up after 24 h, it won't: the meeting is abandoned.
 *   - PROCESS: the transcript was there (or the source didn't even respond)
 *     and what failed was our side: Claude not answering, a response that
 *     doesn't parse, an MCP server that's down. Waiting for the source won't
 *     fix that; retrying will. If it fell into the same 24 h window, the
 *     meeting would be abandoned with the reason "no transcript", which would
 *     be false.
 *
 * Typical case: a laptop that sleeps right after sending the prompt makes
 * Claude time out twice; the transcript was there all along.
 *
 * PROCESS failures are retried with exponential backoff, so one that always
 * fails the same way isn't paid for 96 times a day.
 *
 * Pure functions: state comes in as a parameter and so does the time, so the
 * tests don't depend on the clock.
 */

export const KIND = Object.freeze({
  TRANSCRIPT: "transcript",
  PROCESS: "process",
});

export const DEFAULTS = Object.freeze({
  // From the end of the meeting, how long to wait for the source to transcribe it.
  retryHours: 24,
  // From the end of the meeting, how long to keep retrying a failure on our side.
  processRetryHours: 7 * 24,
  // Wait between PROCESS retries: 15 min, 30, 1 h, 2 h, 4 h and then 6 h.
  // That's about 30 attempts in 7 days instead of ~670.
  backoffBaseMin: 15,
  backoffMaxMin: 6 * 60,
});

/**
 * Records a failure in `failed` (state.failed) and returns the total number
 * of attempts.
 *
 * `processAttempts` is counted separately because `attempts` includes the
 * "Wispr is still processing it" rounds, which can number in the dozens and
 * say nothing about how long to wait before calling Claude again.
 */
export function recordFailure(failed, key, reason, kind, { now = Date.now() } = {}) {
  if (!Object.values(KIND).includes(kind)) throw new Error(`unknown failure kind: ${kind}`);
  const previous = failed[key] ?? {};
  const attempts = (previous.attempts ?? 0) + 1;
  const processAttempts = (previous.processAttempts ?? 0) + (kind === KIND.PROCESS ? 1 : 0);
  failed[key] = {
    attempts,
    ...(processAttempts ? { processAttempts } : {}),
    kind,
    reason: String(reason).slice(0, 300),
    at: new Date(now).toISOString(),
  };
  return attempts;
}

/** Minutes to wait after the nth PROCESS failure (n ≥ 1). */
export function backoffAfterFailure(n, options = {}) {
  const { backoffBaseMin, backoffMaxMin } = { ...DEFAULTS, ...options };
  if (n < 1) return 0;
  return Math.min(backoffBaseMin * 2 ** (n - 1), backoffMaxMin);
}

/**
 * Whether a pending meeting deserves an attempt in this run.
 *
 * The clock runs from when the meeting **ended**, not from when it was first
 * seen: otherwise attempts get spent mid-call and an hour-long meeting is
 * doomed from the start. Without an end time (Fathom doesn't always provide
 * one) it counts from when it was first seen.
 *
 * Which window applies is decided by the **last** failure: a meeting that
 * waited 3 h for its transcript and then failed in Claude is already in
 * PROCESS territory.
 *
 * @returns {{ attempt: boolean, expired: boolean, reason: string }}
 */
export function retryStatus(entry, failure, options = {}) {
  const { now = Date.now(), ...rest } = options;
  const cfg = { ...DEFAULTS, ...rest };
  const end = entry.endedAt ? new Date(entry.endedAt).getTime() : null;

  if (end && end > now) return { attempt: false, expired: false, reason: "still in progress" };

  const since = end ?? new Date(entry.firstSeen ?? now).getTime();
  const elapsedH = (now - since) / 3_600_000;

  if (failure?.kind === KIND.PROCESS) {
    if (elapsedH > cfg.processRetryHours) {
      const days = Math.round(cfg.processRetryHours / 24);
      return {
        attempt: false,
        expired: true,
        reason: `still failing after ${days} days (${failure.processAttempts ?? "?"} processing attempt(s))`,
      };
    }
    const n = failure.processAttempts ?? 1;
    const nextAt = new Date(failure.at).getTime() + backoffAfterFailure(n, cfg) * 60_000;
    if (now < nextAt) {
      const time = new Date(nextAt).toISOString().slice(11, 16);
      return { attempt: false, expired: false, reason: `failed ${n} time(s) while processing; waiting until ${time} UTC` };
    }
    return { attempt: true, expired: false, reason: "" };
  }

  const expired = elapsedH > cfg.retryHours;
  return { attempt: !expired, expired, reason: expired ? `no transcript after ${cfg.retryHours} h` : "" };
}
