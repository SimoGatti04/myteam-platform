/**
 * Deterministic replay of REAL CSI captures through createApp + PostgreSQL.
 *
 * - HTML comes only from the gitignored capture manifest; the DocumentClient
 *   stub refuses any URL that was not captured (no network).
 * - Scope identifiers are derived from the capture and parsed snapshot; nothing
 *   about MAPI, Bergamo, football or a season is hardcoded.
 * - The imported scope is a fresh ephemeral schema + random UUID rows created
 *   here; it never touches the live preview database.
 * - Publishing is never expected: the mapper keeps source statuses unmarked and
 *   the apply path must not publish or promote anything.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { csiGroupKey, CSI_PROFILE_LIVE_V1, defaultCsiSourceConfig, mapCsiSnapshotToCore, runCsiSync, type CsiSnapshot, type DocumentClient } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";
import {
  competitionSegmentFor,
  disparateRealGroups,
  realGroupFixtures,
  locatorFor,
  realFixturesAvailable,
  stubDocumentClient,
  type RealFixtureEntry,
  type StubCapture,
} from "../helpers/csi-real-fixtures.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required for the real-capture integration replay");
}
const skip = !databaseUrl
  ? "TEST_DATABASE_URL absent: isolated loopback *_test PostgreSQL required"
  : !realFixturesAvailable()
    ? "real CSI capture packages/integrations/fixtures/csi-real-local is absent (gitignored QA fixture)"
    : false;

const adminHeaders = { authorization: "Bearer test-admin" };
const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
const expectedMigrations = (): string[] =>
  readdirSync(migrationsDirectory).filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name)).sort();

/**
 * The captured HTML keeps its manifest metadata untouched. Only the acquisition
 * timestamp reported to the pipeline is replayed at test time, because the API
 * rejects snapshots older than 24h; content bytes (and their sha256) still come
 * exclusively from the capture. No network access happens here.
 */
function replayAcquisition(capture: StubCapture, observedAt: string): DocumentClient {
  return {
    async acquire(url: string) {
      const document = await capture.client.acquire(url);
      return { ...document, fetchedAt: observedAt };
    },
    stopReason() { return capture.client.stopReason(); },
    clearCache() {},
  };
}

interface ParsedGroup {
  entry: RealFixtureEntry;
  snapshot: CsiSnapshot;
  ourTeam: { namespace: "team-slug"; value: string; confidence: "observed" | "derived" };
  ourTeamName: string;
  competitionSegment: string;
  groupKey: string;
  canonicalSourceUrl: string;
}

async function parseRealGroup(entry: RealFixtureEntry): Promise<ParsedGroup> {
  const url = new URL(entry.requestUrl).toString();
  const rawCapture = stubDocumentClient([entry]);
  const rawDocument = await rawCapture.client.acquire(url);
  assert.equal(Buffer.byteLength(rawDocument.body), entry.bytes, `${entry.id}: captured bytes unchanged`);
  assert.equal(rawDocument.bytes, entry.bytes, `${entry.id}: manifest byte count unchanged`);
  const contentSha256 = createHash("sha256").update(rawDocument.body).digest("hex");
  const rereadCapture = stubDocumentClient([entry]);
  const reread = await rereadCapture.client.acquire(url);
  assert.equal(createHash("sha256").update(reread.body).digest("hex"), contentSha256, `${entry.id}: replay bytes are deterministic`);
  const capture = stubDocumentClient([entry]);
  const observedAt = new Date().toISOString();
  const run = await runCsiSync({
    client: replayAcquisition(capture, observedAt),
    config: { ...defaultCsiSourceConfig(), enabled: true },
    locator: locatorFor(entry),
    profile: CSI_PROFILE_LIVE_V1,
    now: new Date(`${entry.fetchedAt.slice(0, 10)}T12:00:00.000Z`),
  });
  assert.equal(capture.requested.length, 1, `${entry.id}: exactly one captured document, no live GET`);
  assert.equal(capture.requested[0] === url, true, `${entry.id}: captured locator preserved without live GET`);
  assert.equal(run.snapshot.fetchedAt, observedAt, "replay reports its own observation time");
  assert.equal(run.snapshot.locator.url === url, true, `${entry.id}: parsed locator preserves the captured URL`);
  assert.equal(run.assessment.importable, true);
  const team = run.snapshot.teams.find((item) => (item.identifiers ?? []).some((id) => id.namespace === "team-slug"));
  assert.ok(team, `${entry.id}: parsed roster must publish a team identity`);
  const identifier = (team.identifiers ?? []).find((id) => id.namespace === "team-slug")!;
  return {
    entry,
    snapshot: run.snapshot,
    ourTeam: { namespace: "team-slug", value: identifier.value, confidence: identifier.confidence as "observed" | "derived" },
    ourTeamName: team.name,
    competitionSegment: competitionSegmentFor(entry),
    groupKey: csiGroupKey(run.snapshot.locator.url),
    canonicalSourceUrl: new URL(entry.requestUrl).toString(),
  };
}

