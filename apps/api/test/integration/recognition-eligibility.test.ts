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

test("A3 recognition eligibility suggests only D5 participation evidence and never a lineup flag", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const competitionId = randomUUID();
    const ourParticipantId = randomUUID();
    const rivalParticipantId = randomUUID();
    const liveMatchId = randomUUID();
    const silentMatchId = randomUUID();
    const playerIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, 'eligibility', '2026-07-01', '2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, 'Eligibility opponent')", [opponentId]);
    for (const [index, id] of playerIds.entries()) {
      await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [id, `Player ${String.fromCharCode(65 + index)}`]);
    }
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official, number_of_periods, period_duration_seconds)
       VALUES ($1, $2, 'Eligibility league', 'league', true, 2, 1800)`,
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, source_kind)
       VALUES ($1, $3, 'Us', 'admin_entry'), ($2, $3, 'Rivals', 'admin_entry')`,
      [ourParticipantId, rivalParticipantId, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id = $2 WHERE id = $1", [competitionId, ourParticipantId]);
    await pool.query(
      `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status,
                            home_participant_id, away_participant_id)
       VALUES ($1, $2, $3, $4, true, now(), 'scheduled', $5, $6)`,
      [liveMatchId, seasonId, opponentId, competitionId, ourParticipantId, rivalParticipantId],
    );
    await pool.query(
      `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, played_on, status,
                            home_participant_id, away_participant_id)
       VALUES ($1, $2, $3, $4, true, '2026-10-05T15:00:00Z', '2026-10-05', 'completed', $5, $6)`,
      [silentMatchId, seasonId, opponentId, competitionId, ourParticipantId, rivalParticipantId],
    );

    const lineupId = randomUUID();
    await pool.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'eligibility fixture')`,
      [lineupId, liveMatchId],
    );
    const subjectIds: string[] = [];
    for (const [index, playerId] of playerIds.entries()) {
      const subjectId = randomUUID();
      subjectIds.push(subjectId);
      await pool.query("INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)", [subjectId, liveMatchId, playerId]);
      await pool.query(
        `INSERT INTO match_lineup_entries
           (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
         VALUES ($1, $2, $3, $4, $5, true, $6)`,
        [lineupId, liveMatchId, playerId, subjectId, index, index !== 2],
      );
    }

    // A real sport start opens the starters' intervals; that clock row is the
    // evidence that the match was actually started.
    const rawProof = randomBytes(32).toString("base64url");
    const session: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId: liveMatchId,
      ownerSubject: "verified-admin",
      clientId: "eligibility-client",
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
        if (authorization === "Bearer admin") return { subject: "verified-admin" };
        throw new DomainError(401, "authentication_required");
      },
    });
    await app.ready();

    const started = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/sport-clock",
      headers: {
        authorization: "Bearer admin",
        "x-live-session-id": session.sessionId,
        "x-live-client-id": session.clientId,
        "x-live-possession-proof": rawProof,
      },
      payload: {
        commandId: randomUUID(), matchId: liveMatchId, sessionId: session.sessionId, clientId: session.clientId,
        expectedClockRevision: 0, kind: "start", periodIndex: 1,
      },
    });
    assert.equal(started.statusCode, 201, started.body);

    // Player A plays one durable minute; player B only 500ms (below the D5
    // threshold); player D stays open and is only a projection.
    await pool.query(
      `UPDATE match_participation_intervals SET exited_at_total_ms = $3, end_clock_revision = 2
       WHERE match_id = $1 AND lineup_subject_id = $2`,
      [liveMatchId, subjectIds[0], 60_000],
    );
    await pool.query(
      `UPDATE match_participation_intervals SET exited_at_total_ms = $3, end_clock_revision = 2
       WHERE match_id = $1 AND lineup_subject_id = $2`,
      [liveMatchId, subjectIds[1], 500],
    );
    // Player C never entered, but the admin explicitly confirms the appearance.
    await pool.query(
      `INSERT INTO match_participation_facts (match_id, lineup_subject_id, status, reason, actor_subject)
       VALUES ($1, $2, 'confirmed', 'admin attestation', 'verified-admin')`,
      [liveMatchId, subjectIds[2]],
    );
    // Player D has an interval but the admin excludes the appearance.
    await pool.query(
      `INSERT INTO match_participation_facts (match_id, lineup_subject_id, status, reason, actor_subject)
       VALUES ($1, $2, 'excluded', 'admin correction', 'verified-admin')`,
      [liveMatchId, subjectIds[3]],
    );

    const eligibility = (query: string, authorization = "Bearer admin") => app!.inject({
      method: "GET",
      url: `/admin/v1/recognitions/eligibility?${query}`,
      headers: { authorization },
    });

    const matchScope = await eligibility(`matchId=${liveMatchId}`);
    assert.equal(matchScope.statusCode, 200, matchScope.body);
    const matchBody = matchScope.json<{
      players: Array<{ id: string; displayName: string }>;
      coverage: string;
      warning: string | null;
      consideredMatchIds: string[];
      matchesWithParticipation: string[];
      missingParticipationMatchIds: string[];
    }>();
    assert.deepEqual(matchBody.players.map((player) => player.id), [playerIds[0], playerIds[2]]);
    assert.deepEqual(matchBody.players.map((player) => player.displayName), ["Player A", "Player C"]);
    assert.equal(matchBody.coverage, "complete");
    assert.equal(matchBody.warning, null);
    assert.deepEqual(matchBody.consideredMatchIds, [liveMatchId]);
    assert.deepEqual(matchBody.matchesWithParticipation, [liveMatchId]);
    assert.deepEqual(matchBody.missingParticipationMatchIds, []);

    const periodScope = await eligibility("periodStart=2026-10-01&periodEnd=2026-10-31");
    assert.equal(periodScope.statusCode, 200, periodScope.body);
    const periodBody = periodScope.json<typeof matchBody>();
    assert.deepEqual(periodBody.players, []);
    assert.equal(periodBody.coverage, "partial");
    assert.equal(periodBody.warning, "participation_data_incomplete");
    assert.deepEqual(periodBody.consideredMatchIds, [silentMatchId]);

    const emptyPeriod = await eligibility("periodStart=2026-01-01&periodEnd=2026-01-31");
    assert.equal(emptyPeriod.statusCode, 200, emptyPeriod.body);
    assert.equal(emptyPeriod.json<typeof matchBody>().coverage, "not_available");

    for (const invalid of [
      `matchId=${liveMatchId}&periodStart=2026-10-01&periodEnd=2026-10-31`,
      "",
      "periodStart=2026-10-01",
      "periodStart=2026-10-31&periodEnd=2026-10-01",
    ]) {
      const response = await eligibility(invalid);
      assert.equal(response.statusCode, 400, `${invalid} -> ${response.body}`);
      assert.deepEqual(response.json(), { error: "recognition_reference_invalid" });
    }

    const missingMatch = await eligibility(`matchId=${randomUUID()}`);
    assert.equal(missingMatch.statusCode, 404, missingMatch.body);
    assert.deepEqual(missingMatch.json(), { error: "match_not_found" });

    const denied = await eligibility(`matchId=${liveMatchId}`, "Bearer denied");
    assert.equal(denied.statusCode, 401, denied.body);
  } finally {
    await app?.close().catch(() => {});
    await pool?.end().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  }
});
