import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import type { ActiveLiveSession } from "../../src/domain/live-session-ownership.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("A2.3 goal to score is atomic, idempotent and keeps admin corrections authoritative", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "goal/score integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const scorerId = randomUUID();
    const assistId = randomUUID();
    const matchId = randomUUID();
    const thirdPartyMatchId = randomUUID();
    const competitionId = randomUUID();
    const thirdPartyCompetitionId = randomUUID();
    const thirdPartyHomeId = randomUUID();
    const thirdPartyAwayId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `goal-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "Goal opponent"]);
    await pool.query("INSERT INTO players (id, display_name) VALUES ($1, 'Scorer One'), ($2, 'Assist Two')", [scorerId, assistId]);
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official, number_of_periods, period_duration_seconds)
       VALUES ($1, $2, 'Three period league', 'league', true, 3, 1800)`,
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official)
       VALUES ($1, $2, 'Third party league', 'league', true)`,
      [thirdPartyCompetitionId, seasonId],
    );
    for (const [id, suffix] of [[matchId, "one"], [thirdPartyMatchId, "three"]] as const) {
      await pool.query(
        `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status)
         VALUES ($1, $2, $3, $4, true, now(), 'scheduled')`,
        [id, seasonId, opponentId, suffix === "three" ? thirdPartyCompetitionId : competitionId],
      );
    }
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, source_kind)
       VALUES ($1, $3, 'Third home', 'admin_entry'), ($2, $3, 'Third away', 'admin_entry')`,
      [thirdPartyHomeId, thirdPartyAwayId, thirdPartyCompetitionId],
    );
    await pool.query(
      `UPDATE matches SET home_participant_id = $2, away_participant_id = $3 WHERE id = $1`,
      [thirdPartyMatchId, thirdPartyHomeId, thirdPartyAwayId],
    );

    const createLineup = async (
      match: string,
      subjects: Array<{ player: string | null; extra?: { first: string; last: string } }>,
    ) => {
      const lineupId = randomUUID();
      await pool!.query(
        `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
         VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'fixture')`,
        [lineupId, match],
      );
      const ids: string[] = [];
      for (const [index, subject] of subjects.entries()) {
        const subjectId = randomUUID();
        await pool!.query(
          `INSERT INTO match_lineup_subjects (id, match_id, player_id, extra_first_name, extra_last_name)
           VALUES ($1, $2, $3, $4, $5)`,
          [subjectId, match, subject.player, subject.extra?.first ?? null, subject.extra?.last ?? null],
        );
        await pool!.query(
          `INSERT INTO match_lineup_entries
             (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
           VALUES ($1, $2, $3, $4, $5, true, false)`,
          [lineupId, match, subject.player, subjectId, index],
        );
        ids.push(subjectId);
      }
      return ids;
    };
    const [scorerSubjectId, assistSubjectId, extraSubjectId] = await createLineup(matchId, [
      { player: scorerId },
      { player: assistId },
      { player: null, extra: { first: "Extra", last: "Player" } },
    ]);
    const [thirdPartySubjectId] = await createLineup(thirdPartyMatchId, [{ player: scorerId }]);

    const rawProof = randomBytes(32).toString("base64url");
    const session: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId,
      ownerSubject: "verified-admin-a",
      clientId: "ios-device-a",
      possessionProofHash: createHash("sha256").update(rawProof, "utf8").digest("hex"),
      state: "active",
      startedAt: new Date().toISOString(),
    };
    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    assert.equal((await ownership.acquireIfEmpty(session)).acquired, true);
    const proofHeaders = {
      "x-live-session-id": session.sessionId,
      "x-live-client-id": session.clientId,
      "x-live-possession-proof": rawProof,
    };

    const startApp = async () => {
      const instance = createApp({
        logger: false,
        pool: pool!,
        liveAcquireEnabled: false,
        verifyAdminToken: async (authorization) => {
          if (authorization === "Bearer admin") return { subject: "verified-admin-a" };
          throw new DomainError(401, "invalid_access_token");
        },
      });
      await instance.ready();
      return instance;
    };
    app = await startApp();
    const postEvent = (
      match: string,
      commandId: string,
      payload: Record<string, unknown>,
      headers: Record<string, string> = proofHeaders,
    ) => app!.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/match-events",
      headers: { authorization: "Bearer admin", ...headers },
      payload: { commandId, matchId: match, kind: "match.event", payload },
    });
    const scoreOf = async (match: string) => (await pool!.query<{
      team_score: number; opponent_score: number; revision: number; source_kind: string;
    }>("SELECT team_score, opponent_score, revision, source_kind FROM match_results WHERE match_id = $1", [match])).rows[0];

    // Two concurrent retries of the same command keep exactly one event and 1-0.
    const concurrentCommandId = randomUUID();
    const concurrentPayload = {
      kind: "goal", creditedSide: "team", periodIndex: 1, minute: 3, scorerSubjectId,
    };
    const [left, right] = await Promise.all([
      postEvent(matchId, concurrentCommandId, concurrentPayload),
      postEvent(matchId, concurrentCommandId, concurrentPayload),
    ]);
    assert.deepEqual([left.statusCode, right.statusCode].sort(), [200, 201]);
    assert.equal(left.json<{ receiptId: string }>().receiptId, right.json<{ receiptId: string }>().receiptId);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_events WHERE match_id = $1", [matchId],
    )).rows[0]?.count, 1);
    assert.deepEqual(await scoreOf(matchId), {
      team_score: 1, opponent_score: 0, revision: 1, source_kind: "live_goal",
    });

    // The opponent's own goal is credited to MAPI without a player attribution: 2-0.
    const ownGoal = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", subtype: "own_goal",
      periodIndex: 1, minute: 10,
    });
    assert.equal(ownGoal.statusCode, 201, ownGoal.body);
    assert.deepEqual(ownGoal.json<{ score: unknown }>().score, {
      teamScore: 2, opponentScore: 0, homeScore: null, awayScore: null, revision: 2,
    });
    const ownGoalRow = (await pool.query<{
      team_side: string; credited_side: string; subtype: string; scorer_subject_id: string | null; source_kind: string;
    }>(
      `SELECT team_side, credited_side, subtype, scorer_subject_id, source_kind
       FROM match_events WHERE match_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [matchId],
    )).rows[0];
    assert.deepEqual(ownGoalRow, {
      team_side: "opponent", credited_side: "team", subtype: "own_goal",
      scorer_subject_id: null, source_kind: "live_command",
    });

    // Penalty with a known scorer and an explicitly unknown minute.
    const penalty = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", subtype: "penalty",
      periodIndex: 1, minute: null, scorerSubjectId: scorerSubjectId,
    });
    assert.equal(penalty.statusCode, 201, penalty.body);
    assert.deepEqual(penalty.json<{ score: unknown }>().score, {
      teamScore: 3, opponentScore: 0, homeScore: null, awayScore: null, revision: 3,
    });
    assert.equal((await pool.query<{ minute: number | null }>(
      "SELECT minute FROM match_events WHERE match_id = $1 AND subtype = 'penalty'", [matchId],
    )).rows[0]?.minute, null);

    // Assist by an extra subject: the assist identity is resolved and exposed.
    const assisted = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", subtype: "regular",
      periodIndex: 2, minute: 5, scorerSubjectId, assistSubjectId: extraSubjectId,
    });
    assert.equal(assisted.statusCode, 201, assisted.body);
    const assistedAck = assisted.json<{
      receiptId: string; score: { teamScore: number; opponentScore: number };
    }>();
    assert.equal(assistedAck.score.teamScore, 4);
    const assistedEvents = await app.inject({
      method: "GET", url: `/api/v1/admin/matches/${matchId}/events`, headers: { authorization: "Bearer admin" },
    });
    assert.equal(assistedEvents.statusCode, 200, assistedEvents.body);
    const assistedDto = assistedEvents.json<Array<{
      id: string; assistSubject: { subjectId: string; displayName: string; playerId: string | null } | null;
    }>>().find((event) => event.id === assistedAck.receiptId);
    assert.deepEqual(assistedDto?.assistSubject, {
      subjectId: extraSubjectId, playerId: null, displayName: "Extra Player",
    });

    // Third configured period is accepted, a fourth one fails closed.
    const thirdPeriod = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", periodIndex: 3, minute: 1, scorerSubjectId,
    });
    assert.equal(thirdPeriod.statusCode, 201, thirdPeriod.body);
    const fourthPeriod = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", periodIndex: 4, minute: 1, scorerSubjectId,
    });
    assert.equal(fourthPeriod.statusCode, 409, fourthPeriod.body);
    assert.deepEqual(fourthPeriod.json(), { error: "match_event_period_limit_reached" });

    // Unknown time is valid and still increments the credited side.
    const untimed = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", scorerSubjectId,
    });
    assert.equal(untimed.statusCode, 201, untimed.body);
    assert.deepEqual(await scoreOf(matchId), {
      team_score: 6, opponent_score: 0, revision: 6, source_kind: "live_goal",
    });

    // An admin correction replaces the baseline instead of recounting events.
    const corrected = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/matches/${matchId}/result`,
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: { teamScore: 3, opponentScore: 0, reason: "correzione baseline" },
    });
    assert.equal(corrected.statusCode, 200, corrected.body);
    const correctedBody = corrected.json<{
      matchId: string; teamScore: number; opponentScore: number; homeScore: number | null;
      awayScore: number | null; revision: number; sourceKind: string; recordedAt: string; updatedAt: string;
    }>();
    assert.deepEqual(
      {
        matchId: correctedBody.matchId, teamScore: correctedBody.teamScore,
        opponentScore: correctedBody.opponentScore, homeScore: correctedBody.homeScore,
        awayScore: correctedBody.awayScore, revision: correctedBody.revision,
        sourceKind: correctedBody.sourceKind,
      },
      {
        matchId, teamScore: 3, opponentScore: 0, homeScore: null, awayScore: null,
        revision: 7, sourceKind: "admin_entry",
      },
    );
    const afterCorrection = await postEvent(matchId, randomUUID(), {
      kind: "goal", creditedSide: "team", periodIndex: 2, minute: 30, scorerSubjectId,
    });
    assert.equal(afterCorrection.statusCode, 201, afterCorrection.body);
    assert.deepEqual(await scoreOf(matchId), {
      team_score: 4, opponent_score: 0, revision: 8, source_kind: "live_goal",
    });
    const resultAudit = (await pool.query<{ operation: string; source_kind: string }>(
      `SELECT operation, source_kind FROM audit_events
       WHERE entity_type = 'match_result' AND entity_id = $1 ORDER BY recorded_at, id`,
      [matchId],
    )).rows;
    assert.deepEqual(resultAudit.map((row) => [row.operation, row.source_kind]), [
      ["create", "live_command"],
      ["update", "live_command"],
      ["update", "live_command"],
      ["update", "live_command"],
      ["update", "live_command"],
      ["update", "live_command"],
      ["update", "admin_entry"],
      ["update", "live_command"],
    ]);

    const goalReceipt = afterCorrection.json<{ receiptId: string; commandId: string }>();
    const correctionRequest = {
      method: "PATCH" as const, url: `/api/v1/admin/matches/${matchId}/events/${goalReceipt.receiptId}`,
      payload: { minute: 31, period: 2, subtype: "own_goal", reason: "Correzione LIVE" },
    };
    const deniedCorrection = await app.inject({ ...correctionRequest, headers: { authorization: "Bearer admin" } });
    assert.equal(deniedCorrection.statusCode, 409, deniedCorrection.body);
    const allowedCorrection = await app.inject({ ...correctionRequest, headers: { authorization: "Bearer admin", ...proofHeaders } });
    assert.equal(allowedCorrection.statusCode, 200, allowedCorrection.body);
    assert.deepEqual(
      (({ minute, subtype, side, creditedSide, scorerSubject }) => ({ minute, subtype, side, creditedSide, scorerSubject }))(
        allowedCorrection.json<{
          minute: number; subtype: string; side: string; creditedSide: string;
          scorerSubject: unknown;
        }>()),
      { minute: 31, subtype: "own_goal", side: "opponent", creditedSide: "team", scorerSubject: null },
    );
    assert.deepEqual(await scoreOf(matchId), {
      team_score: 4, opponent_score: 0, revision: 8, source_kind: "live_goal",
    });
    const undoGoal = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/undo-event",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: { matchId, commandId: afterCorrection.json<{ commandId: string }>().commandId },
    });
    assert.equal(undoGoal.statusCode, 204, undoGoal.body);
    assert.deepEqual(await scoreOf(matchId), {
      team_score: 3, opponent_score: 0, revision: 9, source_kind: "live_goal",
    });

    // A third-party match never records personal events.
    const thirdParty = await app.inject({
      method: "POST",
      url: `/api/v1/admin/matches/${thirdPartyMatchId}/events`,
      headers: { authorization: "Bearer admin" },
      payload: {
        kind: "goal", creditedSide: "team", periodIndex: 1, minute: 1, scorerSubjectId: thirdPartySubjectId,
      },
    });
    assert.equal(thirdParty.statusCode, 409, thirdParty.body);
    assert.deepEqual(thirdParty.json(), { error: "third_party_match_has_no_personal_events" });

    // Read-after-restart: the score and revision survive a new API instance.
    await app.close();
    app = await startApp();
    const state = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer admin" },
    });
    assert.equal(state.statusCode, 200, state.body);
    const recorded = state.json<{
      recordedResult: {
        matchId: string; teamScore: number; opponentScore: number; homeScore: number | null;
        awayScore: number | null; revision: number; sourceKind: string;
      };
    }>().recordedResult;
    assert.deepEqual(
      {
        matchId: recorded.matchId, teamScore: recorded.teamScore,
        opponentScore: recorded.opponentScore, homeScore: recorded.homeScore,
        awayScore: recorded.awayScore, revision: recorded.revision,
        sourceKind: recorded.sourceKind,
      },
      {
        matchId, teamScore: 3, opponentScore: 0, homeScore: null, awayScore: null,
        revision: 9, sourceKind: "live_goal",
      },
    );
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
