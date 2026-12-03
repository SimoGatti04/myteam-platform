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

test("the authenticated LIVE command route acks an applied event only after the PostgreSQL commit", {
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
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "LIVE command ACK integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const playerId = randomUUID();
    const liveMatchId = randomUUID();
    const otherMatchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `command-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "LIVE command test"]);
    await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [playerId, "Command Tester"]);
    for (const matchId of [liveMatchId, otherMatchId]) {
      await pool.query(
        "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
        [matchId, seasonId, opponentId],
      );
    }
    // Canonical event identity lives on the current lineup revision; a legacy
    // playerId resolves only through the match's lineup subject.
    const lineupId = randomUUID();
    const subjectId = randomUUID();
    await pool.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'fixture')`,
      [lineupId, liveMatchId],
    );
    await pool.query(
      "INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)",
      [subjectId, liveMatchId, playerId],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries
         (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
       VALUES ($1, $2, $3, $4, 0, true, false)`,
      [lineupId, liveMatchId, playerId, subjectId],
    );

    const rawProof = randomBytes(32).toString("base64url");
    const session: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId: liveMatchId,
      ownerSubject: "verified-admin-a",
      clientId: "ios-device-a",
      possessionProofHash: createHash("sha256").update(rawProof, "utf8").digest("hex"),
      state: "active",
      startedAt: new Date().toISOString(),
    };
    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    assert.equal((await ownership.acquireIfEmpty(session)).acquired, true);

    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: false,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer integration-admin-a") return { subject: "verified-admin-a" };
        if (authorization === "Bearer integration-admin-b") return { subject: "verified-admin-b" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();

    const proofHeaders = {
      "x-live-session-id": session.sessionId,
      "x-live-client-id": session.clientId,
      "x-live-possession-proof": rawProof,
    };
    const postCommand = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app!.inject({
        method: "POST",
        url: "/api/v1/admin/live/commands/match-events",
        headers: { authorization: "Bearer integration-admin-a", ...headers },
        payload,
      });
    const eventCommand = (commandId: string, minute = 15) => ({
      commandId,
      matchId: liveMatchId,
      kind: "match.event",
      payload: { kind: "goal", side: "team", period: 1, minute, playerId },
    });
    const eventRows = async () => (await pool!.query<{ id: string; client_event_id: string; created_at: Date }>(
      "SELECT id, client_event_id, created_at FROM match_events WHERE match_id = $1 AND source_kind <> 'score_placeholder' ORDER BY created_at, id",
      [liveMatchId],
    )).rows;
    const auditRows = async () => (await pool!.query<{ entity_id: string; actor_subject: string; operation: string }>(
      "SELECT entity_id, actor_subject, operation FROM audit_events WHERE entity_type = 'match_event' ORDER BY recorded_at, id",
    )).rows;
    const scoreAuditRows = async () => (await pool!.query<{ entity_id: string; actor_subject: string; operation: string }>(
      "SELECT entity_id, actor_subject, operation FROM audit_events WHERE entity_type = 'match_result' ORDER BY recorded_at, id",
    )).rows;
    const scoreRows = async () => (await pool!.query<{
      team_score: number; opponent_score: number; source_kind: string; live_command_id: string | null;
    }>("SELECT team_score, opponent_score, source_kind, live_command_id FROM match_results WHERE match_id = $1", [liveMatchId])).rows;
    const postScore = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app!.inject({
        method: "POST",
        url: "/api/v1/admin/live/commands/match-score",
        headers: { authorization: "Bearer integration-admin-a", ...headers },
        payload,
      });
    const postClock = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app!.inject({
        method: "POST",
        url: "/api/v1/admin/live/commands/match-clock",
        headers: { authorization: "Bearer integration-admin-a", ...headers },
        payload,
      });

    // The acquisition gate stays closed: this slice must not create new LIVE sessions.
    const acquire = await app.inject({
      method: "POST", url: "/api/v1/admin/live/acquire",
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { matchId: liveMatchId, clientId: session.clientId },
    });
    assert.equal(acquire.statusCode, 503);
    assert.deepEqual(acquire.json(), { error: "live_acquire_disabled" });

    // No proof, even with a forged actor header, must not mutate anything.
    const noProof = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { authorization: "Bearer integration-admin-a", "x-admin-subject": "verified-admin-a" },
      payload: eventCommand(randomUUID()),
    });
    assert.equal(noProof.statusCode, 409, noProof.body);
    assert.deepEqual(noProof.json(), { error: "live_session_owner_required" });
    assert.equal((await eventRows()).length, 0);
    assert.equal((await auditRows()).length, 0);

    // Same OIDC admin from a different subject context is not the LIVE owner.
    const wrongAdmin = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { authorization: "Bearer integration-admin-b", ...proofHeaders },
      payload: eventCommand(randomUUID()),
    });
    assert.equal(wrongAdmin.statusCode, 409, wrongAdmin.body);
    assert.equal((await eventRows()).length, 0);

    // Correct tuple: event, audit and ACK all describe the same committed row.
    const commandId = randomUUID();
    const applied = await postCommand(eventCommand(commandId), {
      ...proofHeaders,
      "x-admin-subject": "forged-admin",
      "x-live-owner-subject": "forged-owner",
    });
    assert.equal(applied.statusCode, 201, applied.body);
    const ack = applied.json<Record<string, unknown>>();
    assert.equal(ack.commandId, commandId);
    assert.equal(ack.sessionId, session.sessionId);
    assert.equal(ack.matchId, liveMatchId);
    assert.equal(ack.clientId, session.clientId);
    assert.equal(ack.kind, "match.event");
    assert.equal(ack.status, "applied");
    assert.equal(applied.body.includes(rawProof), false);
    assert.equal(applied.body.includes(session.possessionProofHash), false);
    const [committed] = await eventRows();
    assert.equal(committed?.id, ack.receiptId);
    assert.equal(committed?.client_event_id, commandId);
    assert.equal(committed?.created_at.toISOString(), ack.receivedAt);
    assert.deepEqual(await auditRows(), [
      { entity_id: String(ack.receiptId), actor_subject: "verified-admin-a", operation: "create" },
    ]);
    const stateAfterApply = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    assert.equal(stateAfterApply.statusCode, 200, stateAfterApply.body);
    const snapshot = stateAfterApply.json<{
      session: { sessionId: string; matchId: string; clientId: string; state: string; startedAt: string;
        autoCloseAt: string | null; endedAt: string | null };
      match: { id: string; status: string };
      recordedResult: {
        matchId: string; teamScore: number; opponentScore: number; homeScore: number | null;
        awayScore: number | null; revision: number; sourceKind: string;
        recordedAt: string; updatedAt: string;
      };
      events: { receiptId: string; commandId: string | null; createdAt: string }[];
      clock: null;
    }>();
    assert.deepEqual(snapshot.session, {
      sessionId: session.sessionId, matchId: liveMatchId, clientId: session.clientId,
      state: "active", startedAt: snapshot.session.startedAt, autoCloseAt: null, endedAt: null,
    });
    assert.ok(Number.isFinite(Date.parse(snapshot.session.startedAt)));
    assert.equal(snapshot.match.id, liveMatchId);
    assert.equal(snapshot.match.status, "in_progress");
    assert.deepEqual(snapshot.recordedResult, {
      matchId: liveMatchId, teamScore: 1, opponentScore: 0, homeScore: null, awayScore: null,
      revision: 1, sourceKind: "live_goal",
      recordedAt: snapshot.recordedResult.recordedAt, updatedAt: snapshot.recordedResult.updatedAt,
    });
    assert.deepEqual(snapshot.events.map((event) => ({ receiptId: event.receiptId, commandId: event.commandId, createdAt: event.createdAt })), [
      { receiptId: String(ack.receiptId), commandId, createdAt: String(ack.receivedAt) },
    ]);
    assert.equal(snapshot.clock, null);
    assert.equal(stateAfterApply.body.includes(rawProof), false);
    assert.equal(stateAfterApply.body.includes(session.possessionProofHash), false);
    const reloadedState = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    assert.deepEqual(reloadedState.json(), snapshot);
    assert.equal((await pool.query("SELECT 1 FROM match_results WHERE match_id = $1", [liveMatchId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 0);

    // Identical retry is stable: same receipt, same persisted timestamp, no duplicate audit.
    const retry = await postCommand(eventCommand(commandId), proofHeaders);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.deepEqual(retry.json(), applied.json());
    assert.equal((await eventRows()).length, 1);
    assert.equal((await auditRows()).length, 1);

    // Altered payload under the same commandId is a conflict, not a new event.
    const conflict = await postCommand({
      ...eventCommand(commandId),
      payload: { kind: "goal", side: "team", period: 1, minute: 16, playerId },
    }, proofHeaders);
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.deepEqual(conflict.json(), { error: "idempotency_key_conflict" });
    assert.equal((await eventRows()).length, 1);

    // A different command is a different event.
    const second = await postCommand(eventCommand(randomUUID(), 22), proofHeaders);
    assert.equal(second.statusCode, 201, second.body);
    assert.equal((await eventRows()).length, 2);

    // Altered session, client or proof never reaches the event write.
    for (const headers of [
      { ...proofHeaders, "x-live-session-id": randomUUID() },
      { ...proofHeaders, "x-live-client-id": "another-device" },
      { ...proofHeaders, "x-live-possession-proof": randomBytes(32).toString("base64url") },
    ]) {
      const denied = await postCommand(eventCommand(randomUUID()), headers);
      assert.equal(denied.statusCode, 409, denied.body);
      assert.deepEqual(denied.json(), { error: "live_session_owner_required" });
    }
    const otherMatch = await postCommand(
      { ...eventCommand(randomUUID()), matchId: otherMatchId },
      proofHeaders,
    );
    assert.equal(otherMatch.statusCode, 409, otherMatch.body);
    assert.equal((await eventRows()).length, 2);
    assert.deepEqual(await auditRows(), [
      { entity_id: String(ack.receiptId), actor_subject: "verified-admin-a", operation: "create" },
      { entity_id: String(second.json<{ receiptId: string }>().receiptId), actor_subject: "verified-admin-a", operation: "create" },
    ]);

    // Explicit owner score command: writes the single match score datum without
    // concluding the match, and the snapshot exposes it with provenance.
    const scoreCommandId = randomUUID();
    const scoreApply = await postScore(
      { commandId: scoreCommandId, matchId: liveMatchId, teamScore: 2, opponentScore: 1 },
      proofHeaders,
    );
    assert.equal(scoreApply.statusCode, 201, scoreApply.body);
    const scoreAck = scoreApply.json<Record<string, unknown>>();
    assert.equal(scoreAck.commandId, scoreCommandId);
    assert.equal(scoreAck.kind, "match.score");
    assert.equal(scoreAck.status, "applied");
    assert.equal(scoreAck.teamScore, 2);
    assert.equal(scoreAck.opponentScore, 1);
    assert.equal(scoreAck.sessionId, session.sessionId);
    assert.equal(scoreApply.body.includes(rawProof), false);
    assert.equal(scoreApply.body.includes(session.possessionProofHash), false);
    assert.deepEqual(await scoreRows(), [{
      team_score: 2, opponent_score: 1, source_kind: "live_score_command", live_command_id: scoreCommandId,
    }]);
    // Two goal deltas (create + update) and the explicit score command.
    assert.deepEqual((await scoreAuditRows()).map((row) => row.operation), ["create", "update", "update"]);
    assert.equal(
      (await pool.query("SELECT 1 FROM matches WHERE id = $1 AND status = 'scheduled'", [liveMatchId])).rowCount,
      1,
      "a LIVE score command must not conclude the match",
    );

    const scoreState = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    assert.equal(scoreState.statusCode, 200, scoreState.body);
    const scoreSnapshot = scoreState.json<{
      recordedResult: { teamScore: number; opponentScore: number };
      score: { teamScore: number; opponentScore: number; isFinal: boolean; provenance: string; commandId: string | null };
    }>();
    assert.equal(scoreSnapshot.recordedResult.teamScore, 2);
    assert.equal(scoreSnapshot.recordedResult.opponentScore, 1);
    assert.equal(scoreSnapshot.score.teamScore, 2);
    assert.equal(scoreSnapshot.score.opponentScore, 1);
    assert.equal(scoreSnapshot.score.isFinal, false);
    assert.equal(scoreSnapshot.score.provenance, "live_command");
    assert.equal(scoreSnapshot.score.commandId, scoreCommandId);

    const scoreRetry = await postScore(
      { commandId: scoreCommandId, matchId: liveMatchId, teamScore: 2, opponentScore: 1 },
      proofHeaders,
    );
    assert.equal(scoreRetry.statusCode, 200, scoreRetry.body);
    assert.deepEqual(scoreRetry.json(), scoreAck);

    const scoreConflict = await postScore(
      { commandId: scoreCommandId, matchId: liveMatchId, teamScore: 3, opponentScore: 1 },
      proofHeaders,
    );
    assert.equal(scoreConflict.statusCode, 409, scoreConflict.body);
    assert.deepEqual(scoreConflict.json(), { error: "idempotency_key_conflict" });
    assert.equal((await scoreRows())[0]?.team_score, 2);

    const foreignScore = await postScore(
      { commandId: randomUUID(), matchId: otherMatchId, teamScore: 1, opponentScore: 0 },
      proofHeaders,
    );
    assert.equal(foreignScore.statusCode, 409, foreignScore.body);
    assert.equal((await scoreRows()).length, 1);

    // Only paused monotonic-clock checkpoints are persisted: no ticking or
    // wall-clock extrapolation. The receipt and snapshot must survive retries,
    // process reloads, and session termination without resetting elapsed time.
    const clockCommandId = randomUUID();
    const clockPayload = {
      commandId: clockCommandId,
      matchId: liveMatchId,
      expectedPreviousCommandId: null,
      period: 2,
      elapsedSeconds: 1437,
      running: false,
    };
    const clockApplied = await postClock(clockPayload, proofHeaders);
    assert.equal(clockApplied.statusCode, 201, clockApplied.body);
    const clockAck = clockApplied.json<Record<string, unknown>>();
    assert.equal(clockAck.commandId, clockCommandId);
    assert.equal(clockAck.sessionId, session.sessionId);
    assert.equal(clockAck.matchId, liveMatchId);
    assert.equal(clockAck.clientId, session.clientId);
    assert.equal(clockAck.kind, "match.clock");
    assert.equal(clockAck.status, "applied");
    assert.equal(clockAck.period, 2);
    assert.equal(clockAck.elapsedSeconds, 1437);
    assert.equal(clockAck.running, false);
    assert.equal(clockApplied.body.includes(rawProof), false);
    assert.equal(clockApplied.body.includes(session.possessionProofHash), false);
    const persistedClock = await pool.query<{
      command_id: string; receipt_id: string; match_id: string; session_id: string;
      client_id: string; owner_subject: string; period: number; elapsed_seconds: number;
      running: boolean; recorded_at: Date;
    }>(
      `SELECT command_id, receipt_id, match_id, session_id, client_id, owner_subject,
              period, elapsed_seconds, running, recorded_at
       FROM live_match_clock_commands WHERE command_id = $1`,
      [clockCommandId],
    );
    assert.equal(persistedClock.rowCount, 1);
    assert.equal(persistedClock.rows[0]?.receipt_id, clockAck.receiptId);
    assert.equal(persistedClock.rows[0]?.owner_subject, "verified-admin-a");
    assert.equal(persistedClock.rows[0]?.recorded_at.toISOString(), clockAck.recordedAt);
    const clockStateRows = () => pool!.query<{
      session_id: string; command_id: string; period: number; elapsed_seconds: number;
      running: boolean; recorded_at: Date;
    }>(
      `SELECT session_id, command_id, period, elapsed_seconds, running, recorded_at
       FROM live_match_clock_state WHERE match_id = $1`,
      [liveMatchId],
    );
    const clockAuditRows = async () => (await pool!.query<{
      entity_id: string; actor_subject: string; operation: string;
    }>(
      "SELECT entity_id, actor_subject, operation FROM audit_events WHERE entity_type = 'match_clock' ORDER BY recorded_at, id",
    )).rows;
    const clockRetry = await postClock(clockPayload, proofHeaders);
    assert.equal(clockRetry.statusCode, 200, clockRetry.body);
    assert.deepEqual(clockRetry.json(), clockAck);
    const clockConflict = await postClock({ ...clockPayload, elapsedSeconds: 1500 }, proofHeaders);
    assert.equal(clockConflict.statusCode, 409, clockConflict.body);
    assert.deepEqual(clockConflict.json(), { error: "idempotency_key_conflict" });
    const staleClockHead = await postClock({
      ...clockPayload, commandId: randomUUID(), elapsedSeconds: 1200,
    }, proofHeaders);
    assert.equal(staleClockHead.statusCode, 409, staleClockHead.body);
    assert.deepEqual(staleClockHead.json(), { error: "live_clock_checkpoint_stale" });
    const foreignClockOwner = await postClock(
      { ...clockPayload, commandId: randomUUID(), expectedPreviousCommandId: clockCommandId },
      { ...proofHeaders, authorization: "Bearer integration-admin-b" },
    );
    assert.equal(foreignClockOwner.statusCode, 409, foreignClockOwner.body);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM live_match_clock_commands")).rows[0]?.n, 1);
    assert.equal((await clockStateRows()).rows.length, 1);
    assert.deepEqual(await clockAuditRows(), [
      { entity_id: liveMatchId, actor_subject: "verified-admin-a", operation: "create" },
    ]);
    const clockSnapshot = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    assert.equal(clockSnapshot.statusCode, 200, clockSnapshot.body);
    const clockState = clockSnapshot.json<{
      clock: { sessionId: string; commandId: string; period: number; elapsedSeconds: number;
        running: boolean; recordedAt: string } | null;
    }>().clock;
    assert.deepEqual(clockState, {
      sessionId: session.sessionId,
      commandId: clockCommandId,
      period: 2,
      elapsedSeconds: 1437,
      running: false,
      recordedAt: clockAck.recordedAt,
    });

    // Emergency termination revokes the proof; the generic legacy route becomes usable again.
    const terminated = await app.inject({
      method: "POST", url: "/api/v1/admin/live/emergency-terminate",
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { reason: "integration command ACK emergency stop" },
    });
    assert.equal(terminated.statusCode, 200, terminated.body);
    const stateAfterStop = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    const stoppedSnapshot = stateAfterStop.json<{
      session: { sessionId: string; state: string; endedAt: string | null };
      events: unknown[];
      clock: { sessionId: string; commandId: string; period: number; elapsedSeconds: number;
        running: boolean; recordedAt: string } | null;
    }>();
    assert.equal(stoppedSnapshot.session.sessionId, session.sessionId);
    assert.equal(stoppedSnapshot.session.state, "terminated");
    assert.ok(stoppedSnapshot.session.endedAt);
    assert.equal(stoppedSnapshot.events.length, 2);
    assert.deepEqual(stoppedSnapshot.clock, {
      sessionId: session.sessionId,
      commandId: clockCommandId,
      period: 2,
      elapsedSeconds: 1437,
      running: false,
      recordedAt: clockAck.recordedAt,
    });
    assert.equal((await clockStateRows()).rows[0]?.elapsed_seconds, 1437);
    assert.equal((await clockStateRows()).rows[0]?.running, false);
    const stale = await postCommand(eventCommand(randomUUID()), proofHeaders);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal((await eventRows()).length, 2);
    const staleScore = await postScore(
      { commandId: randomUUID(), matchId: liveMatchId, teamScore: 5, opponentScore: 0 },
      proofHeaders,
    );
    assert.equal(staleScore.statusCode, 409, staleScore.body);
    const stoppedScore = stateAfterStop.json<{
      score: { teamScore: number; opponentScore: number; isFinal: boolean; provenance: string };
    }>();
    assert.equal(stoppedScore.score.teamScore, 2);
    assert.equal(stoppedScore.score.opponentScore, 1);
    assert.equal(stoppedScore.score.isFinal, false);
    assert.equal(stoppedScore.score.provenance, "live_command");

    const legacy = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${liveMatchId}/events`,
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { kind: "yellow_card", side: "opponent", period: 2, minute: 70, clientEventId: randomUUID() },
    });
    assert.equal(legacy.statusCode, 201, legacy.body);
    assert.equal((await eventRows()).length, 3);
    const finalSnapshot = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    assert.equal(finalSnapshot.statusCode, 200);
    assert.equal(finalSnapshot.json<{ session: { state: string }; events: unknown[] }>().session.state, "terminated");
    assert.equal(finalSnapshot.json<{ events: unknown[] }>().events.length, 3);
    assert.deepEqual((await auditRows()).map((row) => row.actor_subject), [
      "verified-admin-a", "verified-admin-a", "verified-admin-a",
    ]);
    assert.equal(await ownership.readActive(), null);
    assert.equal((await pool.query("SELECT 1 FROM matches WHERE id = $1 AND status = 'scheduled'", [liveMatchId])).rowCount, 1);

    // The legacy result route keeps its documented meaning: it records the final
    // score and concludes the match, superseding LIVE-command provenance.
    const finalized = await app.inject({
      method: "PUT", url: `/api/v1/admin/matches/${liveMatchId}/result`,
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { teamScore: 3, opponentScore: 1, reason: "final result after live session" },
    });
    assert.equal(finalized.statusCode, 200, finalized.body);
    assert.equal((await pool.query("SELECT 1 FROM matches WHERE id = $1 AND status = 'completed'", [liveMatchId])).rowCount, 1);
    assert.deepEqual(await scoreRows(), [{
      team_score: 3, opponent_score: 1, source_kind: "admin_entry", live_command_id: null,
    }]);
    const finalState = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer integration-admin-a" },
    });
    const finalScore = finalState.json<{ score: { teamScore: number; opponentScore: number; isFinal: boolean; provenance: string; commandId: string | null } }>();
    assert.equal(finalScore.score.teamScore, 3);
    assert.equal(finalScore.score.opponentScore, 1);
    assert.equal(finalScore.score.isFinal, true);
    assert.equal(finalScore.score.provenance, "admin_entry");
    assert.equal(finalScore.score.commandId, null);
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
