// Unit tests for the pure functions (no Redis or MongoDB needed).   Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

import { checkCustomCode, checkOriginalUrl } from "../src/services/url-service/validation.js";
import { countClicks } from "../src/services/analytics-worker/countClicks.js";
import { parseClick, parseLink } from "../src/services/analytics-worker/messages.js";
import { daysInRange } from "../src/services/analytics-api/dateRanges.js";
import { CircuitBreaker, CircuitOpenError } from "../src/shared/circuitBreaker.js";

test("checkOriginalUrl accepts http(s) and rejects everything else", () => {
  assert.equal(checkOriginalUrl("https://example.com/a?b=1"), null);
  assert.equal(checkOriginalUrl("http://localhost:3000"), null);
  assert.match(checkOriginalUrl(""), /required/);
  assert.match(checkOriginalUrl("not a url"), /Invalid/);
  assert.match(checkOriginalUrl("javascript:alert(1)"), /http/);
  assert.match(checkOriginalUrl("https://x.com/" + "a".repeat(3000)), /too long/);
});

test("checkCustomCode enforces format and reserved words", () => {
  assert.equal(checkCustomCode(undefined), null);
  assert.equal(checkCustomCode(""), null);
  assert.equal(checkCustomCode("my-blog_2"), null);
  assert.match(checkCustomCode("ab"), /3-30/);
  assert.match(checkCustomCode("has space"), /3-30/);
  assert.match(checkCustomCode("Analytics"), /reserved/);
});

test("countClicks groups clicks by link+hour and by day+link", () => {
  const t = Date.UTC(2026, 10, 30, 14, 5); // 30 Nov 2026 14:05 UTC
  const { hourly, daily } = countClicks([
    { shortCode: "aB3", ts: t },
    { shortCode: "aB3", ts: t + 60_000 },
    { shortCode: "aB3", ts: t + 60 * 60_000 }, // next hour
    { shortCode: "xY9", ts: t },
  ]);

  assert.deepEqual(
    hourly.map((h) => [h.shortCode, h.hour.toISOString(), h.clicks]),
    [
      ["aB3", "2026-11-30T14:00:00.000Z", 2],
      ["aB3", "2026-11-30T15:00:00.000Z", 1],
      ["xY9", "2026-11-30T14:00:00.000Z", 1],
    ],
  );
  assert.deepEqual(daily, [
    { day: "2026-11-30", shortCode: "aB3", clicks: 3 },
    { day: "2026-11-30", shortCode: "xY9", clicks: 1 },
  ]);
});

test("parse functions reject broken messages", () => {
  assert.deepEqual(parseClick({ shortCode: "aB3", ts: "100" }), { shortCode: "aB3", ts: 100 });
  assert.equal(parseClick({ shortCode: "aB3", ts: "soon" }), null);
  assert.equal(parseClick({ ts: "100" }), null);
  assert.ok(parseLink({ shortCode: "a", originalUrl: "https://x", createdAt: "2026-11-30T00:00:00Z" }));
  assert.equal(parseLink({ shortCode: "a", originalUrl: "https://x", createdAt: "yesterday" }), null);
});

test("daysInRange returns UTC days for today, week and month", () => {
  const sunday = new Date(Date.UTC(2026, 10, 29, 12)); // Sunday 29 Nov 2026
  assert.deepEqual(daysInRange("today", sunday), ["2026-11-29"]);
  assert.deepEqual(daysInRange("week", sunday), [
    "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29",
  ]);
  assert.equal(daysInRange("month", sunday).length, 29);
  assert.equal(daysInRange("month", sunday)[0], "2026-11-01");
  assert.equal(daysInRange("year", sunday), null);
});

test("circuit breaker opens after repeated failures and recovers", async () => {
  const breaker = new CircuitBreaker({ name: "test", failureThreshold: 2, resetAfterMs: 50, timeoutMs: 100 });
  const fail = () => Promise.reject(new Error("db down"));

  await assert.rejects(breaker.call(fail), /db down/);
  await assert.rejects(breaker.call(fail), /db down/);
  assert.equal(breaker.state, "OPEN");

  // While open, calls are rejected immediately without running the function
  let ran = false;
  await assert.rejects(breaker.call(async () => (ran = true)), CircuitOpenError);
  assert.equal(ran, false);

  // After the wait, one test call is allowed; success closes the circuit
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await breaker.call(async () => "ok"), "ok");
  assert.equal(breaker.state, "CLOSED");
});

test("circuit breaker treats slow calls as failures", async () => {
  const breaker = new CircuitBreaker({ name: "slow", failureThreshold: 1, timeoutMs: 20 });
  await assert.rejects(breaker.call(() => new Promise((r) => setTimeout(r, 100))), /timed out/);
  assert.equal(breaker.state, "OPEN");
});
