/**
 * Tests for the retry policy. Run with:  node --test
 *
 * The base case: a 22-minute meeting that ended on 2026-03-04 at 15:10 UTC,
 * with the transcript ready, and Claude hanging because the laptop went to
 * sleep.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { KIND, backoffAfterFailure, recordFailure, retryStatus } from "../lib/retries.mjs";

const KEY = "wispr:0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const END = Date.parse("2026-03-04T15:10:00Z");
const H = 3_600_000;
const MIN = 60_000;
const entry = { key: KEY, endedAt: new Date(END).toISOString() };

test("in progress: neither attempted nor expired", () => {
  const v = retryStatus(entry, undefined, { now: END - 5 * MIN });
  assert.deepEqual(v, { attempt: false, expired: false, reason: "still in progress" });
});

test("no failures: attempted until 24 h, then abandoned", () => {
  assert.equal(retryStatus(entry, undefined, { now: END + 23 * H }).attempt, true);
  const v = retryStatus(entry, undefined, { now: END + 25 * H });
  assert.equal(v.expired, true);
  assert.match(v.reason, /no transcript after 24 h/);
});

test("transcript not ready: follows the 24 h window", () => {
  const failed = {};
  recordFailure(failed, KEY, "transcript-not-ready", KIND.TRANSCRIPT, { now: END + 10 * MIN });
  assert.equal(retryStatus(entry, failed[KEY], { now: END + 20 * MIN }).attempt, true);
  assert.equal(retryStatus(entry, failed[KEY], { now: END + 25 * H }).expired, true);
});

test("Claude failure: not abandoned at 25 h", () => {
  const failed = {};
  recordFailure(failed, KEY, "transcript-not-ready", KIND.TRANSCRIPT, { now: END + 5 * MIN });
  recordFailure(failed, KEY, "Timeout (1800000ms) waiting for Claude", KIND.PROCESS, { now: END + 24 * H });
  const v = retryStatus(entry, failed[KEY], { now: END + 25 * H });
  assert.equal(v.expired, false);
  assert.equal(v.attempt, true);
});

test("Claude failure: abandoned only after 7 days, with the real reason", () => {
  const failed = {};
  recordFailure(failed, KEY, "Timeout (1800000ms) waiting for Claude", KIND.PROCESS, { now: END + 1 * H });
  const v = retryStatus(entry, failed[KEY], { now: END + 7 * 24 * H + 1 * MIN });
  assert.equal(v.expired, true);
  assert.match(v.reason, /still failing after 7 days/);
  assert.doesNotMatch(v.reason, /no transcript/);
  assert.equal(failed[KEY].reason, "Timeout (1800000ms) waiting for Claude");
});

test("exponential backoff: 15, 30, 60, 120, 240 and a 360 min cap", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 10].map((n) => backoffAfterFailure(n)), [15, 30, 60, 120, 240, 360, 360]);
});

test("Claude failure: waits out the backoff before calling again", () => {
  const failed = {};
  const t0 = END + 1 * H;
  for (let i = 0; i < 3; i++) recordFailure(failed, KEY, "Timeout", KIND.PROCESS, { now: t0 });
  // Third failure → 60 min wait.
  const before = retryStatus(entry, failed[KEY], { now: t0 + 59 * MIN });
  assert.equal(before.attempt, false);
  assert.equal(before.expired, false);
  assert.match(before.reason, /waiting until/);
  assert.equal(retryStatus(entry, failed[KEY], { now: t0 + 61 * MIN }).attempt, true);
});

test("processAttempts doesn't count transcript-not-ready rounds", () => {
  const failed = {};
  for (let i = 0; i < 40; i++) recordFailure(failed, KEY, "transcript-not-ready", KIND.TRANSCRIPT);
  recordFailure(failed, KEY, "Timeout", KIND.PROCESS);
  assert.equal(failed[KEY].attempts, 41);
  assert.equal(failed[KEY].processAttempts, 1);
});

test("old state without `kind`: behaves like the transcript window (24 h)", () => {
  const old = { attempts: 4, reason: "Timeout", at: new Date(END + 1 * H).toISOString() };
  assert.equal(retryStatus(entry, old, { now: END + 25 * H }).expired, true);
});

test("no end time: counts from when it was first seen", () => {
  const noEnd = { key: KEY, firstSeen: new Date(END).toISOString() };
  assert.equal(retryStatus(noEnd, undefined, { now: END + 23 * H }).attempt, true);
  assert.equal(retryStatus(noEnd, undefined, { now: END + 25 * H }).expired, true);
});

test("unknown kind: throws instead of failing silently", () => {
  assert.throws(() => recordFailure({}, KEY, "x", "other"), /unknown failure kind/);
});
