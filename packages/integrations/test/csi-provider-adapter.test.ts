import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderRegistry } from "../src/provider-registry.js";
import { CSI_MOBILE_PROVIDER_ID, createCsiMobileProviderAdapter, type CsiMobileProviderTransport } from "../src/csi/provider-adapter.js";

const context = { now: new Date("2026-11-20T10:00:00.000Z") };

function transport(overrides: Partial<CsiMobileProviderTransport> = {}): CsiMobileProviderTransport {
  return {
    discover: async () => ({
      items: [{ ref: "opaque-sport-1", displayName: "Calcio a 5", kind: "sport", hasChildren: true }],
      stale: false,
      diagnostics: [],
    }),
    snapshot: async ({ scopeRef }) => ({
      normalizedData: { competition: { name: "Stub", category: "league", isOfficial: true }, participants: [], matches: [] },
      validAcquisition: true,
      officiality: "confirmed",
      status: "available",
      diagnostics: [],
      acquiredAt: "2026-11-20T09:59:00.000Z",
    }),
    ...overrides,
  };
}

test("csi-mobile adapter exposes the versioned manifest and resolves from the static registry", () => {
  const adapter = createCsiMobileProviderAdapter(transport());
  const registry = createProviderRegistry([adapter]);
  assert.equal(registry.resolve(CSI_MOBILE_PROVIDER_ID).id, "csi-mobile");
  assert.throws(() => registry.resolve("unknown-provider"), /provider_not_found/);
  assert.throws(() => createProviderRegistry([adapter, adapter]), /duplicate_provider_id/);
  const capabilities = adapter.capabilities(context);
  assert.deepEqual([...capabilities.discoveryKinds], ["committee", "sport", "competition", "group"]);
  assert.ok(capabilities.categories.includes("friendly"));
  assert.ok(capabilities.attributes.includes("matchday_facts"));
});

test("csi-mobile discovery starts from the stale-aware committee bootstrap and decodes opaque refs", async () => {
  let receivedEnvelope: unknown;
  const adapter = createCsiMobileProviderAdapter(transport({
    discover: async ({ envelope }) => {
      receivedEnvelope = envelope;
      return { items: [{ ref: "next", displayName: "Serie C", kind: "competition", hasChildren: true }], stale: false, diagnostics: [] };
    },
  }));

  const first = await adapter.discover(context, {});
  assert.equal(first.providerId, "csi-mobile");
  assert.ok(first.items.length > 0);
  assert.match(first.items[0]!.ref, /^[A-Za-z0-9_-]+$/);
  const bootstrap = await adapter.discover({ now: new Date("2027-12-31T00:00:00.000Z") }, {});
  assert.equal(bootstrap.stale, true);
  assert.deepEqual(bootstrap.diagnostics.map((diagnostic) => diagnostic.code), ["csi_committee_bootstrap_stale"]);

  const child = await adapter.discover(context, { parentRef: first.items[0]!.ref });
  assert.equal(child.items[0]!.displayName, "Serie C");
  assert.deepEqual(receivedEnvelope, { kind: "committee", code: "000" });
  await assert.rejects(() => adapter.discover(context, { parentRef: "!!!not-a-ref!!!" }), /provider_ref_invalid/);
});

test("csi-mobile snapshot wraps injected normalised facts without inventing officiality", async () => {
  const adapter = createCsiMobileProviderAdapter(transport());
  const snapshot = await adapter.snapshot(context, { scopeRef: "opaque-scope" });
  assert.equal(snapshot.providerId, "csi-mobile");
  assert.equal(snapshot.validAcquisition, true);
  assert.equal(snapshot.officiality, "confirmed");
  assert.equal(snapshot.acquiredAt, "2026-11-20T09:59:00.000Z");
  assert.deepEqual(snapshot.externalReferences, ["opaque-scope"]);
  assert.equal((snapshot.normalizedData as { competition: { name: string } }).competition.name, "Stub");
});
