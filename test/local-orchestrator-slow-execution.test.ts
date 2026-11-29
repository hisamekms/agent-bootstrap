import assert from "node:assert/strict";
import { test } from "node:test";
import {
  slowExecution,
  slowSampleWindowMs,
} from "../src/local-orchestrator/slow-execution.ts";

const minute = 60_000;
const now = Date.parse("2026-11-29T00:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const sample = (duration: number, finish = now - minute) => ({
  startedAt: iso(finish - duration),
  finishedAt: iso(finish),
});

test("execution baseline needs five valid samples and rounds odd and even medians", () => {
  const durations = [5, 1, 0, 2, 10];
  const samples = durations.map((duration) => sample(duration));
  assert.equal(
    slowExecution(samples.slice(0, 4), 20 * minute, null, now),
    null,
  );
  assert.equal(slowExecution(samples, 20 * minute, null, now)?.typicalMs, 2);
  assert.equal(
    slowExecution([...samples, sample(3)], 20 * minute, null, now)?.typicalMs,
    3,
  );
});

test("execution baseline takes the newest 20 valid samples in the last 30 days", () => {
  const cutoff = now - slowSampleWindowMs;
  const invalid = [
    sample(0, cutoff - 1),
    sample(0, now + 1),
    sample(-1),
    { startedAt: null, finishedAt: iso(now) },
    { startedAt: iso(now), finishedAt: null },
    { startedAt: "invalid", finishedAt: iso(now) },
    { startedAt: iso(now), finishedAt: "invalid" },
  ];
  const recent = Array.from({ length: 19 }, () => sample(minute));
  assert.equal(
    slowExecution([...invalid, ...recent.slice(0, 4)], 20 * minute, null, now),
    null,
  );
  assert.equal(
    slowExecution(
      [...invalid, ...recent.slice(0, 4), sample(minute, cutoff)],
      20 * minute,
      null,
      now,
    )?.typicalMs,
    minute,
  );
  const older = Array.from({ length: 25 }, () => sample(0, cutoff));
  assert.equal(
    slowExecution([...invalid, ...recent, ...older], 20 * minute, null, now)
      ?.typicalMs,
    minute,
  );
});

test("longer-than-usual requires strictly exceeding the higher baseline threshold", () => {
  for (const [typical, threshold] of [
    [2, 12],
    [15, 30],
  ] as const) {
    const samples = Array.from({ length: 5 }, () => sample(typical * minute));
    assert.equal(slowExecution(samples, threshold * minute, null, now), null);
    const elapsedMs = threshold * minute + 1;
    assert.deepEqual(slowExecution(samples, elapsedMs, null, now), {
      elapsedMs,
      typicalMs: typical * minute,
      reason: "longer-than-usual",
    });
  }
});

test("near-timeout is strict and the first threshold crossed wins", () => {
  assert.equal(slowExecution([], 800, 1000, now), null);
  assert.equal(slowExecution([], 801, null, now), null);
  assert.deepEqual(slowExecution([], 801, 1000, now), {
    elapsedMs: 801,
    typicalMs: null,
    reason: "near-timeout",
  });
  const samples = Array.from({ length: 5 }, () => sample(10 * minute));
  for (const [timeout, reason] of [
    [20, "near-timeout"],
    [25, "longer-than-usual"],
    [30, "longer-than-usual"],
  ] as const) {
    assert.deepEqual(
      slowExecution(samples, 40 * minute, timeout * minute, now),
      {
        elapsedMs: 40 * minute,
        typicalMs: 10 * minute,
        reason,
      },
    );
  }
});

test("near-timeout uses the command clock and the earlier threshold on the execution clock", () => {
  const samples = Array.from({ length: 5 }, () => sample(10 * minute));
  // Usual threshold: 20 minutes. Timeout threshold: 8 minutes of command time.
  const timeout = 10 * minute;
  assert.equal(slowExecution([], 9 * minute, timeout, now, 7 * minute), null);
  assert.deepEqual(slowExecution([], 9 * minute, timeout, now, 9 * minute), {
    elapsedMs: 9 * minute,
    typicalMs: null,
    reason: "near-timeout",
  });
  // The command started 12 minutes late, so 8 command minutes is 20 minutes in.
  assert.equal(
    slowExecution(samples, 20 * minute, timeout, now, 8 * minute),
    null,
  );
  assert.equal(
    slowExecution(samples, 20 * minute + 1, timeout, now, 8 * minute + 1)
      ?.reason,
    "longer-than-usual",
  );
  assert.equal(
    slowExecution(samples, 20 * minute + 1, timeout, now, 8 * minute + 2)
      ?.reason,
    "near-timeout",
  );
});
