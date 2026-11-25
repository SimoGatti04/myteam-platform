import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

/**
 * One authorised owner completes a whole LIVE match through the real admin HTTP
 * surface against PostgreSQL 16: select, acquire, event, score, paused clock,
 * read-after-write, final result, close, server restart and stale-proof denial.
 *
 * Only a random disposable schema in a loopback *_test database is used.
 */
test("an owner can run one complete LIVE match across an API restart", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "LIVE lifecycle integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const dbPool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    pool = dbPool;
    assert.deepEqual(await applyMigrations(dbPool), expectedMigrationNames());

    const verifyAdminToken = async (authorization: string | undefined) => {
      if (authorization === "Bearer lifecycle-admin-a") return { subject: "verified-admin-a" };
      if (authorization === "Bearer lifecycle-admin-b") return { subject: "verified-admin-b" };
      throw new DomainError(401, "invalid_access_token");
    };
    const startApp = async () => {
      const instance = createApp({
        logger: false,
        pool: dbPool,
        liveAcquireEnabled: true,
        verifyAdminToken,
      });
      await instance.ready();
      return instance;
    };
    const adminA = { authorization: "Bearer lifecycle-admin-a" };

    app = await startApp();
    const create = async (url: string, payload: Record<string, unknown>) => {
      const response = await app!.inject({ method: "POST", url, headers: adminA, payload });
      assert.ok(response.statusCode >= 200 && response.statusCode < 300, `${url}: ${response.body}`);
      return response.json<Record<string, unknown>>();
    };

    const season = await create("/api/v1/admin/seasons", {
      label: "Lifecycle season", startsOn: "2026-07-01", endsOn: "2027-06-30",
    });
    const opponent = await create("/api/v1/admin/opponents", { name: "Lifecycle opponent" });
    const player = await create("/api/v1/admin/players", { firstName: "Lifecycle", lastName: "scorer" });
    const match = await create("/api/v1/admin/matches", {
      seasonId: season.id, opponentId: opponent.id, isOfficial: true,
      scheduledAt: "2026-11-20T18:00:00.000Z", status: "scheduled",
    });
    const matchId = String(match.id);
    // Goals resolve the canonical lineup subject, never a bare player id.
    const lineupId = randomUUID();
    const subjectId = randomUUID();
    await dbPool.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'fixture')`,
      [lineupId, matchId],
    );
    await dbPool.query(
      "INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)",
      [subjectId, matchId, String(player.id)],
    );
    await dbPool.query(
      `INSERT INTO match_lineup_entries
         (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
       VALUES ($1, $2, $3, $4, 0, true, false)`,
      [lineupId, matchId, String(player.id), subjectId],
    );

    // Select the scheduled match through the public admin read surface.
    const listed = await app.inject({
      method: "GET", url: `/api/v1/admin/matches?seasonId=${String(season.id)}`, headers: adminA,
    });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json<Array<{ id: string; status: string }>>().find((row) => row.id === matchId)?.status, "scheduled");

    const acquired = await app.inject({
      method: "POST", url: "/api/v1/admin/live/acquire", headers: adminA,
      payload: { matchId, clientId: "lifecycle-ios-a" },
    });
    assert.equal(acquired.statusCode, 201, acquired.body);
    const acquiredSession = acquired.json<{
      sessionId: string; matchId: string; clientId: string; possessionProof: string;
    }>();
    const proofHeaders = {
      "x-live-session-id": acquiredSession.sessionId,
      "x-live-client-id": acquiredSession.clientId,
      "x-live-possession-proof": acquiredSession.possessionProof,
    };
    assert.equal(acquired.body.includes("possessionProofHash"), false);

    const commandId = randomUUID();
    const eventPayload = {
      commandId, matchId, kind: "match.event",
      payload: { kind: "goal", side: "team", period: 1, minute: 12, playerId: player.id },
    };
    const event = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { ...adminA, ...proofHeaders }, payload: eventPayload,
    });
    assert.equal(event.statusCode, 201, event.body);
    const eventAck = event.json<Record<string, unknown>>();
    assert.equal(eventAck.status, "applied");
    const eventRetry = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { ...adminA, ...proofHeaders }, payload: eventPayload,
    });
    assert.equal(eventRetry.statusCode, 200, eventRetry.body);
    assert.deepEqual(eventRetry.json(), eventAck);
    const eventMismatch = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { ...adminA, ...proofHeaders },
      payload: { ...eventPayload, payload: { ...eventPayload.payload, minute: 13 } },
    });
    assert.equal(eventMismatch.statusCode, 409, eventMismatch.body);
    assert.deepEqual(eventMismatch.json(), { error: "idempotency_key_conflict" });

    const scoreCommandId = randomUUID();
    const scorePayload = { commandId: scoreCommandId, matchId, teamScore: 2, opponentScore: 1 };
    const score = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-score",
      headers: { ...adminA, ...proofHeaders }, payload: scorePayload,
    });
    assert.equal(score.statusCode, 201, score.body);
    const scoreAck = score.json<Record<string, unknown>>();
    assert.equal(scoreAck.status, "applied");
    const scoreRetry = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-score",
      headers: { ...adminA, ...proofHeaders }, payload: scorePayload,
    });
    assert.equal(scoreRetry.statusCode, 200, scoreRetry.body);
    assert.deepEqual(scoreRetry.json(), scoreAck);

    const clockCommandId = randomUUID();
    const clockPayload = {
      commandId: clockCommandId, matchId, expectedPreviousCommandId: null,
      period: 1, elapsedSeconds: 734, running: false,
    };
    const clock = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-clock",
      headers: { ...adminA, ...proofHeaders }, payload: clockPayload,
    });
    assert.equal(clock.statusCode, 201, clock.body);
    const clockAck = clock.json<Record<string, unknown>>();
    assert.equal(clockAck.status, "applied");
    const clockRetry = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-clock",
      headers: { ...adminA, ...proofHeaders }, payload: clockPayload,
    });
    assert.equal(clockRetry.statusCode, 200, clockRetry.body);
    assert.deepEqual(clockRetry.json(), clockAck);

    // A second admin or another client holding the same token cannot take over.
    const foreignAdminScore = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-score",
      headers: { authorization: "Bearer lifecycle-admin-b", ...proofHeaders },
      payload: { commandId: randomUUID(), matchId, teamScore: 9, opponentScore: 9 },
    });
    assert.equal(foreignAdminScore.statusCode, 409, foreignAdminScore.body);
    const foreignClientScore = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-score",
      headers: { ...adminA, ...proofHeaders, "x-live-client-id": "lifecycle-foreign-client" },
      payload: { commandId: randomUUID(), matchId, teamScore: 9, opponentScore: 9 },
    });
    assert.equal(foreignClientScore.statusCode, 409, foreignClientScore.body);

    const liveState = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: adminA,
    });
    assert.equal(liveState.statusCode, 200, liveState.body);
    const beforeFinal = liveState.json<{
      session: { state: string };
      score: { teamScore: number; opponentScore: number; isFinal: boolean };
      events: Array<{ commandId: string }>;
      clock: { sessionId: string; commandId: string; period: number; elapsedSeconds: number;
        running: boolean; recordedAt: string } | null;
    }>();
    assert.equal(beforeFinal.session.state, "active");
    assert.deepEqual([beforeFinal.score.teamScore, beforeFinal.score.opponentScore, beforeFinal.score.isFinal], [2, 1, false]);
    assert.deepEqual(beforeFinal.events.map((row) => row.commandId), [commandId]);
    assert.deepEqual(beforeFinal.clock, {
      sessionId: acquiredSession.sessionId,
      commandId: clockCommandId,
      period: 1,
      elapsedSeconds: 734,
      running: false,
      recordedAt: clockAck.recordedAt,
    });

    // The final result remains the existing approved endpoint: owner proof is
    // required while LIVE is active, and it concludes the match exactly once.
    const resultPayload = { teamScore: 2, opponentScore: 1, reason: "lifecycle final result" };
    const foreignResult = await app.inject({
      method: "PUT", url: `/api/v1/admin/matches/${matchId}/result`,
      headers: { authorization: "Bearer lifecycle-admin-b", ...proofHeaders }, payload: resultPayload,
    });
    assert.equal(foreignResult.statusCode, 409, foreignResult.body);
    const finalized = await app.inject({
      method: "PUT", url: `/api/v1/admin/matches/${matchId}/result`,
      headers: { ...adminA, ...proofHeaders }, payload: resultPayload,
    });
    assert.equal(finalized.statusCode, 200, finalized.body);
    const finalizedRetry = await app.inject({
      method: "PUT", url: `/api/v1/admin/matches/${matchId}/result`,
      headers: { ...adminA, ...proofHeaders }, payload: resultPayload,
    });
    assert.equal(finalizedRetry.statusCode, 200, finalizedRetry.body);
    assert.deepEqual(finalizedRetry.json(), finalized.json());

    const closed = await app.inject({
      method: "POST", url: "/api/v1/admin/live/close", headers: adminA,
      payload: {
        matchId, sessionId: acquiredSession.sessionId,
        clientId: acquiredSession.clientId, possessionProof: acquiredSession.possessionProof,
      },
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json<{ termination: string }>().termination, "owner");

    // A fresh app instance shares only PostgreSQL: all match state must reload.
    await app.close();
    app = await startApp();
    const reloaded = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: adminA,
    });
    assert.equal(reloaded.statusCode, 200, reloaded.body);
    const snapshot = reloaded.json<{
      session: { sessionId: string; state: string };
      match: { status: string };
      recordedResult: { teamScore: number; opponentScore: number };
      score: { teamScore: number; opponentScore: number; isFinal: boolean; provenance: string };
      events: Array<{ commandId: string }>;
      clock: { commandId: string; elapsedSeconds: number; running: boolean };
    }>();
    assert.equal(snapshot.session.sessionId, acquiredSession.sessionId);
    assert.equal(snapshot.session.state, "terminated");
    assert.equal(snapshot.match.status, "completed");
    assert.deepEqual([snapshot.recordedResult.teamScore, snapshot.recordedResult.opponentScore], [2, 1]);
    assert.deepEqual([snapshot.score.teamScore, snapshot.score.opponentScore, snapshot.score.isFinal, snapshot.score.provenance], [2, 1, true, "admin_entry"]);
    assert.deepEqual(snapshot.events.map((row) => row.commandId), [commandId]);
    assert.deepEqual([snapshot.clock.commandId, snapshot.clock.elapsedSeconds, snapshot.clock.running], [clockCommandId, 734, false]);

    const staleWrite = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { ...adminA, ...proofHeaders },
      payload: { commandId: randomUUID(), matchId, kind: "match.event",
        payload: { kind: "goal", side: "opponent", period: 2, minute: 80 } },
    });
    assert.equal(staleWrite.statusCode, 409, staleWrite.body);
    const cannotReopen = await app.inject({
      method: "POST", url: "/api/v1/admin/live/acquire", headers: adminA,
      payload: { matchId, clientId: "lifecycle-ios-a" },
    });
    assert.equal(cannotReopen.statusCode, 409, cannotReopen.body);
    assert.deepEqual(cannotReopen.json(), { error: "match_sportingly_concluded" });
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM match_events WHERE match_id = $1 AND source_kind <> 'score_placeholder'", [matchId])).rows[0]?.n,
      1,
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM live_sessions WHERE match_id = $1 AND state = 'active'", [matchId]))
        .rows[0]?.n,
      0,
    );
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
