import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeCsiMobileRef } from "@myteam/integrations";
import {
  csiMobileCampaignAllowsBindingSnapshot,
  csiMobileCampaignAllowsDiscovery,
  parseCsiMobileCampaignPolicy,
} from "../../src/platform/csi-mobile-campaign.js";

const now = new Date("2026-11-22T12:00:00.000Z");
const validCampaign = {
  enabled: true,
  campaignId: "mapi-b1-nov22",
  scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" },
  operations: ["discover", "snapshot"],
  expiresAt: "2030-11-22T13:00:00.000Z",
  automaticSync: false,
};

test("CSI mobile campaign accepts only a live, scoped manual policy", () => {
  assert.deepEqual(parseCsiMobileCampaignPolicy(JSON.stringify(validCampaign), now), validCampaign);
  assert.equal(parseCsiMobileCampaignPolicy(JSON.stringify({ ...validCampaign, automaticSync: true }), now)?.automaticSync, true);
  assert.equal(parseCsiMobileCampaignPolicy(undefined, now), undefined);
  assert.equal(parseCsiMobileCampaignPolicy("", now), undefined);
});

test("CSI mobile campaign fails closed on malformed, expired or broadened policy", () => {
  const invalid = [
    "not-json",
    JSON.stringify({ ...validCampaign, enabled: false }),
    JSON.stringify({ ...validCampaign, maxAttempts: 8 }),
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

test("automatic CSI snapshots are limited to the exact active campaign group", () => {
  const policy = parseCsiMobileCampaignPolicy(JSON.stringify({ ...validCampaign, automaticSync: true }), now);
  assert.ok(policy);
  const groupRef = encodeCsiMobileRef({
    kind: "group",
    code: "G1",
    parent: {
      kind: "competition",
      code: "L1",
      parent: { kind: "sport", code: "F5", parent: { kind: "committee", code: "MI" } },
    },
  });
  const sourceRef = { ref: groupRef };
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-mobile", sourceRef, now), true);
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-web-html", sourceRef, now), false);

  const wrongGroup = encodeCsiMobileRef({
    kind: "group",
    code: "G2",
    parent: {
      kind: "competition",
      code: "L1",
      parent: { kind: "sport", code: "F5", parent: { kind: "committee", code: "MI" } },
    },
  });
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-mobile", { ref: wrongGroup }, now), false);
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-mobile", sourceRef, new Date("2031-01-01T00:00:00.000Z")), false);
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
