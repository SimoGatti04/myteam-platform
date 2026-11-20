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

test("derived standings include third-party and active LIVE scores, exclude cancelled/postponed and recalculate", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `standings_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  const [teamA, teamB, teamC] = [randomUUID(), randomUUID(), randomUUID()];
  const firstMatchId = randomUUID();
  const thirdPartyMatchId = randomUUID();
  const liveMatchId = randomUUID();
  const postponedMatchId = randomUUID();
  const cancelledMatchId = randomUUID();
  const actor = "standings-admin";
  const headers = { authorization: "Bearer standings-admin" };

  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: true,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer standings-admin") return { subject: actor };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();

    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO team_profile (id,name,current_season_id,published_at) VALUES (1,'MAPI', $1, clock_timestamp())", [seasonId]);
    await pool.query(
      "INSERT INTO competitions (id,season_id,name,category,is_official,number_of_periods,period_duration_seconds) VALUES ($1,$2,'League','league',true,2,1200)",
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id,competition_id,display_name)
       VALUES ($1,$4,'MAPI'),($2,$4,'Boreale'),($3,$4,'Aurora')`, [teamA, teamB, teamC, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, teamA]);
    await pool.query("INSERT INTO competition_rule_sets (competition_id,updated_by) VALUES ($1,$2)", [competitionId, actor]);

    const insertMatch = async (id: string, home: string, away: string, status: string) => pool!.query(
      `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,scheduled_at,status,published_at)
       VALUES ($1,$2,$3,$4,$5,true,clock_timestamp(),$6,clock_timestamp())`,
      [id, seasonId, competitionId, home, away, status],
    );
    await insertMatch(firstMatchId, teamA, teamB, "completed");
    await insertMatch(thirdPartyMatchId, teamB, teamC, "completed");
    await insertMatch(liveMatchId, teamA, teamC, "scheduled");
    await insertMatch(postponedMatchId, teamA, teamC, "postponed");
    await insertMatch(cancelledMatchId, teamA, teamB, "cancelled");
    await pool.query(
      `INSERT INTO match_results (match_id,team_score,opponent_score,home_score,away_score,recorded_by)
       VALUES ($1,1,0,1,0,$3),($2,2,0,2,0,$3)`, [firstMatchId, thirdPartyMatchId, actor],
    );

    const acquiredResponse = await app.inject({ method: "POST", url: "/api/v1/admin/live/acquire", headers,
      payload: { matchId: liveMatchId, clientId: "standings-test-client" } });
    assert.equal(acquiredResponse.statusCode, 201, acquiredResponse.body);
    const owner = acquiredResponse.json<{ sessionId: string; clientId: string; possessionProof: string }>();
    const liveHeaders = {
      ...headers,
      "x-live-session-id": owner.sessionId,
      "x-live-client-id": owner.clientId,
      "x-live-possession-proof": owner.possessionProof,
    };
    const started = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: liveHeaders,
      payload: { commandId: randomUUID(), matchId: liveMatchId, sessionId: owner.sessionId, clientId: owner.clientId,
        expectedClockRevision: 0, kind: "start", periodIndex: 1 } });
    assert.equal(started.statusCode, 201, started.body);
    const scored = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/match-score", headers: liveHeaders,
      payload: { commandId: randomUUID(), matchId: liveMatchId, teamScore: 2, opponentScore: 1 } });
    assert.equal(scored.statusCode, 201, scored.body);

    const adminUrl = `/api/v1/admin/seasons/${seasonId}/competitions/${competitionId}/standings/current`;
    const publicUrl = `/api/v1/public/seasons/${seasonId}/competitions/${competitionId}/standings/current`;
    const getAdmin = async () => {
      const response = await app!.inject({ method: "GET", url: adminUrl, headers });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<{ standing: { hasMissingResults: boolean; rows: Array<Record<string, any>> } }>().standing;
    };
    let standing = await getAdmin();
    assert.equal(standing.hasMissingResults, false);
    const rows = new Map(standing.rows.map((row) => [row.participantId, row]));
    assert.deepEqual(
      [rows.get(teamA)?.played, rows.get(teamA)?.wins, rows.get(teamA)?.goalsFor, rows.get(teamA)?.goalsAgainst, rows.get(teamA)?.points],
      [2, 2, 3, 1, 6],
    );
    assert.deepEqual(
      [rows.get(teamB)?.played, rows.get(teamB)?.wins, rows.get(teamB)?.losses, rows.get(teamB)?.goalsFor, rows.get(teamB)?.points],
      [2, 1, 1, 2, 3],
    );
    assert.deepEqual(
      [rows.get(teamC)?.played, rows.get(teamC)?.losses, rows.get(teamC)?.goalsFor, rows.get(teamC)?.goalsAgainst, rows.get(teamC)?.points],
      [2, 2, 1, 4, 0],
    );

    const publicResponse = await app.inject({ method: "GET", url: publicUrl });
    assert.equal(publicResponse.statusCode, 200, publicResponse.body);
    const visibleStanding = publicResponse.json<{ standing: { rankingAvailable: boolean; rows: Array<{ rank: number | null }> } }>().standing;
    assert.equal(visibleStanding.rows.length, 3);
    assert.equal(visibleStanding.rankingAvailable, true);
    const hideScorerOnly = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: firstMatchId, category: "goals", fieldName: "scorer", mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hideScorerOnly.statusCode, 200, hideScorerOnly.body);
    const scorerHidden = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; rows: Array<{ rank: number | null }> }
    }>().standing;
    assert.equal(scorerHidden.rankingAvailable, true);
    assert.ok(scorerHidden.rows.every(({ rank }) => rank !== null));
    const hiddenScore = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: firstMatchId, category: "result", fieldName: "home_score", mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hiddenScore.statusCode, 200, hiddenScore.body);
    const hiddenRankResponse = await app.inject({ method: "GET", url: publicUrl });
    assert.equal(hiddenRankResponse.statusCode, 200, hiddenRankResponse.body);
    const hiddenRank = hiddenRankResponse.json<{ standing: { basis: string; rankingAvailable: boolean; isIncomplete: boolean; rows: Array<{ participantId: string; rank: number | null; played: number }> } }>().standing;
    assert.equal(hiddenRank.basis, "public_visible_subset");
    assert.equal(hiddenRank.rankingAvailable, false);
    assert.equal(hiddenRank.isIncomplete, true);
    assert.deepEqual(hiddenRank.rows.map((row) => row.rank), [null, null, null]);
    const partialPlayed = new Map(hiddenRank.rows.map((row) => [row.participantId, row.played]));
    assert.deepEqual([partialPlayed.get(teamA), partialPlayed.get(teamB), partialPlayed.get(teamC)], [1, 1, 2]);
    const markResultMissing = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: thirdPartyMatchId, category: "result", mode: "missing", reason: "Not verified",
    } });
    assert.equal(markResultMissing.statusCode, 200, markResultMissing.body);
    const missingResultProjection = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; isIncomplete: boolean; rows: Array<{ participantId: string; played: number }> }
    }>().standing;
    assert.equal(missingResultProjection.rankingAvailable, false);
    assert.equal(missingResultProjection.isIncomplete, true);
    const missingPlayed = new Map(missingResultProjection.rows.map(({ participantId, played }) => [participantId, played]));
    assert.deepEqual([missingPlayed.get(teamA), missingPlayed.get(teamB), missingPlayed.get(teamC)], [1, 0, 1]);
    const hideCompetitionResults = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "result", mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hideCompetitionResults.statusCode, 200, hideCompetitionResults.body);
    const clearNarrowOverride = await app.inject({ method: "DELETE", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: firstMatchId, category: "result", fieldName: "home_score",
    } });
    assert.equal(clearNarrowOverride.statusCode, 200, clearNarrowOverride.body);
    const broaderRuleStillApplies = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; rows: Array<{ rank: number | null }> }
    }>().standing;
    assert.equal(broaderRuleStillApplies.rankingAvailable, false);
    assert.ok(broaderRuleStillApplies.rows.every(({ rank }) => rank === null));
    const hidePoints = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "standings", subjectId: teamB,
      fieldName: "points", mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hidePoints.statusCode, 200, hidePoints.body);
    const hiddenPoints = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; rows: Array<{ participantId: string; points: number | null; rank: number | null }> }
    }>().standing;
    assert.equal(hiddenPoints.rankingAvailable, false);
    assert.ok(hiddenPoints.rows.every((row) => row.rank === null));
    assert.equal(hiddenPoints.rows.find((row) => row.participantId === teamB)?.points, null);
    const hideParticipant = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "standings", subjectId: teamC,
      mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hideParticipant.statusCode, 200, hideParticipant.body);
    const withoutHiddenParticipant = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; rows: Array<{ participantId: string; rank: number | null }> }
    }>().standing;
    assert.equal(withoutHiddenParticipant.rankingAvailable, false);
    assert.deepEqual(new Set(withoutHiddenParticipant.rows.map(({ participantId }) => participantId)), new Set([teamA, teamB]));
    assert.ok(withoutHiddenParticipant.rows.every(({ rank }) => rank === null));
    const hideAllStandings = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "competition", scopeId: competitionId, category: "standings", mode: "hidden", reason: "Privacy test",
    } });
    assert.equal(hideAllStandings.statusCode, 200, hideAllStandings.body);
    const noStandings = (await app.inject({ method: "GET", url: publicUrl })).json<{
      standing: { rankingAvailable: boolean; rows: unknown[] }
    }>().standing;
    assert.equal(noStandings.rankingAvailable, false);
    assert.deepEqual(noStandings.rows, []);
    const oldAlias = await app.inject({ method: "GET", url: `/public/v1/seasons/${seasonId}/competitions/${competitionId}/standings/current` });
    assert.equal(oldAlias.statusCode, 200, oldAlias.body);

    const corrected = await app.inject({ method: "PUT", url: `/api/v1/admin/matches/${firstMatchId}/result`, headers,
      payload: { homeScore: 0, awayScore: 1, reason: "Correct official score" } });
    assert.equal(corrected.statusCode, 200, corrected.body);
    standing = await getAdmin();
    const correctedRows = new Map(standing.rows.map((row) => [row.participantId, row]));
    assert.deepEqual([correctedRows.get(teamA)?.points, correctedRows.get(teamB)?.points], [3, 6]);

    const rules = await app.inject({ method: "PUT", url: `/api/v1/admin/seasons/${seasonId}/competitions/${competitionId}/standings/rules`, headers,
      payload: { pointsWin: 2, pointsDraw: 1, pointsLoss: 0, tiebreakPriority: ["goal_difference", "goals_for", "wins", "head_to_head"] } });
    assert.equal(rules.statusCode, 200, rules.body);
    const adjustment = await app.inject({ method: "POST", url: `/api/v1/admin/seasons/${seasonId}/competitions/${competitionId}/standings/adjustments`, headers,
      payload: { participantId: teamB, pointsDelta: -1, reason: "Approved competition penalty" } });
    assert.equal(adjustment.statusCode, 201, adjustment.body);
    standing = await getAdmin();
    const finalRows = new Map(standing.rows.map((row) => [row.participantId, row]));
    assert.deepEqual([finalRows.get(teamA)?.basePoints, finalRows.get(teamA)?.points], [2, 2]);
    assert.deepEqual([finalRows.get(teamB)?.basePoints, finalRows.get(teamB)?.pointsAdjustment, finalRows.get(teamB)?.points], [4, -1, 3]);

    await app.close(); app = undefined;
    app = createApp({ logger: false, pool, liveAcquireEnabled: true,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer standings-admin") return { subject: actor };
        throw new DomainError(401, "invalid_access_token");
      } });
    await app.ready();
    const afterRestart = await app.inject({ method: "GET", url: adminUrl, headers });
    assert.equal(afterRestart.statusCode, 200, afterRestart.body);
    assert.deepEqual(afterRestart.json<{ standing: { rows: unknown[] } }>().standing.rows, standing.rows);
    const publicAfterRestart = await app.inject({ method: "GET", url: publicUrl });
    assert.equal(publicAfterRestart.statusCode, 200, publicAfterRestart.body);
    const restartedProjection = publicAfterRestart.json<{ standing: { rankingAvailable: boolean; rows: unknown[] } }>().standing;
    assert.equal(restartedProjection.rankingAvailable, false);
    assert.deepEqual(restartedProjection.rows, []);
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("public standings hide head-to-head ranks when a deciding mini-table result is hidden", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `standings_h2h_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  const [zulu, alpha, charlie, delta] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const hiddenMatchId = randomUUID();
  const actor = "standings-h2h-admin";
  const headers = { authorization: "Bearer standings-h2h-admin" };

  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer standings-h2h-admin") return { subject: actor };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();

    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO team_profile (id,name,current_season_id,published_at) VALUES (1,'MAPI',$1,clock_timestamp())", [seasonId]);
    await pool.query("INSERT INTO competitions (id,season_id,name,category,is_official) VALUES ($1,$2,'League','league',true)", [competitionId, seasonId]);
    await pool.query(
      `INSERT INTO competition_participants (id,competition_id,display_name)
       VALUES ($1,$5,'Zulu'),($2,$5,'Alpha'),($3,$5,'Charlie'),($4,$5,'Delta')`,
      [zulu, alpha, charlie, delta, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, zulu]);
    await pool.query("INSERT INTO competition_rule_sets (competition_id,updated_by) VALUES ($1,$2)", [competitionId, actor]);

    const insertResult = async (home: string, away: string, homeScore: number, awayScore: number, matchId = randomUUID()) => {
      await pool!.query(
        `INSERT INTO matches (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,scheduled_at,status,published_at)
         VALUES ($1,$2,$3,$4,$5,true,clock_timestamp(),'completed',clock_timestamp())`,
        [matchId, seasonId, competitionId, home, away],
      );
      await pool!.query(
        `INSERT INTO match_results (match_id,team_score,opponent_score,home_score,away_score,recorded_by)
         VALUES ($1,$2,$3,$2,$3,$4)`,
        [matchId, homeScore, awayScore, actor],
      );
      return matchId;
    };
    await insertResult(zulu, alpha, 1, 0, hiddenMatchId);
    await insertResult(charlie, zulu, 1, 0);
    await insertResult(alpha, charlie, 1, 0);
    await insertResult(zulu, delta, 0, 0);
    await insertResult(alpha, delta, 0, 0);

    const path = `/seasons/${seasonId}/competitions/${competitionId}/standings/current`;
    const admin = await app.inject({ method: "GET", url: `/api/v1/admin${path}`, headers });
    assert.equal(admin.statusCode, 200, admin.body);
    const adminStanding = admin.json<{ standing: { rows: Array<{ participantId: string; rank: number | null; played: number; wins: number; draws: number; losses: number; goalsFor: number; goalsAgainst: number; goalDifference: number; points: number }> } }>().standing;
    const adminRows = new Map(adminStanding.rows.map((row) => [row.participantId, row]));
    const zuluRow = adminRows.get(zulu)!;
    const alphaRow = adminRows.get(alpha)!;
    assert.deepEqual(
      [zuluRow.played, zuluRow.wins, zuluRow.draws, zuluRow.losses, zuluRow.goalsFor, zuluRow.goalsAgainst, zuluRow.goalDifference, zuluRow.points],
      [alphaRow.played, alphaRow.wins, alphaRow.draws, alphaRow.losses, alphaRow.goalsFor, alphaRow.goalsAgainst, alphaRow.goalDifference, alphaRow.points],
    );
    assert.ok(zuluRow.rank! < alphaRow.rank!, "head-to-head should decide Zulu over Alpha");

    const hideDecidingResult = await app.inject({ method: "PUT", url: "/api/v1/admin/visibility", headers, payload: {
      scopeType: "match", scopeId: hiddenMatchId, category: "result", mode: "hidden", reason: "Hide head-to-head input",
    } });
    assert.equal(hideDecidingResult.statusCode, 200, hideDecidingResult.body);
    const publicResponse = await app.inject({ method: "GET", url: `/api/v1/public${path}` });
    assert.equal(publicResponse.statusCode, 200, publicResponse.body);
    const publicStanding = publicResponse.json<{
      standing: { rankingAvailable: boolean; rows: Array<{ participantId: string; rank: number | null }> }
    }>().standing;
    assert.equal(publicStanding.rankingAvailable, false);
    assert.ok(publicStanding.rows.every((row) => row.rank === null));
    assert.deepEqual(publicStanding.rows.map((row) => row.participantId), [alpha, charlie, delta, zulu]);
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
