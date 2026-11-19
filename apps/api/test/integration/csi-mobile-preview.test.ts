import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { MobileCsiClient, type MobileFetchLike } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
const expectedMigrations = (): string[] =>
  readdirSync(migrationsDirectory).filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name)).sort();
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

/**
 * Synthetic `mobile-api` calendar body shaped exactly like the observed
 * `incontro_list` payload. No real team, person or identifier is used.
 */
function matchdayPayload(kickoffA: string, kickoffB: string): unknown {
  return {
    giornate_list: {
      G001: {
        DATA_CALENDARIO: "13/09/2026",
        INCONTRO_AR: "Andata giornata 1",
        INCONTRO_NumeroGiornata: "1",
        incontri_list: [
          {
            INCONTRO: "9000001",
            SQUADRA1: "1001",
            SQUADRA1_NOME: "Squadra Alfa",
            SQUADRA1_LOGO: "https://tesseramento.example.invalid/1001.png",
            SQUADRA2: "2002",
            SQUADRA2_NOME: "Squadra Beta",
            DATA_CALENDARIO: "13/09/2026",
            DATA_EFFETTIVA: "13/09/2026",
            ORA_EFFETTIVA: kickoffA,
            CG_NOME: "Palestra Comunale",
            CG_INDIRIZZO: "Via Test 1",
            _RisultatoUfficialeInserito: 0,
          },
          {
            INCONTRO: "9000002",
            SQUADRA1: "3003",
            SQUADRA1_NOME: "Squadra Gamma",
            SQUADRA2: "1001",
            SQUADRA2_NOME: "Squadra Alfa",
            DATA_CALENDARIO: "20/09/2026",
            DATA_EFFETTIVA: "20/09/2026",
            ORA_EFFETTIVA: kickoffB,
            CG_NOME: "Palestra Ospiti",
            Risultato_finale_squadra1: "0",
            Risultato_finale_squadra2: "2",
            _RisultatoUfficialeInserito: 1,
          },
        ],
      },
    },
  };
}

