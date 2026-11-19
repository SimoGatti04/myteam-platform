/**
 * Campaign policy: offline by default, no invented cadence, stop on first signal.
 *
 * Pure unit tests — no network, no fixtures.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDiscoveryCampaignPolicy } from "../src/csi/campaign-policy.js";
import { isIntegrationError } from "../src/errors.js";

const invalid = (error: unknown) => isIntegrationError(error) && error.code === "configuration_invalid";

test("a run that did not ask for the network is offline with a zero budget", () => {
  const policy = resolveDiscoveryCampaignPolicy({ live: false });
  assert.equal(policy.mode, "offline");
  assert.equal(policy.maxRequests, 0);
  assert.equal(policy.requestsPerMinute, 0);
  assert.equal(policy.stopOnFirstSignal, true);
});

test("a live run must state its own budget: there is no default to inherit", () => {
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true }), invalid);
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true, requestsPerMinute: 2 }), invalid);
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 0, requestsPerMinute: 2 }), invalid);
});

test("a live run must state its own rate: no cadence is baked into the module", () => {
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 10 }), invalid);
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 10, requestsPerMinute: 0 }), invalid);
  // Two different explicit cadences are simply accepted as given: the choice is
  // the operator's, the module only refuses to invent one.
  assert.equal(resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 5, requestsPerMinute: 1 }).requestsPerMinute, 1);
  assert.equal(resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 50, requestsPerMinute: 4 }).requestsPerMinute, 4);
  assert.throws(() => resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 5, requestsPerMinute: 31 }), invalid);
});

test("the stop-on-first-signal rule is not configurable", () => {
  const live = resolveDiscoveryCampaignPolicy({ live: true, maxRequests: 1, requestsPerMinute: 1 });
  assert.equal(live.stopOnFirstSignal, true);
});
