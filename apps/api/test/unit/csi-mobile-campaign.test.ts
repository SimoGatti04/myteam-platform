import assert from "node:assert/strict";
import { test } from "node:test";
import { csiMobileCampaignAllowsDiscovery, parseCsiMobileCampaignPolicy } from "../../src/platform/csi-mobile-campaign.js";

const now = new Date("2026-11-22T12:00:00.000Z");
const validCampaign = {
  enabled: true,
  campaignId: "mapi-b1-nov22",
  scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" },
  operations: ["discover", "snapshot"],
  expiresAt: "2030-11-22T13:00:00.000Z",
  maxAttempts: 8,
  automaticSync: false,
};

test("CSI mobile campaign accepts only a live, scoped, bounded manual policy", () => {
  assert.deepEqual(parseCsiMobileCampaignPolicy(JSON.stringify(validCampaign), now), validCampaign);
  assert.equal(parseCsiMobileCampaignPolicy(undefined, now), undefined);
  assert.equal(parseCsiMobileCampaignPolicy("", now), undefined);
});

test("CSI mobile campaign fails closed on malformed, expired, unbounded or broadened policy", () => {
  const invalid = [
    "not-json",
    JSON.stringify({ ...validCampaign, automaticSync: true }),
    JSON.stringify({ ...validCampaign, enabled: false }),
    JSON.stringify({ ...validCampaign, maxAttempts: 9 }),
    JSON.stringify({ ...validCampaign, operations: ["discover", "web-html"] }),
    JSON.stringify({ ...validCampaign, operations: ["snapshot", "snapshot"] }),
    JSON.stringify({ ...validCampaign, expiresAt: "2026-11-22T12:00:00.000Z" }),
    JSON.stringify({ ...validCampaign, expiresAt: "2026-11-22" }),
    JSON.stringify({ ...validCampaign, scope: { ...validCampaign.scope, groupCode: " G1" } }),
    JSON.stringify({ ...validCampaign, scope: { ...validCampaign.scope, extra: "other" } }),
    JSON.stringify({ ...validCampaign, extra: "ignored" }),
  ];
  for (const candidate of invalid) assert.equal(parseCsiMobileCampaignPolicy(candidate, now), undefined, candidate);
});

test("CSI discovery campaign rejects incomplete or out-of-order ancestry", () => {
  const policy = parseCsiMobileCampaignPolicy(JSON.stringify(validCampaign), now);
  assert.ok(policy);
  const committee = { comitato: "MI" };
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, committee, now), true);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, campionato: "L1" }, now), false);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, girone: "G1" }, now), false);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, gruppo: "F5", girone: "G1" }, now), false);
});
