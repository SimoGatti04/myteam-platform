import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { csiGroupKey, type DocumentClient } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
const expectedMigrations = (): string[] =>
  readdirSync(migrationsDirectory).filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name)).sort();
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

function csiFixture(teamScore = 2, opponentScore = 1): string {
  const difference = teamScore - opponentScore;
  return `<div class="hero-campionato"><h6>Lombardia / CSI Bergamo</h6></div>
<ul class="list-gironi"><li><a href="/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=FIXTUREGROUP">Girone A</a></li></ul>
<button>CAC / Dilettanti</button>
<table><thead><tr><th>#</th><th>Squadra</th><th><span title="Punti">Pt</span></th><th><span title="Partite giocate">PG</span></th><th><span title="Vittorie">V</span></th><th><span title="Pareggi">N</span></th><th><span title="Sconfitte">P</span></th><th><span title="Numero di goal">GF</span></th><th><span title="Gol subiti">GS</span></th><th><span title="Differenza reti">DR</span></th></tr></thead><tbody>
<tr><td class="pos-col">1</td><td class="team-col"><a href="/26/Calcio-a-5/Lombardia/Bergamo/S101/?j=FIXTUREGROUP"><span>Squadra Alfa</span></a></td><td>3</td><td>1</td><td>1</td><td>0</td><td>0</td><td>${teamScore}</td><td>${opponentScore}</td><td>${difference}</td></tr>
<tr><td class="pos-col">2</td><td class="team-col"><a href="/26/Calcio-a-5/Lombardia/Bergamo/S102/?j=FIXTUREGROUP"><span>Squadra Bravo</span></a></td><td>0</td><td>1</td><td>0</td><td>0</td><td>1</td><td>${opponentScore}</td><td>${teamScore}</td><td>${-difference}</td></tr>
</tbody></table>
<div class="label-giornata"><label>Andata giornata 1</label></div>
<div class="row-card"><a class="btn-gara" href="/26/Calcio-a-5/Lombardia/Bergamo/P2026001AA0102/?j=FIXTUREGROUP" data-bs-title="Palestra CSI"><div class="d-flex flex-column"><span>01/10/26</span><span>20:00</span></div><div><span class="nome-squadra">Squadra Alfa</span><span class="nome-squadra">Squadra Bravo</span></div><div class="d-flex flex-column"><span><span class="text-danger">${teamScore}</span></span><span><span class="text-danger">${opponentScore}</span></span></div></a></div>`;
}

