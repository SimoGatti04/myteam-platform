import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { MobileCsiClient, csiGroupKey, type MobileFetchLike } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const campaignPolicy = {
  enabled: true as const,
  campaignId: "offline-mobile-preview-test",
  scope: { committeeCode: "0001", sportCode: "G0001", competitionCode: "C0001", groupCode: "F" },
  operations: ["discover", "snapshot"] as const,
  expiresAt: "2030-11-22T13:00:00.000Z",
  automaticSync: false as const,
};
const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
const expectedMigrations = (): string[] =>
  readdirSync(migrationsDirectory).filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name)).sort();
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

/**
 * Synthetic `mobile-api` calendar body shaped exactly like the observed
 * `incontro_list` payload. No real team, person or identifier is used.
 */
function matchdayPayload(kickoffs: { a: string; b: string; c: string }): unknown {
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
            ORA_EFFETTIVA: kickoffs.a,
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
            ORA_EFFETTIVA: kickoffs.b,
            CG_NOME: "Palestra Ospiti",
            Risultato_finale_squadra1: "0",
            Risultato_finale_squadra2: "2",
            _RisultatoUfficialeInserito: 1,
          },
        ],
      },
      G002: {
        DATA_CALENDARIO: "27/09/2026",
        INCONTRO_AR: "Andata giornata 2",
        INCONTRO_NumeroGiornata: "2",
        incontri_list: [
          {
            INCONTRO: "9000003",
            SQUADRA1: "1001",
            SQUADRA1_NOME: "Squadra Alfa",
            SQUADRA2: "4004",
            SQUADRA2_NOME: "Squadra Delta",
            DATA_CALENDARIO: "27/09/2026",
            ORA_EFFETTIVA: kickoffs.c,
            CG_NOME: "Palestra Comunale",
            _RisultatoUfficialeInserito: 0,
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
  let payload = matchdayPayload({ a: "18:30", b: "20:45", c: "19:15" });
  const fetchImpl: MobileFetchLike = async (requestUrl, init) => {
    requests.push({ url: requestUrl, headers: init.headers });
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  const mobileClient = new MobileCsiClient({ fetchImpl, maxRequests: 4 });
  // The html transport is authorised only so the surface-separation assertion
  // can reach the namespace guard; this stub fails the test if it is ever used.
  const forbiddenDocumentClient = {
    acquire: async () => {
      throw new Error("web-html transport must not be used in this test");
    },
    stopReason: () => null,
    clearCache: () => undefined,
  };
  const app = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    csiHtmlNetworkEnabled: true,
    csiMobileNetworkEnabled: true,
    csiMobileCampaignPolicy: campaignPolicy,
    csiMobileCooldownSeconds: 0,
    csiMobileClient: mobileClient,
    csiDocumentClient: forbiddenDocumentClient,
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

    const body = { seasonId, competitionId, appVersion: "0.0.0-test", segreteria: "0000", timeZone: "Europe/Rome" };
    const previewPath = "/api/v1/admin/integrations/csi/mobile/sync-preview";
    const bindingPath = `/api/v1/admin/integrations/csi/bindings/${seasonId}/${competitionId}`;
    const mobileScope = { comitato: "0001", campionato: "C0001", gruppo: "G0001", girone: "F" };
    const mobileBinding = {
      seasonSegment: "26",
      mobileScope,
      expectedStandingsRows: 2,
      ourTeam: { namespace: "mobile-team-code", value: "1001", confidence: "observed" },
      enabled: true,
    };
    assert.equal((await app.inject({ method: "POST", url: previewPath, payload: body })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: previewPath, headers: { authorization: "Bearer forbidden" }, payload: body })).statusCode, 403);

    // No approved binding yet: the preview fails closed before any acquisition.
    assert.equal((await app.inject({ method: "POST", url: previewPath, headers, payload: body })).statusCode, 404);
    // A mobile scope may never be stored with a web-html team namespace.
    assert.equal((await app.inject({
      method: "PUT", url: bindingPath, headers,
      payload: { ...mobileBinding, ourTeam: { namespace: "team-slug", value: "1001", confidence: "observed" } },
    })).statusCode, 400);
    // A disabled binding stays unusable.
    assert.equal((await app.inject({ method: "PUT", url: bindingPath, headers, payload: { ...mobileBinding, enabled: false } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: previewPath, headers, payload: body })).statusCode, 409);

    const bindingResponse = await app.inject({ method: "PUT", url: bindingPath, headers, payload: mobileBinding });
    assert.equal(bindingResponse.statusCode, 200, bindingResponse.payload);
    const binding = bindingResponse.json<{ canonicalSourceUrl: string; groupKey: string; competitionSegment: string }>();
    assert.equal(binding.canonicalSourceUrl, "csi-mobile-api:incontro_list:0001/C0001/G0001/F");
    assert.equal(binding.groupKey, "0001/C0001/G0001/F");
    assert.equal(binding.competitionSegment, "C0001");
    assert.equal(requests.length, 0, "binding configuration must never reach the provider");

    const missingTimeZone = await app.inject({ method: "POST", url: previewPath, headers, payload: { seasonId, competitionId, appVersion: "0.0.0-test", segreteria: "0000" } });
    assert.equal(missingTimeZone.statusCode, 422, missingTimeZone.payload);
    assert.equal(missingTimeZone.json<{ error: string }>().error, "cutoff_time_zone_missing");
    const invalidTimeZone = await app.inject({ method: "POST", url: previewPath, headers, payload: { ...body, timeZone: "Mars/Olympus" } });
    assert.equal(invalidTimeZone.statusCode, 422, invalidTimeZone.payload);
    assert.equal(invalidTimeZone.json<{ error: string }>().error, "cutoff_time_zone_invalid");
    assert.equal(requests.length, 0, "missing or invalid time zones must fail before acquiring a lease or making a request");

    const previewResponse = await app.inject({ method: "POST", url: previewPath, headers, payload: body });
    assert.equal(previewResponse.statusCode, 200, previewResponse.payload);
    const preview = previewResponse.json<{
      previewId: string; digest: string; applicable: boolean; mappingStatus: string; partial: boolean;
      acquisition: { surface: string; operation: string; requestPath: string; status: number; timeZone: string };
      plan: { teams: Array<{ externalId: string; name: string; action: string }>; matches: Array<{ externalId: string; action: string; reasons: string[] }>; safeMatchCount: number };
    }>();
    assert.equal(preview.mappingStatus, "mapped");
    assert.equal(preview.applicable, true);
    assert.equal(preview.partial, false);
    assert.equal(preview.acquisition.surface, "mobile-api");
    assert.equal(preview.acquisition.operation, "incontro_list");
    assert.equal(preview.acquisition.requestPath, "/risultati.php");
    assert.equal(preview.acquisition.status, 200);
    assert.equal(preview.acquisition.timeZone, "Europe/Rome");
    assert.deepEqual(preview.plan.matches.map((match) => [match.externalId, match.action]).sort(), [
      ["9000001", "create"],
      ["9000002", "create"],
      ["9000003", "create"],
    ]);

    // The review plan now carries the provider-published team name next to the
    // opaque code, so the Admin UI never has to show a bare identifier.
    assert.deepEqual(preview.plan.teams.map((team) => [team.externalId, team.name]).sort(), [
      ["mobile:2002", "Squadra Beta"],
      ["mobile:3003", "Squadra Gamma"],
      ["mobile:4004", "Squadra Delta"],
    ]);

    // The acquisition used only the fixed anonymous parameter set: no cookie,
    // no authorization header, no personal-identifier query value - and the
    // scope came from the approved binding, not from the request.
    assert.equal(requests.length, 1);
    const requested = new URL(requests[0]!.url);
    assert.equal(requested.searchParams.get("CODGRUPPO"), "G0001");
    assert.equal(requested.searchParams.get("GIRONE"), "F");
    assert.equal(requested.searchParams.get("TACSICodiceComitato"), "0001");
    assert.equal(`${requested.origin}${requested.pathname}`, "https://ws.mycsi.it/risultati.php");
    assert.deepEqual([...requested.searchParams.keys()].sort(), [
      "AppVersion", "CODGRUPPO", "CODICE_CAMPIONATO", "CODICE_SEGRETERIA", "GIRONE", "TACSICodiceComitato", "action",
    ]);
    assert.deepEqual(requests[0]!.headers, { accept: "application/json" });

    const stored = await pool.query<{ provenance: string; snapshot: { standings: unknown; teams: Array<{ externalId: string; crestUrl: string | null }> } }>(
      "SELECT provenance,snapshot FROM csi_import_previews WHERE id=$1", [preview.previewId]);
    assert.equal(stored.rows[0]?.provenance, "server_acquired");
    assert.equal(stored.rows[0]?.snapshot.standings, null);
    assert.deepEqual(stored.rows[0]?.snapshot.teams.map((team) => team.externalId).sort(), ["mobile:2002", "mobile:3003", "mobile:4004"]);
    assert.deepEqual(stored.rows[0]?.snapshot.teams.map((team) => team.crestUrl), [null, null, null]);

    // Cached binding-scoped catalog: real provider labels, zero extra fetches.
    const catalogResponse = await app.inject({ method: "GET", url: `/api/v1/admin/integrations/csi/mobile/bindings/${seasonId}/${competitionId}/catalog`, headers });
    assert.equal(catalogResponse.statusCode, 200, catalogResponse.payload);
    const catalog = catalogResponse.json<{
      surface: string;
      seasonLabel: string;
      competitionName: string;
      scope: Record<string, string>;
      sourceReference: string;
      ourTeam: { code: string; name: string | null };
      participants: Array<{ code: string; name: string; crestUrl: null }>;
      stale: boolean;
      diagnostics: Array<{ code: string }>;
    }>();
    assert.equal(catalog.surface, "mobile-api");
    assert.equal(catalog.sourceReference, binding.canonicalSourceUrl);
    assert.deepEqual(catalog.scope, mobileScope);
    assert.deepEqual(catalog.participants, [
      { code: "2002", name: "Squadra Beta", crestUrl: null },
      { code: "4004", name: "Squadra Delta", crestUrl: null },
      { code: "3003", name: "Squadra Gamma", crestUrl: null },
    ]);
    assert.deepEqual(catalog.ourTeam, { code: "1001", name: null });
    assert.equal(catalog.stale, false);
    assert.ok(catalog.diagnostics.some((item) => item.code === "our_team_name_not_in_cached_snapshot"));
    assert.equal(requests.length, 1, "the cached catalog must never touch the provider");

    const applyPath = "/api/v1/admin/integrations/csi/apply";
    const applyPayload = { previewId: preview.previewId, digest: preview.digest, idempotencyKey: "csi-mobile-vertical-01", confirm: true };
    const appliedResponse = await app.inject({ method: "POST", url: applyPath, headers, payload: applyPayload });
    assert.equal(appliedResponse.statusCode, 200, appliedResponse.payload);
    const applied = appliedResponse.json<{ applied: boolean; createdOpponents: number; createdMatches: number; createdResults: number; standingRevision: number | null }>();
    assert.equal(applied.applied, true);
    assert.equal(applied.createdOpponents, 3);
    assert.equal(applied.createdMatches, 3);
    assert.equal(applied.createdResults, 1);
    assert.equal(applied.standingRevision, null);
    const retried = await app.inject({ method: "POST", url: applyPath, headers, payload: applyPayload });
    assert.equal(retried.statusCode, 200, retried.payload);
    assert.deepEqual(retried.json(), applied);
    assert.equal(Number((await pool.query("SELECT count(*) FROM matches")).rows[0]?.count), 3);
    assert.equal(Number((await pool.query("SELECT count(*) FROM opponents")).rows[0]?.count), 3);

    const aliases = await pool.query<{ entity_type: string; external_id: string }>("SELECT entity_type,external_id FROM csi_external_ids ORDER BY external_id");
    assert.deepEqual(aliases.rows.map((row) => [row.entity_type, row.external_id]), [
      ["match", "9000001"],
      ["match", "9000002"],
      ["match", "9000003"],
      ["opponent", "mobile:2002"],
      ["opponent", "mobile:3003"],
      ["opponent", "mobile:4004"],
    ]);
    const firstMatch = await pool.query<{ local_id: string }>(
      "SELECT local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id='9000001'", [seasonId, competitionId]);
    const firstMatchId = firstMatch.rows[0]!.local_id;
    const firstSchedule = await pool.query<{ scheduled_at: Date }>("SELECT scheduled_at FROM matches WHERE id=$1", [firstMatchId]);

    // Admin authority (set through the existing admin route) wins over a later
    // provider refresh of the same field.
    const override = await app.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/overrides", headers,
      payload: { entityType: "match", entityId: firstMatchId, field: "schedule", reason: "owner schedule decision" },
    });
    assert.equal(override.statusCode, 200, override.payload);
    payload = matchdayPayload({ a: "21:00", b: "21:30", c: "21:15" });
    // Source authority only replaces an equal-priority field with a strictly
    // newer observation, so this refresh must be measurably later.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const refreshResponse = await app.inject({ method: "POST", url: previewPath, headers, payload: body });
    assert.equal(refreshResponse.statusCode, 200, refreshResponse.payload);
    const refresh = refreshResponse.json<{ previewId: string; digest: string; applicable: boolean; plan: { matches: Array<{ externalId: string; action: string }> } }>();
    assert.equal(refresh.applicable, true);
    assert.deepEqual(refresh.plan.matches.map((match) => [match.externalId, match.action]).sort(), [
      ["9000001", "review"],
      ["9000002", "review"],
      ["9000003", "update"],
    ]);
    const refreshApply = await app.inject({ method: "POST", url: applyPath, headers, payload: { previewId: refresh.previewId, digest: refresh.digest, idempotencyKey: "csi-mobile-vertical-02", confirm: true } });
    assert.equal(refreshApply.statusCode, 200, refreshApply.payload);
    const refreshOutcome = refreshApply.json<{ updatedMatches: number; updatedResults: number; deferredMatches: number }>();
    assert.equal(refreshOutcome.updatedMatches, 1, "only the non-overridden scheduled match is rescheduled");
    // The provisional local result on 9000002 requires review; the overridden
    // schedule on 9000001 is also deferred. No result is silently overwritten.
    assert.equal(refreshOutcome.updatedResults, 0);
    assert.equal(refreshOutcome.deferredMatches, 2);
    const preserved = await pool.query<{ scheduled_at: Date }>("SELECT scheduled_at FROM matches WHERE id=$1", [firstMatchId]);
    assert.equal(preserved.rows[0]!.scheduled_at.toISOString(), firstSchedule.rows[0]!.scheduled_at.toISOString());
    assert.equal(requests.length, 2);

    // Cross-scope protection: a preview built for the previous approved scope
    // can no longer be applied once the binding points somewhere else.
    const stalePreviewResponse = await app.inject({ method: "POST", url: previewPath, headers, payload: body });
    assert.equal(stalePreviewResponse.statusCode, 200, stalePreviewResponse.payload);
    const stale = stalePreviewResponse.json<{ previewId: string; digest: string }>();
    const rotated = await app.inject({
      method: "PUT", url: bindingPath, headers,
      payload: { ...mobileBinding, mobileScope: { ...mobileScope, girone: "G" } },
    });
    assert.equal(rotated.statusCode, 200, rotated.payload);
    const staleApply = await app.inject({ method: "POST", url: applyPath, headers, payload: { previewId: stale.previewId, digest: stale.digest, idempotencyKey: "csi-mobile-vertical-03", confirm: true } });
    assert.equal(staleApply.statusCode, 409, staleApply.payload);
    assert.equal(staleApply.json<{ error: string }>().error, "csi_preview_binding_mismatch");
    // Restore the approved scope for the rest of the scenario.
    assert.equal((await app.inject({ method: "PUT", url: bindingPath, headers, payload: mobileBinding })).statusCode, 200);

    // Surface separation: an html binding never authorises the mobile surface.
    const webSeasonId = randomUUID();
    const webCompetitionId = randomUUID();
    const webUrl = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/";
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI web season','2026-07-01','2027-06-30')", [webSeasonId]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI web league','league',true)", [webCompetitionId]);
    const webBinding = await app.inject({
      method: "PUT", url: `/api/v1/admin/integrations/csi/bindings/${webSeasonId}/${webCompetitionId}`, headers,
      payload: {
        seasonSegment: "26",
        competitionSegment: "C203",
        groupKey: csiGroupKey(webUrl),
        expectedStandingsRows: 2,
        ourTeam: { namespace: "team-slug", value: "015", confidence: "observed" },
        canonicalSourceUrl: webUrl,
        enabled: true,
      },
    });
    assert.equal(webBinding.statusCode, 200, webBinding.payload);
    const mobileOnWeb = await app.inject({ method: "POST", url: previewPath, headers, payload: { seasonId: webSeasonId, competitionId: webCompetitionId, appVersion: "0.0.0-test" } });
    assert.equal(mobileOnWeb.statusCode, 409, mobileOnWeb.payload);
    assert.equal(mobileOnWeb.json<{ error: string }>().error, "csi_mobile_binding_mismatch");
    const htmlOnMobile = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers, payload: { seasonId, competitionId } });
    assert.equal(htmlOnMobile.statusCode, 409, htmlOnMobile.payload);
    assert.equal(htmlOnMobile.json<{ error: string }>().error, "csi_mobile_binding_mismatch");
    assert.equal(requests.length, 3, "surface mismatches never reach the provider");

    // Admin publication is the only step that exposes the imported calendar.
    await pool.query("UPDATE matches SET published_at=now()");
    const publicResponse = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
    assert.equal(publicResponse.statusCode, 200, publicResponse.payload);
    const publicMatches = publicResponse.json<{ scheduled: Array<{ opponentName: string; status: string; isOfficial: boolean; competitionName: string | null }>; toBeScheduled: unknown[] }>();
    assert.deepEqual(publicMatches.scheduled.map((match) => match.opponentName).sort(), ["Squadra Beta", "Squadra Delta", "Squadra Gamma"]);
    assert.equal(publicMatches.scheduled.find((match) => match.opponentName === "Squadra Gamma")?.status, "completed");
    assert.equal(publicMatches.toBeScheduled.length, 0);
  } finally {
    await app.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
