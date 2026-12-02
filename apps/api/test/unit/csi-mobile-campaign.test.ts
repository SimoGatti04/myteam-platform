import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeCsiMobileRef } from "@myteam/integrations";
import {
  csiMobileCampaignAllowsBindingSnapshot,
  csiMobileCampaignAllowsDiscovery,
  parseCsiMobileCampaignPolicy,
} from "../../src/platform/csi-mobile-campaign.js";

const validCampaign = {
  enabled: true,
  campaignId: "mapi-b1-nov22",
  scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" },
  operations: ["discover", "snapshot"],
  automaticSync: false,
};

test("CSI mobile campaign accepts a scoped policy without an expiry", () => {
  assert.deepEqual(parseCsiMobileCampaignPolicy(JSON.stringify(validCampaign)), validCampaign);
  assert.equal(parseCsiMobileCampaignPolicy(JSON.stringify({ ...validCampaign, automaticSync: true }))?.automaticSync, true);
  assert.deepEqual(parseCsiMobileCampaignPolicy(JSON.stringify({ ...validCampaign, expiresAt: "2020-01-01T00:00:00.000Z" })), validCampaign);
  assert.equal(parseCsiMobileCampaignPolicy(undefined), undefined);
  assert.equal(parseCsiMobileCampaignPolicy(""), undefined);
});

test("CSI mobile campaign fails closed on malformed, disabled or broadened policy", () => {
  const invalid = [
    "not-json",
    JSON.stringify({ ...validCampaign, enabled: false }),
    JSON.stringify({ ...validCampaign, maxAttempts: 8 }),
    JSON.stringify({ ...validCampaign, operations: ["discover", "web-html"] }),
    JSON.stringify({ ...validCampaign, operations: ["snapshot", "snapshot"] }),
    JSON.stringify({ ...validCampaign, expiresAt: "2026-11-22" }),
    JSON.stringify({ ...validCampaign, scope: { ...validCampaign.scope, groupCode: " G1" } }),
    JSON.stringify({ ...validCampaign, scope: { ...validCampaign.scope, extra: "other" } }),
    JSON.stringify({ ...validCampaign, extra: "ignored" }),
  ];
  for (const candidate of invalid) assert.equal(parseCsiMobileCampaignPolicy(candidate), undefined, candidate);
});

test("automatic CSI snapshots are limited to the exact active campaign group", () => {
  const policy = parseCsiMobileCampaignPolicy(JSON.stringify({ ...validCampaign, automaticSync: true }));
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
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-mobile", sourceRef), true);
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-web-html", sourceRef), false);

  const wrongGroup = encodeCsiMobileRef({
    kind: "group",
    code: "G2",
    parent: {
      kind: "competition",
      code: "L1",
      parent: { kind: "sport", code: "F5", parent: { kind: "committee", code: "MI" } },
    },
  });
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(policy, "csi-mobile", { ref: wrongGroup }), false);
});

test("CSI discovery campaign rejects incomplete or out-of-order ancestry", () => {
  const policy = parseCsiMobileCampaignPolicy(JSON.stringify(validCampaign));
  assert.ok(policy);
  const committee = { comitato: "MI" };
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, committee), true);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, campionato: "L1" }), false);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, girone: "G1" }), false);
  assert.equal(csiMobileCampaignAllowsDiscovery(policy, { ...committee, gruppo: "F5", girone: "G1" }), false);
});
