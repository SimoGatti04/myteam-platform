import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import {
  CSI_MOBILE_PROVIDER_ID,
  ProviderAccessHoldError,
  createCsiMobileHoldTransport,
  encodeCsiMobileRef,
} from "@myteam/integrations";
import { createBootProviderRegistry } from "../../src/platform/providers/boot-registry.js";
import { ProviderService } from "../../src/platform/providers/provider-service.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const context = { now: new Date("2026-11-20T10:00:00.000Z") };

function service(): ProviderService {
  return new ProviderService(
    {} as unknown as Pool,
    createBootProviderRegistry(),
    { networkEnabled: false, offlineProviderIds: new Set() },
    () => context.now,
  );
}

test("boot registry composes csi-mobile once, under the manifest the admin must see", () => {
  const registry = createBootProviderRegistry();
  const listed = registry.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.id, CSI_MOBILE_PROVIDER_ID);
  assert.throws(() => registry.resolve("unknown-provider"), /provider_not_found/);

  const capabilities = listed[0]!.capabilities(context);
  assert.deepEqual([...capabilities.discoveryKinds], ["committee", "sport", "competition", "group"]);
  assert.ok(capabilities.attributes.includes("matchday_facts"));
});

test("HOLD is visible in the provider list without pretending the provider is usable", () => {
  const providers = service().listProviders();
  assert.equal(providers.length, 1);
  const csi = providers[0]!;
  assert.equal(csi.id, CSI_MOBILE_PROVIDER_ID);
  assert.equal(csi.enabled, false);
  assert.equal(csi.holdReason, "provider_access_hold");
});

test("a snapshot-only CSI campaign does not advertise the incomplete discovery-to-snapshot workflow as enabled", () => {
  const campaign = {
    enabled: true as const,
    campaignId: "snapshot-only-test",
    scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
    operations: ["snapshot"] as const,
    expiresAt: "2030-11-22T13:00:00.000Z",
    maxAttempts: 1,
    automaticSync: false as const,
  };
  const registry = createBootProviderRegistry({
    pool: {} as unknown as Pool,
    campaign,
    cooldownSeconds: 45,
  });
  const providerService = new ProviderService(
    {} as unknown as Pool,
    registry,
    { networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: campaign },
    () => context.now,
  );

  const provider = providerService.listProviders()[0]!;
  assert.equal(provider.enabled, false);
  assert.equal(provider.holdReason, "provider_access_hold");
});

