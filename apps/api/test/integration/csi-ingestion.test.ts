import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

test("CSI admin payloads remain preview-only until a trusted server adapter exists", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const app = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    verifyAdminToken: async (header) => {
      if (header !== "Bearer test-admin") throw new DomainError(401, "authentication_required");
      return { subject: "admin:csi-integration" };
    },
  });
  try {
    assert.equal((await applyMigrations(pool)).at(-1), "0006-csi-ingestion.sql");
    const seasonId = randomUUID();
    const competitionId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI test season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI test league','league',true)", [competitionId]);
    const snapshot = {
      schemaVersion: 1,
      sourceId: "csi",
      parserVersion: "integration-fixture-v1",
      sourceReference: "https://example.invalid/csi/test",
      observedAt: new Date().toISOString(),
      seasonId,
      competitionId,
      teams: [{ externalId: "csi-team-1", name: "Synthetic CSI Opponent" }],
      matches: [{ externalId: "csi-match-1", opponentExternalId: "csi-team-1", calendarStatus: "official", scheduledAt: "2026-11-10T19:00:00Z", status: "scheduled", result: null }],
      standings: null,
    };
    const headers = { authorization: "Bearer test-admin" };
    const noAuth = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", payload: { snapshot } });
    assert.equal(noAuth.statusCode, 401);
    const previewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", headers, payload: { snapshot } });
    assert.equal(previewResponse.statusCode, 200, previewResponse.payload);
    const preview = previewResponse.json<{ previewId: string; digest: string; applicable: boolean; manualReviewOnly: boolean; expiresAt: string }>();
    assert.equal(preview.applicable, false);
    assert.equal(preview.manualReviewOnly, true);
    assert.ok(Date.parse(preview.expiresAt) > Date.now());

    const payload = { previewId: preview.previewId, digest: preview.digest, idempotencyKey: "csi-integration-apply-01", confirm: true };
    const blockedApply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload });
    assert.equal(blockedApply.statusCode, 409);
    assert.equal(blockedApply.json<{ error: string }>().error, "csi_trusted_adapter_required");
    assert.equal(Number((await pool.query("SELECT count(*) FROM opponents")).rows[0]?.count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_external_ids")).rows[0]?.count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_import_runs")).rows[0]?.count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_field_authority")).rows[0]?.count), 0);
  } finally {
    await app.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await adminPool.end();
  }
});