test("REAL captures: safe schedules import while unmarked scores remain deferred", { skip }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  assert.ok(!/preview/i.test(url.pathname), "the live preview database is never a test target");

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_real_${randomUUID().replaceAll("-", "")}`;
  let closeApp: (() => Promise<void>) | null = null;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  try {
    const applied = await applyMigrations(pool);
    assert.deepEqual(applied, expectedMigrations(), "fresh schema applies the complete current migration chain");
    assert.ok(applied.includes("0010-remove-admin-color-palette.sql"), "the approved palette removal stays in the applied chain");
    const assetColumns = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND ((table_name='opponents' AND column_name='crest_url') OR (table_name='matches' AND column_name='venue'))`,
    );
    assert.deepEqual(assetColumns.rows.map((row) => `${row.table_name}.${row.column_name}`).sort(), ["matches.venue", "opponents.crest_url"]);
    const [firstEntry, secondEntry] = disparateRealGroups();
    const groups = realGroupFixtures();
    const thirdEntry = groups.find((entry) => entry.locator.seasonSegment === "24");
    const fourthEntry = groups.find((entry) => entry.requestPath.includes("/Pallavolo/"));
    assert.ok(thirdEntry, "captured 2024/25 case is present");
    assert.ok(fourthEntry, "captured volleyball case is present");
    const [first, second, third, fourth] = await Promise.all([
      parseRealGroup(firstEntry), parseRealGroup(secondEntry), parseRealGroup(thirdEntry), parseRealGroup(fourthEntry),
    ]);

    const malformed2024 = mapCsiSnapshotToCore(third.snapshot, {
      season: { id: randomUUID(), seasonSegment: "25" },
      competition: { id: randomUUID(), competitionSegment: third.competitionSegment, groupKey: third.groupKey, expectedStandingsRows: third.snapshot.teams.length },
      ourTeam: third.ourTeam,
    });
    assert.equal(malformed2024.status, "rejected", "2024/25 data cannot be rebound to a different season");
    assert.ok(malformed2024.diagnostics.some((item) => item.code === "scope_binding_mismatch"));
    const malformedVolleyball = mapCsiSnapshotToCore(fourth.snapshot, {
      season: { id: randomUUID(), seasonSegment: fourth.snapshot.locator.seasonSegment! },
      competition: { id: randomUUID(), competitionSegment: `${fourth.competitionSegment}-mismatch`, groupKey: fourth.groupKey, expectedStandingsRows: fourth.snapshot.teams.length },
      ourTeam: fourth.ourTeam,
    });
    assert.equal(malformedVolleyball.status, "rejected", "volleyball data cannot be rebound to a different competition");
    assert.ok(malformedVolleyball.diagnostics.some((item) => item.code === "scope_binding_mismatch"));

    const appCapture = stubDocumentClient([firstEntry, secondEntry]);
    const csiDocumentClient = replayAcquisition(appCapture, new Date().toISOString());
    const app = createApp({
      logger: false,
      pool,
      csiIngestionEnabled: true,
      csiHtmlNetworkEnabled: true,
      csiDocumentClient,
      verifyAdminToken: async (header) => {
        if (header !== "Bearer test-admin") throw new DomainError(401, "authentication_required");
        return { subject: "qa:csi-real-replay" };
      },
    });
    closeApp = () => app.close();

    const importOne = async (group: ParsedGroup) => {
      const seasonId = randomUUID();
      const competitionId = randomUUID();
      await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,$2,'2025-07-01','2027-06-30')", [seasonId, `${group.snapshot.locator.seasonSegment} QA replay`]);
      await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,$2,'league',true)", [competitionId, `QA replay ${group.entry.id}`]);
      const bindingPath = `/api/v1/admin/integrations/csi/bindings/${seasonId}/${competitionId}`;
      const bindingBody = {
        seasonSegment: group.snapshot.locator.seasonSegment!,
        competitionSegment: group.competitionSegment,
        groupKey: group.groupKey,
        expectedStandingsRows: group.snapshot.teams.length,
        ourTeam: group.ourTeam,
        canonicalSourceUrl: group.canonicalSourceUrl,
        enabled: true,
      };
      assert.equal((await app.inject({ method: "PUT", url: bindingPath, headers: adminHeaders, payload: bindingBody })).statusCode, 200);
      assert.equal((await app.inject({ method: "PUT", url: bindingPath, headers: adminHeaders, payload: bindingBody })).statusCode, 200);
      const coreMap = mapCsiSnapshotToCore(group.snapshot, {
        season: { id: seasonId, seasonSegment: group.snapshot.locator.seasonSegment! },
        competition: { id: competitionId, competitionSegment: group.competitionSegment, groupKey: group.groupKey, expectedStandingsRows: group.snapshot.teams.length },
        ourTeam: group.ourTeam,
      });
      assert.equal(coreMap.status, "mapped", JSON.stringify(coreMap.diagnostics));
      assert.ok(coreMap.snapshot);
      const safeMatches = coreMap.snapshot.matches.filter((match) => match.result === null || match.result.status === "official" || match.result.status === "provisional");
      const reviewedMatches = coreMap.snapshot.matches.filter((match) => match.result !== null && (match.result.status === "unknown" || match.result.status === "unmarked"));

      const previewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers: adminHeaders, payload: { seasonId, competitionId } });
      assert.equal(previewResponse.statusCode, 200, `${group.entry.id}: sync-preview returned ${previewResponse.statusCode}`);
      const preview = previewResponse.json<{
        previewId: string; digest: string; mappingStatus: string; applicable: boolean; manualReviewOnly: boolean; partial: boolean;
        safeMatchCount: number; reviewMatchCount: number; reviewReasons: string[];
        plan: { matches: Array<{ externalId: string; action: string; reasons: string[] }>; standings: { action: string } };
      }>();
      assert.equal(preview.mappingStatus, "mapped");
      assert.equal(preview.safeMatchCount, safeMatches.length);
      assert.equal(preview.reviewMatchCount, reviewedMatches.length);
      assert.equal(preview.plan.matches.filter((match) => match.action === "create" || match.action === "update").length, safeMatches.length);
      assert.equal(preview.plan.matches.filter((match) => match.action === "review").length, reviewedMatches.length);
      assert.equal(preview.plan.standings.action, "skip", "unknown standings status is never imported as a table");

      if (safeMatches.length === 0) {
        assert.equal(preview.applicable, false, `${group.entry.id}: no safe subset means review-only`);
        assert.equal(preview.manualReviewOnly, true);
        assert.equal(preview.partial, true);
        assert.ok(preview.reviewReasons.includes("result_status_review_required"));
        const refused = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: adminHeaders, payload: { previewId: preview.previewId, digest: preview.digest, idempotencyKey: `qa-real-${group.entry.id}`, confirm: true } });
        assert.equal(refused.statusCode, 409);
        assert.equal(refused.json<{ error: string }>().error, "csi_result_status_review_required");
      } else {
        assert.equal(preview.applicable, true, "only safe records are applicable");
        assert.equal(preview.manualReviewOnly, false);
        assert.equal(preview.partial, reviewedMatches.length > 0 || coreMap.snapshot.standings !== null);
        assert.ok(reviewedMatches.length > 0, "positive partial fixture includes unverified scores held for review");
        assert.ok(preview.reviewReasons.includes("result_status_review_required"));
        const applyPayload = { previewId: preview.previewId, digest: preview.digest, idempotencyKey: `qa-real-${group.entry.id}`, confirm: true };
        const appliedResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: adminHeaders, payload: applyPayload });
        assert.equal(appliedResponse.statusCode, 200, `${group.entry.id}: apply returned ${appliedResponse.statusCode}: ${JSON.stringify(appliedResponse.payload)}`);
        const applied = appliedResponse.json<{ applied: boolean; partial: boolean; deferredMatches: number; reviewReasons: string[]; createdOpponents: number; createdMatches: number; createdResults: number; standingRevision: number | null }>();
        assert.equal(applied.applied, true);
        assert.equal(applied.partial, true);
        assert.equal(applied.deferredMatches, reviewedMatches.length);
        assert.ok(applied.reviewReasons.includes("result_status_review_required"));
        assert.equal(applied.createdMatches, safeMatches.length);
        assert.equal(applied.createdResults, 0, "unmarked/unknown results never persist");
        assert.equal(applied.standingRevision, null);
        const retry = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: adminHeaders, payload: applyPayload });
        assert.equal(retry.statusCode, 200);
        assert.deepEqual(retry.json(), applied, "same idempotency key replays the recorded partial outcome");
        return { seasonId, competitionId, preview, applied, coreSnapshot: coreMap.snapshot, safeMatches, reviewedMatches };
      }
      return { seasonId, competitionId, preview, applied: null, coreSnapshot: coreMap.snapshot, safeMatches, reviewedMatches };
    };

    const one = await importOne(first);
    const two = await importOne(second);
    assert.notEqual(one.seasonId, two.seasonId);
    assert.notEqual(one.competitionId, two.competitionId);
    assert.ok(one.safeMatches.length > 0, "first real group has future/no-result matches to import");
    assert.equal(two.safeMatches.length, 0, "second real season group remains review-only because captured scores are unmarked");
    assert.equal(two.preview.applicable, false);
    assert.ok(one.applied && two.applied === null);
    const otherScopeAliases = await pool.query("SELECT count(*)::int AS n FROM csi_external_ids WHERE season_id=$1 AND competition_id=$2", [two.seasonId, two.competitionId]);
    assert.equal(otherScopeAliases.rows[0]?.n, 0, "review-only second scope receives no cross-scope alias writes");

    const expectedSafeIds = new Set(one.safeMatches.map((match) => match.externalId));
    const importedMatchAliases = await pool.query<{ external_id: string; local_id: string }>("SELECT external_id,local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 ORDER BY external_id", [one.seasonId, one.competitionId]);
    assert.deepEqual(new Set(importedMatchAliases.rows.map((row) => row.external_id)), expectedSafeIds, "only the mapped no-result safe subset is imported");
    const importedRows = await pool.query<{ id: string; external_id: string; scheduled_at: Date; venue: string | null; published_at: Date | null }>(
      `SELECT m.id,e.external_id,m.scheduled_at,m.venue,m.published_at FROM csi_external_ids e JOIN matches m ON m.id=e.local_id
       WHERE e.entity_type='match' AND e.season_id=$1 AND e.competition_id=$2 ORDER BY e.external_id`, [one.seasonId, one.competitionId]);
    assert.equal(importedRows.rowCount, one.safeMatches.length);
    const unverifiedResults = await pool.query("SELECT count(*)::int AS n FROM match_results mr JOIN matches m ON m.id=mr.match_id WHERE m.season_id=$1 AND m.competition_id=$2", [one.seasonId, one.competitionId]);
    assert.equal(unverifiedResults.rows[0]?.n, 0, "unmarked scores are never persisted even when schedules are applied");
    const privateStandings = await pool.query("SELECT count(*)::int AS n FROM competition_standings WHERE season_id=$1 AND competition_id=$2", [one.seasonId, one.competitionId]);
    assert.equal(privateStandings.rows[0]?.n, 0, "unknown standings are not imported");
    const safeById = new Map(one.safeMatches.map((match) => [match.externalId, match]));
    for (const row of importedRows.rows) {
      const source = safeById.get(row.external_id)!;
      assert.equal(row.published_at, null, "CSI import never publishes");
      assert.equal(row.scheduled_at.toISOString(), new Date(source.scheduledAt!).toISOString());
      assert.equal(row.venue, source.venue ?? null, "only source-observed venue is persisted");
    }
    const selectedTeamIds = new Set(one.safeMatches.map((match) => match.opponentExternalId));
    const sourceTeams = new Map(one.coreSnapshot.teams.map((team) => [team.externalId, team]));
    const importedOpponents = await pool.query<{ external_id: string; crest_url: string | null }>(
      `SELECT e.external_id,o.crest_url FROM csi_external_ids e JOIN opponents o ON o.id=e.local_id
       WHERE e.entity_type='opponent' AND e.season_id=$1 AND e.competition_id=$2 ORDER BY e.external_id`, [one.seasonId, one.competitionId]);
    assert.deepEqual(new Set(importedOpponents.rows.map((row) => row.external_id)), selectedTeamIds, "only opponents referenced by safe fixtures are resolved");
    for (const row of importedOpponents.rows) assert.equal(row.crest_url, sourceTeams.get(row.external_id)?.crestUrl ?? null);
    const authority = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM csi_field_authority WHERE entity_type='match' AND field_name='schedule' AND source_reference=$1`, [one.coreSnapshot.sourceReference]);
    assert.equal(authority.rows[0]?.n, one.safeMatches.length, "schedule source provenance is recorded for every safe fixture");
    const venueAuthority = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM csi_field_authority WHERE entity_type='match' AND field_name='venue' AND source_reference=$1`, [one.coreSnapshot.sourceReference]);
    assert.equal(venueAuthority.rows[0]?.n, one.safeMatches.filter((match) => match.venue).length);
    const crestAudits = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE operation='csi_crest_set'");
    assert.ok(crestAudits.rows[0]!.n > 0, "persisted logos are audited");
    const resultRows = await pool.query("SELECT count(*)::int AS n FROM match_results");
    assert.equal(resultRows.rows[0]!.n, 0, "no unmarked score is persisted");
    const secondScopeMatches = await pool.query("SELECT count(*)::int AS n FROM matches WHERE season_id=$1 AND competition_id=$2", [two.seasonId, two.competitionId]);
    assert.equal(secondScopeMatches.rows[0]!.n, 0, "all-unmarked season stays write-free");

    // Re-preview the same source. Add ephemeral admin corrections first; newer CSI observations must not overwrite them.
    const protectedMatch = one.safeMatches.find((match) => match.venue !== null)!;
    const protectedAlias = importedMatchAliases.rows.find((row) => row.external_id === protectedMatch.externalId)!;
    const protectedOpponentId = importedOpponents.rows.find((row) => row.external_id === protectedMatch.opponentExternalId)!;
    const adminTime = await pool.query<{ scheduled_at: Date }>("UPDATE matches SET scheduled_at=scheduled_at + interval '1 day',venue='Admin QA venue' WHERE id=$1 RETURNING scheduled_at", [protectedAlias.local_id]);
    const overrideCrest = "https://live.centrosportivoitaliano.it/assets/admin-qa-crest.png";
    await pool.query("UPDATE opponents SET crest_url=$2 WHERE id=(SELECT local_id FROM csi_external_ids WHERE entity_type='opponent' AND external_id=$1 AND season_id=$3 AND competition_id=$4)", [protectedMatch.opponentExternalId, overrideCrest, one.seasonId, one.competitionId]);
    await pool.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override)
      VALUES('match',$1,'schedule','admin_correction','qa-admin-override',now(),true),('match',$1,'venue','admin_correction','qa-admin-override',now(),true)
      ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind='admin_correction',source_reference='qa-admin-override',observed_at=now(),is_admin_override=true`, [protectedAlias.local_id]);
    await pool.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override)
      VALUES('opponent',$1,'crest','admin_correction','qa-admin-override',now(),true)
      ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind='admin_correction',source_reference='qa-admin-override',observed_at=now(),is_admin_override=true`, [protectedOpponentId.external_id]);
    const repeatedPreviewResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers: adminHeaders, payload: { seasonId: one.seasonId, competitionId: one.competitionId } });
    assert.equal(repeatedPreviewResponse.statusCode, 200);
    const repeatedPreview = repeatedPreviewResponse.json<{ previewId: string; digest: string; applicable: boolean; manualReviewOnly: boolean; partial: boolean; safeMatchCount: number; reviewMatchCount: number; plan: { matches: Array<{ externalId: string; action: string; reasons: string[] }> } }>();
    assert.equal(repeatedPreview.applicable, false, "a repeat with no higher-authority changes is a no-op, not a second apply");
    assert.equal(repeatedPreview.manualReviewOnly, true);
    assert.equal(repeatedPreview.safeMatchCount, 0);
    assert.equal(repeatedPreview.partial, true);
    assert.ok(repeatedPreview.reviewMatchCount >= one.reviewedMatches.length + 1, "unmarked results and admin-overridden schedule remain deferred");
    assert.equal(repeatedPreview.plan.matches.find((match) => match.externalId === protectedMatch.externalId)?.action, "review");
    const repeatRun = await pool.query("SELECT count(*)::int AS n FROM csi_import_runs WHERE idempotency_key='qa-real-repeat-import'");
    assert.equal(repeatRun.rows[0]?.n, 0, "review-only repeat preview is not applied");
    const protectedState = await pool.query<{ scheduled_at: Date; venue: string | null }>("SELECT scheduled_at,venue FROM matches WHERE id=$1", [protectedAlias.local_id]);
    assert.equal(protectedState.rows[0]?.scheduled_at.toISOString(), adminTime.rows[0]?.scheduled_at.toISOString());
    assert.equal(protectedState.rows[0]?.venue, "Admin QA venue");
    const crestState = await pool.query<{ crest_url: string | null }>("SELECT crest_url FROM opponents WHERE id=(SELECT local_id FROM csi_external_ids WHERE entity_type='opponent' AND external_id=$1 AND season_id=$2 AND competition_id=$3)", [protectedMatch.opponentExternalId, one.seasonId, one.competitionId]);
    assert.equal(crestState.rows[0]?.crest_url, overrideCrest);
    const afterRepeatCount = await pool.query("SELECT count(*)::int AS n FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2", [one.seasonId, one.competitionId]);
    assert.equal(afterRepeatCount.rows[0]?.n, one.safeMatches.length);

    // All requests are fixture-stubbed; there was one GET per preview and none escaped the manifest.
    assert.equal(appCapture.requested.length, 3);
    const capturedUrls = new Set([firstEntry, secondEntry].map((entry) => new URL(entry.requestUrl).toString()));
    assert.equal(appCapture.requested.every((requested) => capturedUrls.has(requested)), true);

    // Fail-closed: a wrong expected roster size yields review-only, and apply refuses it.
    const failSeason = randomUUID();
    const failCompetition = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'QA replay fail-closed','2025-07-01','2027-06-30')", [failSeason]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'QA replay fail-closed','league',true)", [failCompetition]);
    const failPath = `/api/v1/admin/integrations/csi/bindings/${failSeason}/${failCompetition}`;
    assert.equal((await app.inject({ method: "PUT", url: failPath, headers: adminHeaders, payload: {
      seasonSegment: first.snapshot.locator.seasonSegment,
      competitionSegment: first.competitionSegment,
      groupKey: first.groupKey,
      expectedStandingsRows: first.snapshot.teams.length + 1,
      ourTeam: first.ourTeam,
      canonicalSourceUrl: first.canonicalSourceUrl,
      enabled: true,
    } })).statusCode, 200);
    const rejectedResponse = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/sync-preview", headers: adminHeaders, payload: { seasonId: failSeason, competitionId: failCompetition } });
    assert.equal(rejectedResponse.statusCode, 200);
    const rejected = rejectedResponse.json<{ previewId: string; digest: string; mappingStatus: string; applicable: boolean; manualReviewOnly: boolean; diagnostics: Array<{ code: string }> }>();
    assert.equal(rejected.mappingStatus, "rejected");
    assert.equal(rejected.applicable, false);
    assert.equal(rejected.manualReviewOnly, true);
    assert.ok(rejected.diagnostics.some((item) => item.code === "team_roster_incomplete"));
    const refusedApply = await app.inject({ method: "POST", url: "/api/v1/admin/integrations/csi/apply", headers: adminHeaders, payload: { previewId: rejected.previewId, digest: rejected.digest, idempotencyKey: "qa-real-fail-closed", confirm: true } });
    assert.equal(refusedApply.statusCode, 409);
    assert.equal(refusedApply.json<{ error: string }>().error, "csi_mapping_review_required");
    const onlyPositiveImport = await pool.query("SELECT count(*)::int AS n FROM csi_import_runs");
    assert.equal(onlyPositiveImport.rows[0].n, 1, "only the successful positive partial apply records an import run");
  } finally {
    if (closeApp !== null) await closeApp();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