test("provider manifest and cached bootstrap stay offline without a campaign", async () => {
  let fetches = 0;
  const registry = createBootProviderRegistry({
    mobileFetch: async () => {
      fetches += 1;
      throw new Error("network must remain closed without a campaign");
    },
  });
  const providerService = new ProviderService(
    {} as unknown as Pool,
    registry,
    { networkEnabled: false, offlineProviderIds: new Set() },
    () => context.now,
  );

  assert.equal(providerService.listProviders()[0]?.enabled, false);
  const bootstrap = await providerService.discover(CSI_MOBILE_PROVIDER_ID, {
    requestId: "55555555-5555-4555-8555-555555555555",
  });
  assert.ok(bootstrap.items.length > 0);
  await assert.rejects(
    () => providerService.discover(CSI_MOBILE_PROVIDER_ID, {
      parentRef: encodeCsiMobileRef({ kind: "committee", code: "024" }),
      requestId: "66666666-6666-4666-8666-666666666666",
    }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 503 && error.code === "provider_access_hold",
  );
  assert.equal(fetches, 0);

  const application = createApp({
    logger: false,
    pool: {} as unknown as Pool,
    verifyAdminToken: async (authorization) => {
      if (authorization !== "Bearer offline-csi-admin") throw new DomainError(401, "authentication_required");
      return { subject: "admin:offline-csi" };
    },
    csiIngestionEnabled: true,
    csiMobileNetworkEnabled: true,
    providerNetworkEnabled: false,
    providerRegistry: registry,
  });
  try {
    const headers = { authorization: "Bearer offline-csi-admin" };
    const manifest = await application.inject({ method: "GET", url: "/api/v1/admin/integrations/providers", headers });
    assert.equal(manifest.statusCode, 200, manifest.payload);
    assert.equal(manifest.json<{ providers: Array<{ id: string; enabled: boolean }> }>().providers[0]?.enabled, false);

    for (const [url, payload] of [
      ["/api/v1/admin/integrations/providers/csi-mobile/discover", {
        parentRef: encodeCsiMobileRef({ kind: "committee", code: "024" }),
        requestId: "77777777-7777-4777-8777-777777777777",
      }],
      ["/api/v1/admin/integrations/providers/csi-mobile/snapshots", {
        scopeRef: "opaque-scope", requestId: "88888888-8888-4888-8888-888888888888",
      }],
      ["/api/v1/admin/integrations/csi/mobile/discovery/filters", { committeeCode: "024" }],
    ] as const) {
      const response = await application.inject({ method: "POST", url, headers, payload });
      assert.equal(response.statusCode, 503, `${url}: ${response.payload}`);
      assert.equal(response.json<{ error: string }>().error, "provider_access_hold");
    }
    const cached = await application.inject({
      method: "GET", url: "/api/v1/admin/integrations/csi/mobile/discovery/committees", headers,
    });
    assert.equal(cached.statusCode, 200, cached.payload);
    assert.ok(cached.json<{ committees: unknown[] }>().committees.length > 0);
    assert.equal(fetches, 0, "generic and legacy routes stay off-socket despite the legacy network flag");
  } finally {
    await application.close();
  }
});

test("offline bootstrap stays available while every network acquisition fails closed", async () => {
  const providerService = service();
  const bootstrap = await providerService.discover(CSI_MOBILE_PROVIDER_ID, {
    requestId: "11111111-1111-4111-8111-111111111111",
  });
  assert.ok(bootstrap.items.length > 0, "cached committee bootstrap does not require network access");

  await assert.rejects(
    () => providerService.discover(CSI_MOBILE_PROVIDER_ID, {
      parentRef: encodeCsiMobileRef({ kind: "committee", code: "024" }),
      requestId: "22222222-2222-4222-8222-222222222222",
    }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 503 && error.code === "provider_access_hold",
  );
  await assert.rejects(
    () => providerService.createSnapshot(CSI_MOBILE_PROVIDER_ID, {
      scopeRef: "opaque-scope",
      requestId: "33333333-3333-4333-8333-333333333333",
    }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 503 && error.code === "provider_access_hold",
  );
  await assert.rejects(
    () => providerService.discover("unknown-provider", { requestId: "44444444-4444-4444-8444-444444444444" }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 404 && error.code === "provider_not_found",
  );
});

test("the hold transport itself never opens a socket", async () => {
  const transport = createCsiMobileHoldTransport();
  await assert.rejects(
    () => transport.discover({ envelope: { kind: "committee", code: "000" }, context }),
    (error: unknown) => error instanceof ProviderAccessHoldError && error.code === "provider_access_hold",
  );
  await assert.rejects(
    () => transport.snapshot({ scopeRef: "opaque-scope", context }),
    (error: unknown) => error instanceof ProviderAccessHoldError && error.code === "provider_access_hold",
  );
});

test("the static committee bootstrap stays browsable offline with opaque refs", async () => {
  const adapter = createBootProviderRegistry().resolve(CSI_MOBILE_PROVIDER_ID);
  const page = await adapter.discover(context, {});
  assert.equal(page.providerId, CSI_MOBILE_PROVIDER_ID);
  assert.ok(page.items.length > 0);
  for (const item of page.items) {
    assert.match(item.ref, /^[A-Za-z0-9_-]+$/);
    assert.equal(item.kind, "committee");
  }
});
