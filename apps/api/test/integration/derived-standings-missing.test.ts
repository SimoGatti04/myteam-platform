import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("public standings treat D6 missing markers as metadata without removing ranks or recorded values", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `standings_missing_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  const [zulu, alpha, charlie] = [randomUUID(), randomUUID(), randomUUID()];
  const firstMatchId = randomUUID();
  const noResultMatchId = randomUUID();
  const actor = "standings-missing-admin";
  const headers = { authorization: "Bearer standings-missing-admin" };

  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const testPool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    pool = testPool;
    await applyMigrations(testPool);

    const createTestApp = () => createApp({
      logger: false,
      pool: testPool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer standings-missing-admin") return { subject: actor };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    app = createTestApp();
    await app.ready();

    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO team_profile (id,name,current_season_id,published_at) VALUES (1,'MAPI',$1,clock_timestamp())", [seasonId]);
    await pool.query("INSERT INTO competitions (id,season_id,name,category,is_official) VALUES ($1,$2,'League','league',true)", [competitionId, seasonId]);
    await pool.query(
      `INSERT INTO competition_participants (id,competition_id,display_name)
       VALUES ($1,$4,'Zulu'),($2,$4,'Alpha'),($3,$4,'Charlie')`,
      [zulu, alpha, charlie, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, zulu]);
    await pool.query("INSERT INTO competition_rule_sets (competition_id,updated_by) VALUES ($1,$2)", [competitionId, actor]);

    const insertResult = async (id: string, home: string, away: string, homeScore: number, awayScore: number) => {
      await pool!.query(
        `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,scheduled_at,status,published_at)
         VALUES ($1,$2,$3,$4,$5,true,clock_timestamp(),'completed',clock_timestamp())`,
        [id, seasonId, competitionId, home, away],
      );
      await pool!.query(
        `INSERT INTO match_results (match_id,team_score,opponent_score,home_score,away_score,recorded_by)
         VALUES ($1,$2,$3,$2,$3,$4)`,
        [id, homeScore, awayScore, actor],
      );
    };
    await insertResult(firstMatchId, zulu, alpha, 2, 0);
    await insertResult(randomUUID(), alpha, charlie, 1, 0);
    await insertResult(randomUUID(), charlie, zulu, 0, 1);
    await pool.query(
      `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,scheduled_at,status,published_at)
       VALUES ($1,$2,$3,$4,$5,true,clock_timestamp(),'completed',clock_timestamp())`,
      [noResultMatchId, seasonId, competitionId, alpha, charlie],
    );

    const path = `/seasons/${seasonId}/competitions/${competitionId}/standings/current`;
    const admin = await app.inject({ method: "GET", url: `/api/v1/admin${path}`, headers });
    assert.equal(admin.statusCode, 200, admin.body);
    const adminRanks = new Map(admin.json<{ standing: { rows: Array<{ participantId: string; rank: number }> } }>()
      .standing.rows.map((row) => [row.participantId, row.rank]));

    const baselinePublic = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    assert.equal(baselinePublic.statusCode, 200, baselinePublic.body);
    const baselineRows = new Map(baselinePublic.json<{
      standing: { rows: Array<{ participantId: string; played: number; points: number; rank: number | null }> }
    }>().standing.rows.map((row) => [row.participantId, row]));
    const markUnknownResultMissing = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: noResultMatchId, category: "result", mode: "missing", reason: "Scheduled match has no result yet",
    } });
    assert.equal(markUnknownResultMissing.statusCode, 200, markUnknownResultMissing.body);
    const unknownResultProjection = (await app.inject({ method: "GET", url: `/api/v1/public${path}` })).json<{
      standing: { rankingAvailable: boolean; isIncomplete: boolean; incompleteCategories: string[]; rows: Array<{ participantId: string; played: number; points: number; rank: number | null }> }
    }>().standing;
    assert.equal(unknownResultProjection.rankingAvailable, true);
    assert.equal(unknownResultProjection.isIncomplete, true);
    assert.ok(unknownResultProjection.incompleteCategories.includes("result"));
    for (const row of unknownResultProjection.rows) {
      const baseline = baselineRows.get(row.participantId)!;
      assert.deepEqual([row.played, row.points, row.rank], [baseline.played, baseline.points, baseline.rank],
        "a missing marker on an unrecorded result must not invent values or change the ranking");
      assert.equal(row.rank, adminRanks.get(row.participantId));
    }
    const clearUnknownResultMissing = await app.inject({ method: "DELETE", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: noResultMatchId, category: "result",
    } });
    assert.equal(clearUnknownResultMissing.statusCode, 200, clearUnknownResultMissing.body);

    const markResultMissing = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: firstMatchId, category: "result", mode: "missing", reason: "Result not yet verified",
    } });
    assert.equal(markResultMissing.statusCode, 200, markResultMissing.body);

    const afterResultMissing = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    assert.equal(afterResultMissing.statusCode, 200, afterResultMissing.body);
    const resultMissingStanding = afterResultMissing.json<{
      standing: { rankingAvailable: boolean; isIncomplete: boolean; incompleteCategories: string[]; rows: Array<{ participantId: string; points: number; rank: number | null }> }
    }>().standing;
    assert.equal(resultMissingStanding.rankingAvailable, true);
    assert.equal(resultMissingStanding.isIncomplete, true);
    assert.ok(resultMissingStanding.incompleteCategories.includes("result"));
    assert.equal(resultMissingStanding.rows.find((row) => row.participantId === zulu)?.points, 6);
    for (const row of resultMissingStanding.rows) assert.equal(row.rank, adminRanks.get(row.participantId));

    const markPointsMissing = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "standings", subjectId: zulu,
      fieldName: "points", mode: "missing", reason: "Points pending verification",
    } });
    assert.equal(markPointsMissing.statusCode, 200, markPointsMissing.body);

    const afterPointsMissing = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    const pointsMissingStanding = afterPointsMissing.json<{
      standing: { rankingAvailable: boolean; isIncomplete: boolean; incompleteCategories: string[]; rows: Array<{ participantId: string; points: number; rank: number | null }> }
    }>().standing;
    assert.equal(pointsMissingStanding.rankingAvailable, true);
    assert.equal(pointsMissingStanding.isIncomplete, true);
    assert.ok(pointsMissingStanding.incompleteCategories.includes("standings"));
    assert.equal(pointsMissingStanding.rows.find((row) => row.participantId === zulu)?.points, 6);
    for (const row of pointsMissingStanding.rows) assert.equal(row.rank, adminRanks.get(row.participantId));

    const markStandingsMissing = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "standings", mode: "missing", reason: "Standings pending verification",
    } });
    assert.equal(markStandingsMissing.statusCode, 200, markStandingsMissing.body);

    const afterStandingsMissing = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    const standingsMissingStanding = afterStandingsMissing.json<{
      standing: { rankingAvailable: boolean; isIncomplete: boolean; rows: Array<{ participantId: string; rank: number | null }> }
    }>().standing;
    assert.equal(standingsMissingStanding.rankingAvailable, true);
    assert.equal(standingsMissingStanding.isIncomplete, true);
    assert.equal(standingsMissingStanding.rows.length, 3);
    for (const row of standingsMissingStanding.rows) assert.equal(row.rank, adminRanks.get(row.participantId));

    await app.close();
    app = createTestApp();
    await app.ready();
    const afterRestart = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    assert.equal(afterRestart.statusCode, 200, afterRestart.body);
    const restartedStanding = afterRestart.json<{
      standing: { rankingAvailable: boolean; rows: Array<{ participantId: string; rank: number | null }> }
    }>().standing;
    assert.equal(restartedStanding.rankingAvailable, true);
    assert.equal(restartedStanding.rows.length, 3);
    for (const row of restartedStanding.rows) assert.equal(row.rank, adminRanks.get(row.participantId));
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