test("CSI mobile calendar preview flows through the shared preview/apply pipeline without touching admin authority", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_mobile_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });

  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  let payload = matchdayPayload("18:30", "20:45");
  const fetchImpl: MobileFetchLike = async (requestUrl, init) => {
    requests.push({ url: requestUrl, headers: init.headers });
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  const mobileClient = new MobileCsiClient({ fetchImpl, maxRequests: 2 });
  const app = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    csiMobileClient: mobileClient,
    verifyAdminToken: async (header) => {
      if (header === "Bearer forbidden") throw new DomainError(403, "admin_authorization_required");
      if (header !== "Bearer test-admin") throw new DomainError(401, "authentication_required");
      return { subject: "admin:csi-mobile-integration" };
    },
  });
  const headers = { authorization: "Bearer test-admin" };
  try {
    const appliedMigrations = await applyMigrations(pool);
    assert.deepEqual(appliedMigrations, expectedMigrations());
    const seasonId = randomUUID();
    const competitionId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI mobile season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI mobile league','league',true)", [competitionId]);
    await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES(1,'MyTeam',$1,now())", [seasonId]);

    const body = {
      seasonId,
      competitionId,
      gruppo: "G0001",
      campionato: "C0001",
      girone: "F",
      comitato: "0001",
      appVersion: "0.0.0-test",
      segreteria: "0000",
      ourTeamCode: "1001",
    };
    const previewPath = "/api/v1/admin/integrations/csi/mobile/sync-preview";
    assert.equal((await app.inject({ method: "POST", url: previewPath, payload: body })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: previewPath, headers: { authorization: "Bearer forbidden" }, payload: body })).statusCode, 403);
    const unknownSeason = await app.inject({ method: "POST", url: previewPath, headers, payload: { ...body, seasonId: randomUUID() } });
    assert.equal(unknownSeason.statusCode, 404);
    assert.equal(requests.length, 0, "an invalid scope must never reach the provider");

    const previewResponse = await app.inject({ method: "POST", url: previewPath, headers, payload: body });
    assert.equal(previewResponse.statusCode, 200, previewResponse.payload);
    const preview = previewResponse.json<{
      previewId: string; digest: string; applicable: boolean; mappingStatus: string; partial: boolean;
      acquisition: { surface: string; operation: string; requestPath: string; status: number };
      plan: { matches: Array<{ externalId: string; action: string; reasons: string[] }>; safeMatchCount: number };
    }>();
    assert.equal(preview.mappingStatus, "mapped");
    assert.equal(preview.applicable, true);
    assert.equal(preview.partial, false);
    assert.equal(preview.acquisition.surface, "mobile-api");
    assert.equal(preview.acquisition.operation, "incontro_list");
    assert.equal(preview.acquisition.requestPath, "/risultati.php");
    assert.equal(preview.acquisition.status, 200);
    assert.deepEqual(preview.plan.matches.map((match) => [match.externalId, match.action]).sort(), [
      ["9000001", "create"],
      ["9000002", "create"],
    ]);

    // The acquisition used only the fixed anonymous parameter set: no cookie,
    // no authorization header, no personal-identifier query value.
    assert.equal(requests.length, 1);
    const requested = new URL(requests[0]!.url);
    assert.equal(`${requested.origin}${requested.pathname}`, "https://ws.mycsi.it/risultati.php");
    assert.deepEqual([...requested.searchParams.keys()].sort(), [
      "AppVersion", "CODGRUPPO", "CODICE_CAMPIONATO", "CODICE_SEGRETERIA", "GIRONE", "TACSICodiceComitato", "action",
    ]);
    assert.deepEqual(requests[0]!.headers, { accept: "application/json" });

    const stored = await pool.query<{ provenance: string; snapshot: { standings: unknown; teams: Array<{ externalId: string; crestUrl: string | null }> } }>(
      "SELECT provenance,snapshot FROM csi_import_previews WHERE id=$1", [preview.previewId]);
    assert.equal(stored.rows[0]?.provenance, "server_acquired");
    assert.equal(stored.rows[0]?.snapshot.standings, null);
    assert.deepEqual(stored.rows[0]?.snapshot.teams.map((team) => team.externalId).sort(), ["mobile:2002", "mobile:3003"]);
    assert.deepEqual(stored.rows[0]?.snapshot.teams.map((team) => team.crestUrl), [null, null]);

    const applyPath = "/api/v1/admin/integrations/csi/apply";
    const applyPayload = { previewId: preview.previewId, digest: preview.digest, idempotencyKey: "csi-mobile-vertical-01", confirm: true };
    const appliedResponse = await app.inject({ method: "POST", url: applyPath, headers, payload: applyPayload });
    assert.equal(appliedResponse.statusCode, 200, appliedResponse.payload);
    const applied = appliedResponse.json<{ applied: boolean; createdOpponents: number; createdMatches: number; createdResults: number; standingRevision: number | null }>();
    assert.equal(applied.applied, true);
    assert.equal(applied.createdOpponents, 2);
    assert.equal(applied.createdMatches, 2);
    assert.equal(applied.createdResults, 1);
    assert.equal(applied.standingRevision, null);
    const retried = await app.inject({ method: "POST", url: applyPath, headers, payload: applyPayload });
    assert.equal(retried.statusCode, 200, retried.payload);
    assert.deepEqual(retried.json(), applied);
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 2);
    assert.equal(Number((await pool.query("SELECT count(*) FROM opponents")).rows[0]?.count), 2);

    const aliases = await pool.query<{ entity_type: string; external_id: string }>("SELECT entity_type,external_id FROM csi_external_ids ORDER BY external_id");
    assert.deepEqual(aliases.rows.map((row) => [row.entity_type, row.external_id]), [
      ["opponent", "mobile:2002"],
      ["opponent", "mobile:3003"],
      ["match", "9000001"],
      ["match", "9000002"],
    ]);
    const firstMatch = await pool.query<{ local_id: string }>(
      "SELECT local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id='9000001'", [seasonId, competitionId]);
    const firstMatchId = firstMatch.rows[0]!.local_id;
    const firstSchedule = await pool.query<{ scheduled_at: Date }>("SELECT scheduled_at FROM matches WHERE id=$1", [firstMatchId]);

    // Admin authority wins over a later provider refresh of the same field.
    await pool.query("INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,is_admin_override) VALUES('match',$1,'schedule','admin_correction',true)", [firstMatchId]);
    payload = matchdayPayload("21:00", "21:15");
    const refreshResponse = await app.inject({ method: "POST", url: previewPath, headers, payload: body });
    assert.equal(refreshResponse.statusCode, 200, refreshResponse.payload);
    const refresh = refreshResponse.json<{ previewId: string; digest: string; applicable: boolean; plan: { matches: Array<{ externalId: string; action: string }> } }>();
    assert.equal(refresh.applicable, true);
    assert.deepEqual(refresh.plan.matches.map((match) => [match.externalId, match.action]).sort(), [
      ["9000001", "review"],
      ["9000002", "update"],
    ]);
    const refreshApply = await app.inject({ method: "POST", url: applyPath, headers, payload: { previewId: refresh.previewId, digest: refresh.digest, idempotencyKey: "csi-mobile-vertical-02", confirm: true } });
    assert.equal(refreshApply.statusCode, 200, refreshApply.payload);
    const refreshOutcome = refreshApply.json<{ updatedMatches: number; deferredMatches: number }>();
    assert.equal(refreshOutcome.updatedMatches, 1);
    assert.equal(refreshOutcome.deferredMatches, 1);
    const preserved = await pool.query<{ scheduled_at: Date }>("SELECT scheduled_at FROM matches WHERE id=$1", [firstMatchId]);
    assert.equal(preserved.rows[0]!.scheduled_at.toISOString(), firstSchedule.rows[0]!.scheduled_at.toISOString());
    assert.equal(requests.length, 2);

    // Admin publication is the only step that exposes the imported calendar.
    await pool.query("UPDATE matches SET published_at=now()");
    const publicResponse = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
    assert.equal(publicResponse.statusCode, 200, publicResponse.payload);
    const publicMatches = publicResponse.json<{ scheduled: Array<{ opponentName: string; status: string; isOfficial: boolean; competitionName: string | null }>; toBeScheduled: unknown[] }>();
    assert.deepEqual(publicMatches.scheduled.map((match) => match.opponentName).sort(), ["Squadra Beta", "Squadra Gamma"]);
    assert.equal(publicMatches.scheduled.find((match) => match.opponentName === "Squadra Gamma")?.status, "completed");
    assert.equal(publicMatches.toBeScheduled.length, 0);
  } finally {
    await app.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
