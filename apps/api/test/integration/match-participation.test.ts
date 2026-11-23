import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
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

test("A2.4 participation read model derives presence from intervals and admin facts override it", {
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
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "participation integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const competitionId = randomUUID();
    const ourParticipantId = randomUUID();
    const rivalParticipantId = randomUUID();
    const matchId = randomUUID();
    const idleMatchId = randomUUID();
    const playerIds = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `part-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, 'Participation opponent')", [opponentId]);
    for (const [index, id] of playerIds.entries()) {
      await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [id, `Player ${index + 1}`]);
    }
    await pool.query(
      `INSERT INTO competitions (id, season_id, name, category, is_official, number_of_periods, period_duration_seconds)
       VALUES ($1, $2, 'Two period league', 'league', true, 2, 1800)`,
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants (id, competition_id, display_name, source_kind)
       VALUES ($1, $3, 'Us', 'admin_entry'), ($2, $3, 'Rivals', 'admin_entry')`,
      [ourParticipantId, rivalParticipantId, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id = $2 WHERE id = $1", [competitionId, ourParticipantId]);
    for (const match of [matchId, idleMatchId]) {
      await pool.query(
        `INSERT INTO matches (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status,
                              home_participant_id, away_participant_id)
         VALUES ($1, $2, $3, $4, true, now(), 'scheduled', $5, $6)`,
        [match, seasonId, opponentId, competitionId, ourParticipantId, rivalParticipantId],
      );
    }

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
          "INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)",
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
    const [starterOne, benchOne, unusedOne] = (await createLineup(matchId, [0, 1])).map((id) => id) as string[];
    await createLineup(idleMatchId, [0]);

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

    const participation = async (match: string) => app!.inject({
      method: "GET", url: `/api/v1/admin/matches/${match}/participation`, headers: { authorization: "Bearer admin" },
    });
    const clock = (kind: "start" | "pause", expectedClockRevision: number) => app!.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/sport-clock",
      headers: {
        authorization: "Bearer admin",
        "x-live-session-id": session.sessionId,
        "x-live-client-id": session.clientId,
        "x-live-possession-proof": rawProof,
      },
      payload: {
        commandId: randomUUID(), matchId, sessionId: session.sessionId, clientId: session.clientId,
        expectedClockRevision, kind, ...(kind === "start" ? { periodIndex: 1 } : {}),
      },
    });

    // Before any sport start nothing is a presence.
    const beforeStart = await participation(matchId);
    assert.equal(beforeStart.statusCode, 200, beforeStart.body);
    const beforeDto = beforeStart.json<{
      started: boolean; entries: Array<{ status: string; minutesPlayedMs: number | null }>;
    }>();
    assert.equal(beforeDto.started, false);
    assert.equal(beforeDto.entries.every((entry) => entry.status === "unknown"), true);

    assert.equal((await clock("start", 0)).statusCode, 201);

    // Under one second the interval is still a projection, not a confirmed presence.
    const early = (await participation(matchId)).json<{
      started: boolean; elapsedTotalMs: number;
      entries: Array<{ subjectId: string; status: string; onPitch: boolean; minutesPlayedMs: number | null; minutesPrecision: string }>;
    }>();
    assert.equal(early.started, true);
    const earlyStarter = early.entries.find((entry) => entry.subjectId === starterOne)!;
    assert.equal(earlyStarter.onPitch, true);
    assert.equal(earlyStarter.status, "unknown");
    assert.equal(earlyStarter.minutesPlayedMs, null);
    assert.equal(earlyStarter.minutesPrecision, "unknown");

    await sleep(1100);
    const confirmed = (await participation(matchId)).json<{
      entries: Array<{ subjectId: string; status: string; minutesPlayedMs: number | null; minutesPrecision: string; liveProjectedMs: number | null }>;
    }>();
    const confirmedStarter = confirmed.entries.find((entry) => entry.subjectId === starterOne)!;
    assert.equal(confirmedStarter.status, "confirmed");
    assert.equal(confirmedStarter.minutesPrecision, "provisional");
    assert.equal(confirmedStarter.minutesPlayedMs, null);
    assert.ok((confirmedStarter.liveProjectedMs ?? 0) >= 1000);

    // Substitute the second starter out: his interval closes, the bench opens.
    const sub = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/substitution",
      headers: {
        authorization: "Bearer admin",
        "x-live-session-id": session.sessionId,
        "x-live-client-id": session.clientId,
        "x-live-possession-proof": rawProof,
      },
      payload: { commandId: randomUUID(), matchId, outSubjectId: benchOne, inSubjectId: unusedOne },
    });
    assert.equal(sub.statusCode, 201, sub.body);

    const afterSub = (await participation(matchId)).json<{
      entries: Array<{ subjectId: string; status: string; onPitch: boolean; minutesPlayedMs: number | null; minutesPrecision: string }>;
    }>();
    const outEntry = afterSub.entries.find((entry) => entry.subjectId === benchOne)!;
    const inEntry = afterSub.entries.find((entry) => entry.subjectId === unusedOne)!;
    assert.equal(outEntry.onPitch, false);
    assert.equal(outEntry.status, "confirmed");
    assert.equal(outEntry.minutesPrecision, "known");
    assert.ok((outEntry.minutesPlayedMs ?? 0) >= 1000);
    assert.equal(inEntry.onPitch, true);
    assert.equal(inEntry.status, "unknown");

    // While LIVE owns the match, a manual fact is refused without owner proof.
    const blockedFact = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/matches/${matchId}/participation/${benchOne}`,
      headers: { authorization: "Bearer admin" },
      payload: { status: "excluded", reason: "should be blocked" },
    });
    assert.equal(blockedFact.statusCode, 409, blockedFact.body);
    assert.deepEqual(blockedFact.json(), { error: "live_session_owner_required" });

    // A match without an active LIVE accepts an explicit admin fact.
    const idleLineup = (await pool.query<{ subject_id: string }>(
      "SELECT subject_id FROM match_lineup_entries WHERE match_id = $1 ORDER BY sort_order LIMIT 1", [idleMatchId],
    )).rows[0]!.subject_id;
    const upsert = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/matches/${idleMatchId}/participation/${idleLineup}`,
      headers: { authorization: "Bearer admin" },
      payload: { status: "confirmed", minutesOverrideMs: 1500, reason: "Referto cartaceo" },
    });
    assert.equal(upsert.statusCode, 200, upsert.body);
    const factEntry = upsert.json<{ entries: Array<{ subjectId: string; status: string; minutesPlayedMs: number | null; adminFact: { revision: number; reason: string } | null }> }>()
      .entries.find((entry) => entry.subjectId === idleLineup)!;
    assert.equal(factEntry.status, "confirmed");
    assert.equal(factEntry.minutesPlayedMs, 1500);
    assert.equal(factEntry.adminFact?.revision, 1);

    const secondUpsert = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/matches/${idleMatchId}/participation/${idleLineup}`,
      headers: { authorization: "Bearer admin" },
      payload: { status: "confirmed", minutesOverrideMs: null, reason: "Presenza senza minuti" },
    });
    assert.equal(secondUpsert.statusCode, 200, secondUpsert.body);
    const noMinutes = secondUpsert.json<{ entries: Array<{ subjectId: string; minutesPlayedMs: number | null; adminFact: { revision: number } | null }> }>()
      .entries.find((entry) => entry.subjectId === idleLineup)!;
    assert.equal(noMinutes.minutesPlayedMs, null);
    assert.equal(noMinutes.adminFact?.revision, 2);
    assert.equal((await pool.query(
      "SELECT count(*)::int AS count FROM audit_events WHERE entity_type = 'match_participation_fact' AND entity_id = $1",
      [`${idleMatchId}:${idleLineup}`],
    )).rows[0]?.count, 2);

    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/admin/matches/${idleMatchId}/participation/${idleLineup}/revoke`,
      headers: { authorization: "Bearer admin" },
      payload: { reason: "Errore di compilazione" },
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    const afterRevoke = revoked.json<{ entries: Array<{ subjectId: string; status: string; adminFact: unknown }> }>()
      .entries.find((entry) => entry.subjectId === idleLineup)!;
    assert.equal(afterRevoke.adminFact, null);
    // No sport start on this match: without evidence the status is unknown, not excluded.
    assert.equal(afterRevoke.status, "unknown");

    const unknownSubject = await app.inject({
      method: "PUT",
      url: `/api/v1/admin/matches/${idleMatchId}/participation/${randomUUID()}`,
      headers: { authorization: "Bearer admin" },
      payload: { status: "confirmed", reason: "not in lineup" },
    });
    assert.equal(unknownSubject.statusCode, 404, unknownSubject.body);
    assert.deepEqual(unknownSubject.json(), { error: "lineup_subject_not_found" });

    // Pause keeps the projection frozen and the open interval visible.
    assert.equal((await clock("pause", 1)).statusCode, 201);
    const paused = (await participation(matchId)).json<{
      elapsedTotalMs: number; entries: Array<{ subjectId: string; onPitch: boolean; minutesPrecision: string }>;
    }>();
    const pausedOpen = paused.entries.find((entry) => entry.subjectId === starterOne)!;
    assert.equal(pausedOpen.onPitch, true);
    assert.equal(pausedOpen.minutesPrecision, "partial");
  } finally {
    if (app) await app.close().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  }
});
