import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRegistry } from "../src/provider-registry.js";
import type { ProviderAdapter } from "../src/contracts/provider.js";

function adapter(id: string): ProviderAdapter {
  return {
    id,
    capabilities: () => ({ discoveryKinds: [], categories: [], attributes: [] }),
    discover: async () => ({ providerId: id, items: [], stale: false, diagnostics: [] }),
    snapshot: async (_context, request) => ({
      providerId: id,
      externalReferences: [request.scopeRef],
      acquiredAt: "2026-11-20T00:00:00.000Z",
      status: "available",
      diagnostics: [],
      validAcquisition: true,
      officiality: "unknown",
      categories: [],
      attributes: [],
      normalizedData: null,
    }),
  };
}

test("provider registry resolves statically registered adapters without rewriting opaque IDs", async () => {
  const csi = adapter("csi-mobile");
  const offline = adapter("offline-test");
  const registry = createProviderRegistry([csi, offline]);

  assert.deepEqual(registry.list(), [csi, offline]);
  assert.equal(registry.resolve("csi-mobile"), csi);
  assert.deepEqual(await registry.resolve("offline-test").snapshot({ now: new Date(0) }, { scopeRef: "opaque/ref" }), {
    providerId: "offline-test",
    externalReferences: ["opaque/ref"],
    acquiredAt: "2026-11-20T00:00:00.000Z",
    status: "available",
    diagnostics: [],
    validAcquisition: true,
    officiality: "unknown",
    categories: [],
    attributes: [],
    normalizedData: null,
  });
});

test("provider registry rejects duplicate and unknown IDs", () => {
  assert.throws(() => createProviderRegistry([adapter("same"), adapter("same")]), /duplicate_provider_id:same/);
  assert.throws(() => createProviderRegistry([adapter(" ")]), /provider_id_required/);
  assert.throws(() => createProviderRegistry([]).resolve("missing"), /provider_not_found/);
});
