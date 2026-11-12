import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../../src/app.js";
import { createLogtoAdminTokenVerifier } from "../../src/platform/auth.js";
import { csiObservedAtIsPlausible } from "../../src/platform/csi-ingestion.js";
import { canReplaceCsiField } from "../../src/platform/csi-reconcile.js";
import { DomainError } from "../../src/platform/errors.js";

test("CSI timestamps must be fresh and not materially future-dated", () => {
  const now = Date.parse("2026-11-07T12:00:00.000Z");
  assert.equal(csiObservedAtIsPlausible("2026-11-06T12:00:00.000Z", now), true);
  assert.equal(csiObservedAtIsPlausible("2026-11-06T11:59:59.999Z", now), false);
  assert.equal(csiObservedAtIsPlausible("2026-11-07T12:05:00.000Z", now), true);
  assert.equal(csiObservedAtIsPlausible("2026-11-07T12:05:00.001Z", now), false);
  assert.equal(csiObservedAtIsPlausible("not-a-time", now), false);
});

test("CSI source authority respects override > official > provisional > iOS", () => {
  const incomingAt = "2026-11-07T00:00:00.000Z";
  assert.equal(canReplaceCsiField({ sourceKind: null, observedAt: null, adminOverride: false }, "external_unofficial", incomingAt), true);
  assert.equal(canReplaceCsiField({ sourceKind: "ios", observedAt: null, adminOverride: false }, "external_unofficial", incomingAt), true);
  assert.equal(canReplaceCsiField({ sourceKind: "external_unofficial", observedAt: null, adminOverride: false }, "external_official", incomingAt), true);
  assert.equal(canReplaceCsiField({ sourceKind: "external_official", observedAt: null, adminOverride: false }, "external_unofficial", incomingAt), false);
  assert.equal(canReplaceCsiField({ sourceKind: "external_official", observedAt: "2026-11-06T00:00:00.000Z", adminOverride: false }, "external_official", incomingAt), true);
  assert.equal(canReplaceCsiField({ sourceKind: "external_official", observedAt: "2026-11-07T00:00:00.000Z", adminOverride: false }, "external_official", "2026-11-06T00:00:00.000Z"), false);
  assert.equal(canReplaceCsiField({ sourceKind: "admin_correction", observedAt: null, adminOverride: true }, "external_official", incomingAt), false);
});

test("CSI admin routes fail closed and preview requires a real JWT verified against local JWKS", async (t) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "csi-test-key", alg: "RS256", use: "sig" };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address() as AddressInfo;
  const issuer = `http://127.0.0.1:${address.port}/oidc`;
  const verifier = await createLogtoAdminTokenVerifier({ issuer, audience: "csi-api", requiredScope: "platform:admin", jwksUrl: `${issuer}/jwks` });
  const token = await new SignJWT({ scope: "platform:admin" }).setProtectedHeader({ alg: "RS256", kid: "csi-test-key" }).setIssuer(issuer).setAudience("csi-api").setSubject("admin:csi-test").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const fakePool = {
    query: async (sql: string) => sql.includes("competition_standings") ? { rows: [], rowCount: 0 } : { rows: [], rowCount: 1 },
    connect: async () => ({
      query: async (sql: string) => sql.includes("FROM csi_import_runs")
        ? { rows: [], rowCount: 0 }
        : sql.includes("FROM csi_import_previews")
          ? { rows: [{ provenance: "client_supplied" }], rowCount: 1 }
          : { rows: [], rowCount: 1 },
      release: () => undefined,
    }),
  };
  const app = createApp({ logger: false, pool: fakePool as never, verifyAdminToken: verifier, csiIngestionEnabled: true });
  try {
    const noAuth = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", payload: { snapshot: {} } });
    assert.equal(noAuth.statusCode, 401);
    const preview = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", headers: { authorization: `Bearer ${token}` }, payload: { snapshot: {
      schemaVersion: 1, sourceId: "csi", parserVersion: "synthetic-1", sourceReference: "fixture:unit", observedAt: new Date().toISOString(), seasonId: "11111111-1111-4111-8111-111111111111", competitionId: "22222222-2222-4222-8222-222222222222", teams: [], matches: [], standings: null,
    } } });
    assert.equal(preview.statusCode, 200, preview.payload);
    const previewResult = preview.json<{ applicable: boolean; manualReviewOnly: boolean; expiresAt: string; previewId: string; digest: string }>();
    assert.equal(previewResult.applicable, false);
    assert.equal(previewResult.manualReviewOnly, true);
    assert.ok(Date.parse(previewResult.expiresAt) > Date.now());
    const apply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: { authorization: `Bearer ${token}` }, payload: { previewId: previewResult.previewId, digest: previewResult.digest, idempotencyKey: "not-applicable-test", confirm: true } });
    assert.equal(apply.statusCode, 409);
    assert.equal(apply.json<{ error: string }>().error, "csi_preview_not_server_acquired");
  } finally { await app.close(); }
  const disabled = createApp({ logger: false, pool: fakePool as never, verifyAdminToken: verifier });
  try {
    const response = await disabled.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", headers: { authorization: `Bearer ${token}` }, payload: { snapshot: {} } });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json<{ error: string }>().error, "csi_ingestion_disabled");
  } finally { await disabled.close(); }
  await assert.rejects(verifier("Bearer invalid"), (error: unknown) => error instanceof DomainError && error.statusCode === 401);
});
