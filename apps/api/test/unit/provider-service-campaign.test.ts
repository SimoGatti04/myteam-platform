import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeCsiMobileRef, CSI_MOBILE_PROVIDER_ID, type ProviderAdapter } from "@myteam/integrations";
import type { Pool } from "pg";
import {
  ProviderService,
  csiMobileCampaignAllowsBindingSnapshot,
  type ProviderRegistryPort,
} from "../../src/platform/providers/provider-service.js";
import { DomainError } from "../../src/platform/errors.js";
import type { CsiMobileCampaignPolicy } from "../../src/platform/csi-mobile-campaign.js";

const now = new Date("2026-11-23T12:00:00.000Z");
const committeeRef = encodeCsiMobileRef({ kind: "committee", code: "024" });

function harness(campaign: CsiMobileCampaignPolicy) {
  let discoveries = 0;
  const adapter: ProviderAdapter = {
    id: CSI_MOBILE_PROVIDER_ID,
    capabilities: () => ({ discoveryKinds: ["committee"], categories: [], attributes: [] }),
    async discover() {
      discoveries += 1;
      return { providerId: CSI_MOBILE_PROVIDER_ID, items: [], stale: false, diagnostics: [] };
    },
    async snapshot() {
      throw new Error("snapshot is not part of this test");
    },
  };
  const registry: ProviderRegistryPort = {
    list: () => [adapter],
    resolve: (providerId) => {
      if (providerId !== adapter.id) throw new Error("provider not found");
      return adapter;
    },
  };
  const service = new ProviderService({} as Pool, registry, {
    networkEnabled: false,
    offlineProviderIds: new Set(),
    csiMobileCampaignPolicy: campaign,
  }, () => now);
  return { service, get discoveries() { return discoveries; } };
}

const activeCampaign: CsiMobileCampaignPolicy = {
  enabled: true,
  campaignId: "offline-core-policy-test",
  scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
  operations: ["discover"],
  expiresAt: "2030-11-22T13:00:00.000Z",
  maxAttempts: 8,
  automaticSync: false,
};

for (const [name, campaign] of [
  ["expired", { ...activeCampaign, expiresAt: "2026-11-23T11:59:59.999Z" }],
  ["snapshot-only", { ...activeCampaign, operations: ["snapshot"] }],
] as const) {
  test(`Core provider service denies ${name} discovery before invoking the adapter`, async () => {
    const { service, discoveries } = harness(campaign as CsiMobileCampaignPolicy);
    await assert.rejects(
      () => service.discover(CSI_MOBILE_PROVIDER_ID, { parentRef: committeeRef, requestId: "offline-test" }, "admin:test"),
      (error: unknown) => error instanceof DomainError && error.statusCode === 503 && error.code === "provider_access_hold",
    );
    assert.equal(discoveries, 0, "campaign policy must be checked before the provider transport");
  });
}


const groupRef = encodeCsiMobileRef({
  kind: "group",
  code: "F",
  parent: {
    kind: "competition",
    code: "203",
    parent: {
      kind: "sport",
      code: "MAS",
      parent: { kind: "committee", code: "024" },
    },
  },
});
const snapshotCampaign: CsiMobileCampaignPolicy = {
  ...activeCampaign,
  operations: ["discover", "snapshot"],
};

test("a persisted CSI binding is allowed only by the exact active snapshot campaign", () => {
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(snapshotCampaign, CSI_MOBILE_PROVIDER_ID, { ref: groupRef }, now), true);
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(
    { ...snapshotCampaign, expiresAt: "2026-11-23T11:59:59.999Z" },
    CSI_MOBILE_PROVIDER_ID,
    { ref: groupRef },
    now,
  ), false, "an expired campaign cannot keep a queued acquisition alive");
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(
    { ...snapshotCampaign, operations: ["discover"] },
    CSI_MOBILE_PROVIDER_ID,
    { ref: groupRef },
    now,
  ), false, "snapshot must be an explicit campaign operation");
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(
    snapshotCampaign,
    CSI_MOBILE_PROVIDER_ID,
    { ref: committeeRef },
    now,
  ), false, "a partial discovery reference is not a snapshot scope");
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(
    snapshotCampaign,
    "another-provider",
    { ref: groupRef },
    now,
  ), false);
  assert.equal(csiMobileCampaignAllowsBindingSnapshot(snapshotCampaign, CSI_MOBILE_PROVIDER_ID, {}, now), false);
});
