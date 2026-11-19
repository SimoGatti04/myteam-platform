import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { PlatformService } from "../../src/platform/service.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("an active LIVE blocks legacy sport writes on its match only, until it is closed", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "LIVE fence integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const liveMatchId = randomUUID();
    const otherMatchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `fence-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "LIVE fence test"]);
    for (const matchId of [liveMatchId, otherMatchId]) {
      await pool.query(
        "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
        [matchId, seasonId, opponentId],
      );
    }

    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    const requested: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId: liveMatchId,
      ownerSubject: "admin-a",
      clientId: "client-1",
      possessionProofHash: "d".repeat(64),
      state: "active",
      startedAt: new Date().toISOString(),
    };
    const acquired = await ownership.acquireIfEmpty(requested);
    assert.equal(acquired.acquired, true);

    const service = new PlatformService(pool);
    const actor = { subject: "admin-a" };
    await assert.rejects(
      service.updateMatchSchedule(liveMatchId, { status: "postponed" }, actor),
      (error: unknown) => error instanceof DomainError && error.statusCode === 409 && error.code === "live_session_owner_required",
    );
    await assert.rejects(
      service.publishMatch(liveMatchId, actor),
      (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required",
    );

    const untouched = await pool.query<{ status: string; published_at: Date | null }>(
      "SELECT status, published_at FROM matches WHERE id = $1", [liveMatchId]);
    assert.equal(untouched.rows[0]?.status, "scheduled");
    assert.equal(untouched.rows[0]?.published_at, null);
    // Rejected writes committed nothing: the fixture inserted matches directly,
    // so any history/audit row here would prove a partial write.
    assert.equal((await pool.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [liveMatchId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM audit_events WHERE entity_id = $1::text", [liveMatchId])).rowCount, 0);

    // The same transaction fence admits only the full stored owner tuple.
    const ownerWrite = await service.updateMatchSchedule(liveMatchId, { status: "postponed" }, actor, requested);
    assert.equal(ownerWrite.status, "postponed");

    // D4: other matches stay writable while this LIVE is active.
    const publishedOther = await service.publishMatch(otherMatchId, actor);
    assert.equal(publishedOther.id, otherMatchId);

    const closed: TerminatedLiveSession = {
      ...requested,
      state: "terminated",
      endedAt: new Date().toISOString(),
      endedBy: "admin-a",
      termination: "emergency",
      reason: "integration fence test",
    };
    assert.equal((await ownership.terminateIfCurrent(requested.sessionId, closed)).terminated, true);

    await assert.rejects(
      service.updateMatchSchedule(liveMatchId, { status: "scheduled" }, actor, requested),
      (error: unknown) => error instanceof DomainError && error.code === "live_session_owner_required",
    );
    const scheduled = await service.updateMatchSchedule(liveMatchId, { status: "scheduled" }, actor);
    assert.equal(scheduled.status, "scheduled");
  } finally {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
