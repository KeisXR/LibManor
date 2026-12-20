import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const policy = require("../extension/request-policy.js");

test("Retry-After respects seconds, HTTP dates and invalid values", () => {
  assert.equal(policy.retryAfterMs("120"), 120000);
  assert.equal(policy.retryAfterMs("0"), 0);
  assert.equal(policy.retryAfterMs("1.5"), 1500);
  assert.equal(policy.retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T07:27:00Z")), 60000);
  assert.equal(policy.retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T07:29:00Z")), 0);
  assert.equal(policy.retryAfterMs(null), null);
  assert.equal(policy.retryAfterMs("-1"), null);
  assert.equal(policy.retryAfterMs("invalid"), null);
});

test("Retry-After rejects signed, exponent, ISO and non-GMT values", () => {
  for (const value of ["-120", "+5", "1e3", " - 1", "2015-10-21T07:28:00Z", "Wed, 21 Oct 2015 07:28:00", "Wed, 21 Oct 2015 07:28:00 +0900"]) {
    assert.equal(policy.retryAfterMs(value), null, value);
  }
  assert.equal(policy.retryAfterMs("2015"), 2015000);
  const now = Date.parse("2015-10-21T07:27:30Z");
  assert.equal(policy.retryAfterMs("  Wed, 21 Oct 2015 07:28:00 GMT  ", now), 30000);
  assert.equal(policy.retryAfterMs("Wednesday, 21-Oct-15 07:28:00 GMT", now), 30000);
});

test("allowed intervals are normalized and legacy/unsupported values migrate to normal (1000ms)", () => {
  assert.deepEqual(policy.ALLOWED_INTERVALS_MS, [1000, 750]);
  assert.equal(policy.DEFAULT_INTERVAL_MS, 1000);
  assert.equal(policy.FAST_INTERVAL_MS, 750);
  for (const ms of policy.ALLOWED_INTERVALS_MS) assert.equal(policy.normalizeIntervalMs(ms), ms);
  assert.equal(policy.normalizeIntervalMs("750"), 750);
  assert.equal(policy.normalizeIntervalMs(500), 1000);
  assert.equal(policy.normalizeIntervalMs("500"), 1000);
  assert.equal(policy.normalizeIntervalMs(250), 1000);
  assert.equal(policy.normalizeIntervalMs("250"), 1000);
  assert.equal(policy.normalizeIntervalMs(undefined), 1000);
  assert.equal(policy.normalizeIntervalMs(null), 1000);
  assert.equal(policy.normalizeIntervalMs(0), 1000);
  assert.equal(policy.normalizeIntervalMs(1), 1000);
  assert.equal(policy.normalizeIntervalMs("999"), 1000);
  assert.equal(policy.normalizeIntervalMs("invalid"), 1000);
});

test("request pacer enforces a minimum gap for both normal (1000ms) and fast (750ms) modes", async () => {
  for (const expected of [1000, 750]) {
    let now = 5000;
    const waited = [];
    const pace = policy.createPacer(expected, () => now, async (ms) => {
      waited.push(ms);
      now += ms;
    });
    await pace();
    await pace();
    await pace();
    assert.deepEqual(waited, [expected, expected]);
    now += 5000;
    await pace();
    assert.deepEqual(waited, [expected, expected]);
  }
});

test("only rate limiting and temporary unavailability trigger backoff", () => {
  assert.equal(policy.isThrottled(429), true);
  assert.equal(policy.isThrottled(503), true);
  assert.equal(policy.isThrottled(403), false);
  assert.equal(policy.isThrottled(404), false);
  assert.equal(policy.canUseJsonFallback(401), false);
  assert.equal(policy.canUseJsonFallback(403), false);
  assert.equal(policy.canUseJsonFallback(404), true);
  assert.equal(policy.canUseJsonFallback(200), true);
  assert.equal(policy.DEFAULT_INTERVAL_MS >= 1000, true);
  assert.equal(policy.MAX_RETRY_MS > policy.DEFAULT_RETRY_MS, true);
});