test("CSI trusted preview applies atomically, idempotently, and never promotes or publishes unverified data", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  let html = csiFixture();
  let acquisitionCount = 0;
  const csiDocumentClient: DocumentClient = {
    async acquire(requestedUrl) {
      acquisitionCount += 1;
      const body = html;
      return { url: requestedUrl, status: 200, body, bytes: Buffer.byteLength(body), fetchedAt: new Date().toISOString(), fromCache: false, etag: null };
    },
    stopReason() { return null; },
    clearCache() {},
  };
  const app = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    csiHtmlNetworkEnabled: true,
    csiDocumentClient,
    verifyAdminToken: async (header) => {
      if (header === "Bearer forbidden") throw new DomainError(403, "admin_authorization_required");
      if (header !== "Bearer test-admin") throw new DomainError(401, "authentication_required");
      return { subject: "admin:csi-integration" };
    },
  });
  const headers = { authorization: "Bearer test-admin" };
  try {
    const appliedMigrations = await applyMigrations(pool);
    assert.deepEqual(appliedMigrations, expectedMigrations(), "fresh schema applies the complete current migration chain");
    assert.ok(appliedMigrations.includes("0010-remove-admin-color-palette.sql"), "the approved palette removal stays in the applied chain");
    const seasonId = randomUUID();
    const competitionId = randomUUID();
    const sourceUrl = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=FIXTUREGROUP";
    const groupKey = csiGroupKey(sourceUrl);
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI test season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI test league','league',true)", [competitionId]);

    const bindingBody = {
      seasonSegment: "26", competitionSegment: "C203", groupKey, expectedStandingsRows: 2,
      ourTeam: { namespace: "team-slug", value: "S101", confidence: "derived" },
      canonicalSourceUrl: sourceUrl, enabled: true,
    };
    const bindingPath = `/api/v1/admin/integrations/csi/bindings/${seasonId}/${competitionId}`;
    assert.equal((await app.inject({ method: "PUT", url: bindingPath, headers, payload: bindingBody })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: bindingPath, headers })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", payload: { seasonId, competitionId } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers: { authorization: "Bearer forbidden" }, payload: { seasonId, competitionId } })).statusCode, 403);
    const wrongScope = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers, payload: { seasonId, competitionId: randomUUID() } });
    assert.equal(wrongScope.statusCode, 404);

    const previewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers, payload: { seasonId, competitionId } });
    assert.equal(previewResponse.statusCode, 200, previewResponse.payload);
    const preview = previewResponse.json<{ previewId: string; digest: string; applicable: boolean; manualReviewOnly: boolean; mappingStatus: string }>();
    assert.equal(preview.mappingStatus, "mapped", JSON.stringify(preview));
    assert.equal(preview.applicable, true);
    assert.equal(preview.manualReviewOnly, false);
    assert.equal(acquisitionCount, 1);
    const stored = await pool.query<{ provenance: string; snapshot: unknown }>("SELECT provenance,snapshot FROM csi_import_previews WHERE id=$1", [preview.previewId]);
    assert.equal(stored.rows[0]?.provenance, "server_acquired");
    const mappedSnapshot = stored.rows[0]?.snapshot as { matches: Array<{ calendarStatus: string; result: { status: string } | null }>; standings: { status: string } | null };
    assert.equal(mappedSnapshot.matches[0]?.calendarStatus, "unmarked");
    assert.equal(mappedSnapshot.matches[0]?.result?.status, "provisional");
    assert.equal(mappedSnapshot.standings?.status, "unknown");
    const clientPreviewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/preview", headers, payload: { snapshot: stored.rows[0]?.snapshot } });
    assert.equal(clientPreviewResponse.statusCode, 200, clientPreviewResponse.payload);
    const clientPreview = clientPreviewResponse.json<{ previewId: string; digest: string }>();
    const rejectedClientApply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload: { previewId: clientPreview.previewId, digest: clientPreview.digest, idempotencyKey: "client-submitted-01", confirm: true } });
    assert.equal(rejectedClientApply.statusCode, 409);
    assert.equal(rejectedClientApply.json<{ error: string }>().error, "csi_preview_not_server_acquired");

    const applyPayload = { previewId: preview.previewId, digest: preview.digest, idempotencyKey: "csi-s11-integration-01", confirm: true };
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", payload: applyPayload })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: { authorization: "Bearer forbidden" }, payload: applyPayload })).statusCode, 403);

    const conflictOpponentId = randomUUID();
    const conflictMatchId = randomUUID();
    await pool.query("INSERT INTO opponents(id,name) VALUES($1,'Preexisting conflict fixture')", [conflictOpponentId]);
    await pool.query("INSERT INTO matches(id,season_id,opponent_id,competition_id,is_official,scheduled_at,status) VALUES($1,$2,$3,$4,true,'2026-10-01T18:00:00Z','completed')", [conflictMatchId, seasonId, conflictOpponentId, competitionId]);
    await pool.query("INSERT INTO csi_external_ids(entity_type,season_id,competition_id,external_id,local_id) VALUES('match',$1,$2,'csi-match:P2026001AA0102',$3)", [seasonId, competitionId, conflictMatchId]);
    const auditCountBeforeConflict = Number((await pool.query("SELECT count(*) FROM audit_events")).rows[0]?.count);
    const failedApply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload: applyPayload });
    assert.equal(failedApply.statusCode, 409);
    assert.equal(failedApply.json<{ error: string }>().error, "csi_existing_match_identity_mismatch");
    assert.equal(Number((await pool.query("SELECT count(*) FROM opponents WHERE name='Squadra Bravo'")).rows[0]?.count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_external_ids")).rows[0]?.count), 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM audit_events")).rows[0]?.count), auditCountBeforeConflict);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_import_runs")).rows[0]?.count), 0);
    await pool.query("DELETE FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id='csi-match:P2026001AA0102'", [seasonId, competitionId]);
    await pool.query("DELETE FROM matches WHERE id=$1", [conflictMatchId]);
    await pool.query("DELETE FROM opponents WHERE id=$1", [conflictOpponentId]);

    const appliedResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload: applyPayload });
    assert.equal(appliedResponse.statusCode, 200, appliedResponse.payload);
    const applied = appliedResponse.json<{ applied: boolean; createdOpponents: number; createdMatches: number; createdResults: number; standingRevision: number | null }>();
    assert.equal(applied.applied, true);
    assert.equal(applied.createdOpponents, 1);
    assert.equal(applied.createdMatches, 1);
    assert.equal(applied.createdResults, 1);
    assert.equal(applied.standingRevision, null);
    const retry = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload: applyPayload });
    assert.equal(retry.statusCode, 200, retry.payload);
    assert.deepEqual(retry.json(), applied);
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM opponents")).rows[0]?.count), 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_import_runs WHERE idempotency_key=$1", [applyPayload.idempotencyKey])).rows[0]?.count), 1);
    const imported = await pool.query<{ team_score: number; opponent_score: number; source_kind: string; published_at: Date | null }>("SELECT mr.team_score,mr.opponent_score,mr.source_kind,m.published_at FROM match_results mr JOIN matches m ON m.id=mr.match_id");
    assert.deepEqual(imported.rows[0], { team_score: 2, opponent_score: 1, source_kind: "external_unofficial", published_at: null });
    const scheduleAuthority = await pool.query<{ source_kind: string }>("SELECT source_kind FROM csi_field_authority WHERE entity_type='match' AND field_name='schedule'");
    assert.equal(scheduleAuthority.rows[0]?.source_kind, "external_unofficial");
    assert.equal(Number((await pool.query("SELECT count(*) FROM competition_standings")).rows[0]?.count), 0);

    const matchId = (await pool.query<{ id: string }>("SELECT id FROM matches LIMIT 1")).rows[0]!.id;
    const override = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/overrides", headers, payload: { entityType: "match", entityId: matchId, field: "result", reason: "Synthetic admin correction for precedence test" } });
    assert.equal(override.statusCode, 200, override.payload);
    html = csiFixture(3, 1);
    const updatePreviewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers, payload: { seasonId, competitionId } });
    assert.equal(updatePreviewResponse.statusCode, 200, updatePreviewResponse.payload);
    const updatePreview = updatePreviewResponse.json<{ previewId: string; digest: string; applicable: boolean; mappingStatus: string; plan: { matches: Array<{ action: string; reasons: string[] }> } }>();
    assert.equal(updatePreview.mappingStatus, "mapped");
    assert.equal(updatePreview.applicable, false);
    assert.deepEqual(updatePreview.plan.matches[0]?.reasons, ["no_higher_authority_field_to_update"]);
    const updateApply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers, payload: { previewId: updatePreview.previewId, digest: updatePreview.digest, idempotencyKey: "csi-s11-integration-02", confirm: true } });
    assert.equal(updateApply.statusCode, 409);
    assert.equal(updateApply.json<{ error: string }>().error, "csi_mapping_review_required");
    const preserved = await pool.query<{ team_score: number; opponent_score: number; source_kind: string }>("SELECT team_score,opponent_score,source_kind FROM match_results WHERE match_id=$1", [matchId]);
    assert.deepEqual(preserved.rows[0], { team_score: 2, opponent_score: 1, source_kind: "external_unofficial" });
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 1);
    assert.equal(Number((await pool.query("SELECT count(*) FROM csi_import_runs")).rows[0]?.count), 1);
  } finally {
    await app.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
