import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("PostgreSQL server-authoritative LIVE clock advances, pauses, changes period and survives API restart", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let app: ReturnType<typeof createApp> | undefined;
  let pool: Pool | undefined;
  try {
    const version = Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    const verifyAdminToken = async (auth: string | undefined) => {
      if (auth === "Bearer clock-admin") return { subject: "clock-admin" };
      throw new DomainError(401, "invalid_access_token");
    };
    const startApp = async () => {
      const instance = createApp({ logger: false, pool: pool!, liveAcquireEnabled: true, verifyAdminToken });
      await instance.ready();
      return instance;
    };
    app = await startApp();
    const headers = { authorization: "Bearer clock-admin" };
    const post = async (path: string, payload: object) => {
      const response = await app!.inject({ method: "POST", url: path, headers, payload });
      assert.ok(response.statusCode >= 200 && response.statusCode < 300, `${path}: ${response.statusCode} ${response.body}`);
      return response.json<Record<string, any>>();
    };
    const season = await post("/api/v1/admin/seasons", { label: "Clock season", startsOn: "2026-07-01", endsOn: "2027-06-30" });
    const competition = await post("/api/v1/admin/competitions", {
      seasonId: season.id, name: "Clock competition", category: "league", isOfficial: true,
      participants: [{ ref: "home", displayName: "Home" }, { ref: "away", displayName: "Away" }], ourParticipantRef: "home",
    });
    assert.equal(competition.numberOfPeriods, null);
    const settings = await app.inject({ method: "PUT", url: `/api/v1/admin/competitions/${competition.id}/clock-settings`, headers,
      payload: { numberOfPeriods: 2, periodDurationSeconds: 1200 } });
    assert.equal(settings.statusCode, 200, settings.body);
    const participants = await app.inject({ method: "GET", url: `/api/v1/admin/competitions/${competition.id}/participants`, headers });
    const ids = participants.json<{ participants: Array<{ id: string; displayName: string }> }>().participants;
    const home = ids.find((row) => row.displayName === "Home")!.id;
    const away = ids.find((row) => row.displayName === "Away")!.id;
    const match = await post("/api/v1/admin/matches", {
      seasonId: season.id, competitionId: competition.id, homeParticipantId: home, awayParticipantId: away,
      isOfficial: true, status: "scheduled", scheduledAt: "2026-11-20T18:00:00.000Z",
    });
    const starterPlayerId = randomUUID();
    const otherStarterPlayerId = randomUUID();
    const starterSubjectId = randomUUID();
    const otherStarterSubjectId = randomUUID();
    const lineupId = randomUUID();
    await pool.query("INSERT INTO players (id, display_name) VALUES ($1, 'Clock starter'), ($2, 'Clock second starter')", [starterPlayerId, otherStarterPlayerId]);
    await pool.query(
      "INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason) VALUES ($1,$2,1,'admin_entry','clock-admin','clock fixture')",
      [lineupId, match.id],
    );
    await pool.query(
      "INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1,$3,$4),($2,$3,$5)",
      [starterSubjectId, otherStarterSubjectId, match.id, starterPlayerId, otherStarterPlayerId],
    );
    await pool.query(
      "INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, subject_id, sort_order, present, starter) VALUES ($1,$2,$3,$4,0,true,true),($1,$2,$5,$6,1,true,true)",
      [lineupId, match.id, starterPlayerId, starterSubjectId, otherStarterPlayerId, otherStarterSubjectId],
    );
    await pool.query("INSERT INTO team_profile (id, name, published_at) VALUES (1, 'Clock team', clock_timestamp())");
    await pool.query("UPDATE matches SET published_at = clock_timestamp() WHERE id = $1", [match.id]);
    const acquired = await post("/api/v1/admin/live/acquire", { matchId: match.id, clientId: "clock-browser" });
    const liveHeaders = { ...headers, "x-live-session-id": acquired.sessionId,
      "x-live-client-id": acquired.clientId, "x-live-possession-proof": acquired.possessionProof };
    const send = async (command: Record<string, unknown>) => {
      const response = await app!.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: liveHeaders, payload: command });
      assert.ok(response.statusCode === 200 || response.statusCode === 201, `${response.statusCode}: ${response.body}`);
      return response.json<Record<string, any>>();
    };
    const startCommand = { commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId,
      clientId: acquired.clientId, expectedClockRevision: 0, kind: "start", periodIndex: 1 };
    const acquiredParticipation = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM match_participation_intervals WHERE match_id = $1", [match.id],
    );
    assert.equal(acquiredParticipation.rows[0]!.count, 0, "acquiring LIVE alone must not create participation");
    const start = await send(startCommand);
    assert.equal(start.running, true);
    const openedIntervals = await pool.query<{ lineup_subject_id: string; entered_at_total_ms: number; source_kind: string; source_command_id: string }>(
      "SELECT lineup_subject_id, entered_at_total_ms::int, source_kind, source_command_id FROM match_participation_intervals WHERE match_id = $1 ORDER BY entered_at_total_ms, lineup_subject_id",
      [match.id],
    );
    assert.deepEqual(openedIntervals.rows, [starterSubjectId, otherStarterSubjectId].sort().map(subject => ({
      lineup_subject_id: subject,
      entered_at_total_ms: 0,
      source_kind: "live_command",
      source_command_id: startCommand.commandId,
    })), "the first sport start opens the starters on the total-ms axis");
    const publicScoreboard = await app.inject({ method: "GET", url: `/api/v1/public/matches/${match.id}/scoreboard` });
    assert.equal(publicScoreboard.statusCode, 200, publicScoreboard.body);
    const publicClock = publicScoreboard.json<{ status: string; clock: { running: boolean; periodIndex: number } | null }>();
    assert.equal(publicClock.status, "live");
    assert.equal(publicClock.clock?.running, true);
    assert.equal(publicClock.clock?.periodIndex, 1);
    const startRetry = await send(startCommand);
    assert.equal(startRetry.receiptId, start.receiptId);
    assert.equal(startRetry.appliedAt, start.appliedAt);
    const overrun = await send({ commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId,
      clientId: acquired.clientId, expectedClockRevision: 1, kind: "adjust", periodIndex: 1,
      elapsedPeriodMs: 1_500_000, elapsedTotalMs: 1_500_000, reason: "period continued past expected duration" });
    assert.equal(overrun.periodIndex, 1);
    assert.equal(overrun.elapsedPeriodMs, 1_500_000, "the stopwatch can exceed the nominal period duration");
    const redCardCommand = { commandId: randomUUID(), matchId: match.id, kind: "match.event", payload: {
      kind: "red_card", creditedSide: "team", periodIndex: 1, minute: 25, subjectId: starterSubjectId,
    } };
    const redCard = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: liveHeaders, payload: redCardCommand });
    assert.equal(redCard.statusCode, 201, redCard.body);
    const redCardRetry = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: liveHeaders, payload: redCardCommand });
    assert.equal(redCardRetry.statusCode, 200, redCardRetry.body);
    assert.equal(redCardRetry.json<{ receiptId: string }>().receiptId, redCard.json<{ receiptId: string }>().receiptId);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM match_events WHERE match_id = $1 AND kind = 'red_card'", [match.id],
    )).rows[0]!.count, 1);
    const redCardExit = (await pool.query<{ exited_at_total_ms: number | null }>(
      "SELECT exited_at_total_ms::int FROM match_participation_intervals WHERE match_id = $1 AND lineup_subject_id = $2",
      [match.id, starterSubjectId],
    )).rows[0]!;
    assert.ok((redCardExit.exited_at_total_ms ?? 0) >= 1_500_000, "red card closes the active participation interval at current stopwatch time");
    const stale = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: liveHeaders,
      payload: { commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId, clientId: acquired.clientId,
        expectedClockRevision: 0, kind: "pause" } });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json<{ error: string }>().error, "command_revision_conflict");
    await new Promise((resolve) => setTimeout(resolve, 35));
    let state = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers });
    assert.equal(state.statusCode, 200, state.body);
    assert.ok(state.json<{ clock: { elapsedPeriodMs: number } }>().clock.elapsedPeriodMs >= 20);
    const pause = await send({ commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId,
      clientId: acquired.clientId, expectedClockRevision: 2, kind: "pause" });
    assert.equal(pause.running, false);
    const pausedElapsed = pause.elapsedPeriodMs as number;
    await new Promise((resolve) => setTimeout(resolve, 35));
    state = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers });
    assert.equal(state.json<{ clock: { elapsedPeriodMs: number } }>().clock.elapsedPeriodMs, pausedElapsed);
    const next = await send({ commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId,
      clientId: acquired.clientId, expectedClockRevision: 3, kind: "next_period" });
    assert.equal(next.periodIndex, 2);
    assert.equal(next.elapsedPeriodMs, 0);
    const beyond = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: liveHeaders,
      payload: { commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId, clientId: acquired.clientId,
        expectedClockRevision: 4, kind: "next_period" } });
    assert.equal(beyond.statusCode, 409);
    assert.equal(beyond.json<{ error: string }>().error, "live_clock_period_limit_reached");
    await app.close(); app = undefined;
    app = await startApp();
    state = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers });
    assert.equal(state.statusCode, 200, state.body);
    assert.equal(state.json<{ clock: { periodIndex: number } }>().clock.periodIndex, 2);

    const resumed = await send({ commandId: randomUUID(), matchId: match.id, sessionId: acquired.sessionId,
      clientId: acquired.clientId, expectedClockRevision: 4, kind: "resume" });
    assert.equal(resumed.running, true);
    await new Promise((resolve) => setTimeout(resolve, 35));
    const close = await app.inject({ method: "POST", url: "/api/v1/admin/live/close", headers,
      payload: { matchId: match.id, sessionId: acquired.sessionId, clientId: acquired.clientId,
        possessionProof: acquired.possessionProof } });
    assert.equal(close.statusCode, 200, close.body);
    state = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers });
    const frozen = state.json<{ clock: { running: boolean; elapsedTotalMs: number } }>().clock;
    assert.equal(frozen.running, false);
    await new Promise((resolve) => setTimeout(resolve, 35));
    state = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers });
    assert.equal(state.json<{ clock: { elapsedTotalMs: number } }>().clock.elapsedTotalMs, frozen.elapsedTotalMs);
    const completed = await app.inject({
      method: "PUT", url: `/api/v1/admin/matches/${match.id}/result`, headers,
      payload: { teamScore: 1, opponentScore: 0, reason: "match conclusion" },
    });
    assert.equal(completed.statusCode, 200, completed.body);
    const closedInterval = (await pool.query<{ exited_at_total_ms: number; end_clock_revision: number }>(
      "SELECT exited_at_total_ms::int, end_clock_revision::int FROM match_participation_intervals WHERE match_id = $1 AND lineup_subject_id = $2",
      [match.id, otherStarterSubjectId],
    )).rows[0];
    const frozenClockRevision = (await pool.query<{ revision: number }>(
      "SELECT revision::int FROM match_sport_clock WHERE match_id = $1", [match.id],
    )).rows[0]!.revision;
    assert.deepEqual(closedInterval, {
      exited_at_total_ms: frozen.elapsedTotalMs, end_clock_revision: frozenClockRevision,
    }, "sport completion closes the open interval at the frozen authoritative total");

    const secondMatch = await post("/api/v1/admin/matches", {
      seasonId: season.id, competitionId: competition.id, homeParticipantId: home, awayParticipantId: away,
      isOfficial: true, status: "scheduled", scheduledAt: "2026-11-21T18:00:00.000Z",
    });
    const secondAcquired = await post("/api/v1/admin/live/acquire", { matchId: secondMatch.id, clientId: "clock-browser-2" });
    const secondHeaders = { ...headers, "x-live-session-id": secondAcquired.sessionId,
      "x-live-client-id": secondAcquired.clientId, "x-live-possession-proof": secondAcquired.possessionProof };
    const secondStart = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: secondHeaders,
      payload: { commandId: randomUUID(), matchId: secondMatch.id, sessionId: secondAcquired.sessionId,
        clientId: secondAcquired.clientId, expectedClockRevision: 0, kind: "start", periodIndex: 1 } });
    assert.equal(secondStart.statusCode, 201, secondStart.body);
    await new Promise((resolve) => setTimeout(resolve, 35));
    const lateLineupId = randomUUID();
    const lateSubjectId = randomUUID();
    await pool.query(
      "INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason) VALUES ($1,$2,1,'admin_entry','clock-admin','late lineup')",
      [lateLineupId, secondMatch.id],
    );
    await pool.query("INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1,$2,$3)",
      [lateSubjectId, secondMatch.id, starterPlayerId]);
    await pool.query(
      "INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, subject_id, sort_order, present, starter) VALUES ($1,$2,$3,$4,0,true,true)",
      [lateLineupId, secondMatch.id, starterPlayerId, lateSubjectId],
    );
    const secondCommand = { matchId: secondMatch.id, sessionId: secondAcquired.sessionId,
      clientId: secondAcquired.clientId, expectedClockRevision: 1 };
    const lateLineup = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/starting-lineup",
      headers: secondHeaders, payload: { ...secondCommand, commandId: randomUUID(), subjectIds: [lateSubjectId] } });
    assert.equal(lateLineup.statusCode, 201, lateLineup.body);
    assert.ok(lateLineup.json<{ elapsedTotalMs: number }>().elapsedTotalMs > 0);
    const lateRed = { commandId: randomUUID(), matchId: secondMatch.id, kind: "match.event",
      payload: { kind: "red_card", creditedSide: "team", periodIndex: 1, minute: 0, subjectId: lateSubjectId } };
    const record = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: secondHeaders, payload: lateRed });
    assert.equal(record.statusCode, 201, record.body);
    const rewind = () => app!.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock",
      headers: secondHeaders, payload: { ...secondCommand, commandId: randomUUID(), kind: "adjust",
        periodIndex: 1, elapsedPeriodMs: 0, elapsedTotalMs: 0, reason: "reset after undo" } });
    const blocked = await rewind();
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json<{ error: string }>().error, "live_clock_adjust_before_participation");
    const undo = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/undo-event",
      headers: secondHeaders, payload: { matchId: secondMatch.id, commandId: lateRed.commandId } });
    assert.equal(undo.statusCode, 204, undo.body);
    const corrected = await rewind();
    assert.equal(corrected.statusCode, 201, corrected.body);
    const entry = await pool.query(
      "SELECT entered_at_total_ms::int, exited_at_total_ms FROM match_participation_intervals WHERE match_id=$1",
      [secondMatch.id],
    );
    assert.deepEqual(entry.rows, [{ entered_at_total_ms: 0, exited_at_total_ms: null }]);
    await new Promise((resolve) => setTimeout(resolve, 35));
    const secondCompleted = await app.inject({ method: "PUT", url: `/api/v1/admin/matches/${secondMatch.id}/result`, headers: secondHeaders,
      payload: { teamScore: 0, opponentScore: 0, reason: "complete while running" } });
    assert.equal(secondCompleted.statusCode, 200, secondCompleted.body);
    const runningFrozen = (await pool.query<{ running: boolean; elapsed_total_ms: number; revision: number }>(
      "SELECT running, elapsed_total_ms::int, revision::int FROM match_sport_clock WHERE match_id = $1", [secondMatch.id],
    )).rows[0]!;
    assert.equal(runningFrozen.running, false);
    assert.ok(runningFrozen.elapsed_total_ms >= 20);
    assert.equal(runningFrozen.revision, 3);
    const freezeLedger = (await pool.query<{ kind: string; reason: string }>(
      "SELECT kind, reason FROM live_match_sport_clock_commands WHERE match_id = $1 ORDER BY applied_at DESC, command_id DESC LIMIT 1",
      [secondMatch.id],
    )).rows[0];
    assert.deepEqual(freezeLedger, { kind: "session_freeze", reason: "complete while running" });

    const unscheduledMatch = await post("/api/v1/admin/matches", {
      seasonId: season.id, competitionId: competition.id, homeParticipantId: home, awayParticipantId: away,
      isOfficial: true, status: "scheduled", scheduledDate: "2026-11-22",
    });
    const unscheduled = await app.inject({
      method: "PATCH", url: `/api/v1/admin/matches/${unscheduledMatch.id}/schedule`, headers,
      payload: { status: "to_be_scheduled", scheduledAt: null, reason: "Gara senza data concordata" },
    });
    assert.equal(unscheduled.statusCode, 200, unscheduled.body);
    const updatedSchedule = unscheduled.json();
    assert.equal(updatedSchedule.status, "to_be_scheduled");
    assert.equal(updatedSchedule.scheduledDate, null);
    assert.equal(updatedSchedule.scheduledTime, null);
  } finally {
    await app?.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
