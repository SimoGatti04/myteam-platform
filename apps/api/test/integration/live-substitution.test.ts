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

test("A2.4 substitution closes and opens participation intervals atomically at the same total-ms", {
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
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "substitution integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    const thirdPartyMatchId = randomUUID();
    const competitionId = randomUUID();
    const thirdPartyCompetitionId = randomUUID();
    const ourParticipantId = randomUUID();
    const rivalParticipantId = randomUUID();
    const thirdHomeId = randomUUID();
    const thirdAwayId = randomUUID();
    const playerIds = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `sub-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, 'Sub opponent')", [opponentId]);
    for (const [index, id] of playerIds.entries()) {
      await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [id, `Player ${index + 1}`]);
    }
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official, number_of_periods, period_duration_seconds)
       VALUES ($1, $2, 'Two period league', 'league', true, 2, 1800)`,
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official)
       VALUES ($1, $2, 'Third party league', 'league', true)`,
      [thirdPartyCompetitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, source_kind)
       VALUES ($1, $3, 'Us', 'admin_entry'), ($2, $3, 'Rivals', 'admin_entry')`,
      [ourParticipantId, rivalParticipantId, competitionId],
    );
    await pool.query(
      `UPDATE competitions SET our_participant_id = $2 WHERE id = $1`,
      [competitionId, ourParticipantId],
    );
    await pool.query(
      `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status,
                            home_participant_id, away_participant_id)
       VALUES ($1, $2, $3, $4, true, now(), 'scheduled', $5, $6)`,
      [matchId, seasonId, opponentId, competitionId, ourParticipantId, rivalParticipantId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, source_kind)
       VALUES ($1, $3, 'Third home', 'admin_entry'), ($2, $3, 'Third away', 'admin_entry')`,
      [thirdHomeId, thirdAwayId, thirdPartyCompetitionId],
    );
    await pool.query(
      `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status,
                            home_participant_id, away_participant_id)
       VALUES ($1, $2, $3, $4, true, now(), 'scheduled', $5, $6)`,
      [thirdPartyMatchId, seasonId, opponentId, thirdPartyCompetitionId, thirdHomeId, thirdAwayId],
    );

    const createLineup = async (match: string, starters: number[]) => {
      const lineupId = randomUUID();
      await pool!.query(
        `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
         VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'fixture')`,
        [lineupId, match],
      );
      const subjectIds: string[] = [];
      for (const [index, playerId] of playerIds.entries()) {
        const subjectId = randomUUID();
        await pool!.query(
          `INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)`,
          [subjectId, match, playerId],
        );
        await pool!.query(
          `INSERT INTO match_lineup_entries
             (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
           VALUES ($1, $2, $3, $4, $5, true, $6)`,
          [lineupId, match, playerId, subjectId, index, starters.includes(index)],
        );
        subjectIds.push(subjectId);
      }
      return subjectIds;
    };
    const lineupSubjects = await createLineup(matchId, [0, 2]);
    const onPitchSubject = lineupSubjects[0]!;
    const benchSubject = lineupSubjects[1]!;
    const otherStarterSubject = lineupSubjects[2]!;
    const thirdPartySubject = (await createLineup(thirdPartyMatchId, [0]))[0]!;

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

    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: false,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer admin") return { subject: "verified-admin-a" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();

    const sub = (match: string, commandId: string, outSubjectId: string, inSubjectId: string,
      headers: Record<string, string> = proofHeaders) => app!.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/substitution",
      headers: { authorization: "Bearer admin", ...headers },
      payload: { commandId, matchId: match, outSubjectId, inSubjectId },
    });

    // Starting the sport clock turns the two starters into open intervals at 0.
    const started = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/sport-clock",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: {
        commandId: randomUUID(), matchId, sessionId: session.sessionId, clientId: session.clientId,
        expectedClockRevision: 0, kind: "start", periodIndex: 1,
      },
    });
    assert.equal(started.statusCode, 201, started.body);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_participation_intervals WHERE match_id = $1 AND exited_at_total_ms IS NULL",
      [matchId],
    )).rows[0]?.count, 2);

    // No LIVE proof: the route fails closed before touching intervals.
    const withoutProof = await sub(matchId, randomUUID(), onPitchSubject, benchSubject, {});
    assert.equal(withoutProof.statusCode, 409, withoutProof.body);
    assert.deepEqual(withoutProof.json(), { error: "live_session_owner_required" });

    // Bench player is not on the pitch and cannot be substituted out first.
    const benchOut = await sub(matchId, randomUUID(), benchSubject, otherStarterSubject);
    assert.equal(benchOut.statusCode, 409, benchOut.body);
    assert.deepEqual(benchOut.json(), { error: "substitution_out_subject_not_on_pitch" });

    // Incoming player already on the pitch.
    const alreadyOn = await sub(matchId, randomUUID(), onPitchSubject, otherStarterSubject);
    assert.equal(alreadyOn.statusCode, 409, alreadyOn.body);
    assert.deepEqual(alreadyOn.json(), { error: "substitution_in_subject_already_on_pitch" });

    // Same subject on both sides is rejected by the contract.
    const same = await sub(matchId, randomUUID(), onPitchSubject, onPitchSubject);
    assert.equal(same.statusCode, 400, same.body);

    // The single global LIVE owns one match: another match is refused by the fence.
    const otherMatch = await sub(thirdPartyMatchId, randomUUID(), thirdPartySubject, thirdPartySubject);
    assert.equal(otherMatch.statusCode, 409, otherMatch.body);
    assert.deepEqual(otherMatch.json(), { error: "live_session_owner_required" });

    // The happy path: one command, one event, two intervals at the same total-ms.
    const commandId = randomUUID();
    const applied = await sub(matchId, commandId, onPitchSubject, benchSubject);
    assert.equal(applied.statusCode, 201, applied.body);
    const ack = applied.json<{
      receiptId: string; eventId: string; outSubjectId: string; inSubjectId: string;
      periodIndex: number; elapsedTotalMs: number; clockRevision: number; status: string;
    }>();
    assert.equal(ack.status, "applied");
    assert.equal(ack.outSubjectId, onPitchSubject);
    assert.equal(ack.inSubjectId, benchSubject);
    assert.equal(ack.periodIndex, 1);
    assert.equal(ack.clockRevision, 1);
    assert.equal(ack.receiptId, ack.eventId);
    assert.ok(ack.elapsedTotalMs >= 0);

    const closed = (await pool.query<{ exited_at_total_ms: string; end_clock_revision: string }>(
      `SELECT exited_at_total_ms, end_clock_revision FROM match_participation_intervals
       WHERE match_id = $1 AND lineup_subject_id = $2`,
      [matchId, onPitchSubject],
    )).rows[0]!;
    const opened = (await pool.query<{
      entered_at_total_ms: string; start_clock_revision: string; source_kind: string; source_command_id: string;
    }>(
      `SELECT entered_at_total_ms, start_clock_revision, source_kind, source_command_id
       FROM match_participation_intervals WHERE match_id = $1 AND lineup_subject_id = $2
       ORDER BY entered_at_total_ms DESC LIMIT 1`,
      [matchId, benchSubject],
    )).rows[0]!;
    assert.equal(Number(closed.exited_at_total_ms), ack.elapsedTotalMs);
    assert.equal(Number(opened.entered_at_total_ms), ack.elapsedTotalMs);
    assert.equal(opened.source_kind, "live_command");
    assert.equal(opened.source_command_id, commandId);
    assert.equal(Number(closed.end_clock_revision), 1);
    assert.equal(Number(opened.start_clock_revision), 1);

    const event = (await pool.query<{
      kind: string; period: number; minute: number | null; out_subject_id: string; in_subject_id: string;
      client_event_id: string; source_kind: string;
    }>(
      `SELECT kind, period, minute, out_subject_id, in_subject_id, client_event_id, source_kind
       FROM match_events WHERE match_id = $1`,
      [matchId],
    )).rows[0]!;
    assert.deepEqual(event, {
      kind: "substitution", period: 1, minute: null, out_subject_id: onPitchSubject,
      in_subject_id: benchSubject, client_event_id: commandId, source_kind: "live_command",
    });

    // Replay returns the same receipt and creates nothing new.
    const replay = await sub(matchId, commandId, onPitchSubject, benchSubject);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json<{ eventId: string }>().eventId, ack.eventId);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM match_events WHERE match_id = $1", [matchId]))
      .rows[0]?.count, 1);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_participation_intervals WHERE match_id = $1 AND exited_at_total_ms IS NULL",
      [matchId],
    )).rows[0]?.count, 2);

    // A different command reusing the same outgoing subject now fails closed.
    const reusedOut = await sub(matchId, randomUUID(), onPitchSubject, otherStarterSubject);
    assert.equal(reusedOut.statusCode, 409, reusedOut.body);

    // Concurrent distinct commands for the same outgoing subject: exactly one wins.
    const [raceLeft, raceRight] = await Promise.all([
      sub(matchId, randomUUID(), otherStarterSubject, onPitchSubject),
      sub(matchId, randomUUID(), otherStarterSubject, onPitchSubject),
    ]);
    assert.deepEqual([raceLeft.statusCode, raceRight.statusCode].sort(), [201, 409]);

    // A paused clock still records the change at the frozen total.
    const pause = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/sport-clock",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: {
        commandId: randomUUID(), matchId, sessionId: session.sessionId, clientId: session.clientId,
        expectedClockRevision: 1, kind: "pause",
      },
    });
    assert.equal(pause.statusCode, 201, pause.body);
    const pausedTotal = Number((await pool.query<{ elapsed_total_ms: string }>(
      "SELECT elapsed_total_ms FROM match_sport_clock WHERE match_id = $1", [matchId],
    )).rows[0]?.elapsed_total_ms);
    const onPitchNow = raceLeft.statusCode === 201
      ? (raceLeft.json<{ inSubjectId: string }>().inSubjectId)
      : (raceRight.json<{ inSubjectId: string }>().inSubjectId);
    const pausedSub = await sub(matchId, randomUUID(), onPitchNow, otherStarterSubject);
    assert.equal(pausedSub.statusCode, 201, pausedSub.body);
    assert.equal(pausedSub.json<{ elapsedTotalMs: number }>().elapsedTotalMs, pausedTotal);

    const undoRequest = {
      method: "POST" as const, url: "/api/v1/admin/live/commands/undo-event",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: { matchId, commandId: pausedSub.json<{ commandId: string }>().commandId },
    };
    const undone = await app.inject(undoRequest);
    assert.equal(undone.statusCode, 204, undone.body);
    assert.equal((await app.inject(undoRequest)).statusCode, 204, "undo is idempotent");
    const reopened = await pool.query<{ lineup_subject_id: string }>(
      "SELECT lineup_subject_id FROM match_participation_intervals WHERE match_id=$1 AND exited_at_total_ms IS NULL",
      [matchId],
    );
    assert.equal(reopened.rows.some(row => row.lineup_subject_id === onPitchNow), true);
    assert.equal(reopened.rows.some(row => row.lineup_subject_id === otherStarterSubject), false);

    const adjust = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/sport-clock",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: {
        commandId: randomUUID(), matchId, sessionId: session.sessionId, clientId: session.clientId,
        expectedClockRevision: 2, kind: "adjust", periodIndex: 1,
        elapsedPeriodMs: 15000, elapsedTotalMs: 15000, reason: "Synthetic checkpoint",
      },
    });
    assert.equal(adjust.statusCode, 201, adjust.body);
    const correct = (eventId: string, second: number, headers = proofHeaders) => app!.inject({
      method: "PATCH", url: `/api/v1/admin/matches/${matchId}/events/${eventId}`,
      headers: { authorization: "Bearer admin", ...headers },
      payload: { period: 1, minute: 0, second, reason: "Correct the match record" },
    });
    const noProof = await correct(ack.eventId, 0, {} as typeof proofHeaders);
    assert.equal(noProof.statusCode, 409, noProof.body);
    const incompatible = await correct(ack.eventId, 12);
    assert.equal(incompatible.statusCode, 409, incompatible.body);
    assert.equal(incompatible.json().error, "live_event_time_crosses_participation");
    const moved = await correct(ack.eventId, 0);
    assert.equal(moved.statusCode, 200, moved.body);
    const movedIntervals = (await pool.query(
      `SELECT exited_at_total_ms AS position FROM match_participation_intervals WHERE id=(
           SELECT (changes #>> '{closedIntervalId,after}')::uuid FROM audit_events
           WHERE entity_type='match_substitution' AND entity_id=$1)
       UNION ALL SELECT entered_at_total_ms FROM match_participation_intervals WHERE source_command_id=$2`,
      [ack.eventId, commandId],
    )).rows;
    assert.deepEqual(movedIntervals.map(row => Number(row.position)), [0, 0]);

    const redCommandId = randomUUID();
    const red = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { authorization: "Bearer admin", ...proofHeaders },
      payload: { matchId, commandId: redCommandId, kind: "match.event",
        payload: { kind: "red_card", side: "team", subjectId: onPitchNow } },
    });
    assert.equal(red.statusCode, 201, red.body);
    const redEventId = red.json<{ receiptId: string }>().receiptId;
    const movedRed = await correct(redEventId, 8);
    assert.equal(movedRed.statusCode, 200, movedRed.body);
    const state = await app.inject({
      method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer admin" },
    });
    assert.equal(state.statusCode, 200, state.body);
    assert.equal(state.json().events.find((item: { receiptId: string }) => item.receiptId === redEventId)?.elapsedPeriodMs, 8000);
    const undoRed = await app.inject({ ...undoRequest, payload: { matchId, commandId: redCommandId } });
    assert.equal(undoRed.statusCode, 204, undoRed.body);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_participation_intervals WHERE match_id=$1 AND exited_at_total_ms IS NULL",
      [matchId],
    )).rows[0]?.count, 2);

    // Read after restart: the persisted intervals and event survive a new app instance.
    await app.close();
    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: false,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer admin") return { subject: "verified-admin-a" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();
    const events = await app.inject({
      method: "GET", url: `/api/v1/admin/matches/${matchId}/events`, headers: { authorization: "Bearer admin" },
    });
    assert.equal(events.statusCode, 200, events.body);
    const substitutions = events.json<Array<{
      kind: string; period: number | null; minute: number | null;
      outSubject: { subjectId: string } | null; inSubject: { subjectId: string } | null;
    }>>().filter((item) => item.kind === "substitution");
    assert.equal(substitutions.length >= 2, true);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_participation_intervals WHERE match_id = $1 AND exited_at_total_ms IS NULL",
      [matchId],
    )).rows[0]?.count, 2);
  } finally {
    if (app) await app.close().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  }
});
