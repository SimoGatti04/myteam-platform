import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("PostgreSQL LIVE ownership is globally exclusive, atomic on close, and preserves match rows", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let firstPool: Pool | undefined;
  let secondPool: Pool | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "LIVE ownership integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    firstPool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    secondPool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(firstPool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const firstMatchId = randomUUID();
    const secondMatchId = randomUUID();
    await firstPool.query(
      "INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)",
      [seasonId, `live-test-${seasonId}`, "2026-07-01", "2027-06-30"],
    );
    await firstPool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "LIVE ownership test"]);
    for (const matchId of [firstMatchId, secondMatchId]) {
      await firstPool.query(
        "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
        [matchId, seasonId, opponentId],
      );
    }

    const firstCandidate = makeSession(firstMatchId);
    const secondCandidate = makeSession(secondMatchId);
    const [firstAttempt, secondAttempt] = await Promise.all([
      new PostgresLiveSessionOwnershipPort(firstPool).acquireIfEmpty(firstCandidate),
      new PostgresLiveSessionOwnershipPort(secondPool).acquireIfEmpty(secondCandidate),
    ]);
    const winners = [firstAttempt, secondAttempt].filter((result) => result.acquired);
    assert.equal(winners.length, 1, "only one match/client may own LIVE globally");
    assert.equal(await firstPool.query("SELECT id FROM live_sessions WHERE state = 'active'").then((result) => result.rowCount), 1);

    const winner = winners[0]!;
    if (!winner.acquired) throw new Error("unreachable");
    const closed: TerminatedLiveSession = {
      ...winner.session,
      state: "terminated",
      endedAt: new Date().toISOString(),
      endedBy: winner.session.ownerSubject,
      termination: "emergency",
      reason: "integration test termination",
    };
    const closeResult = await new PostgresLiveSessionOwnershipPort(secondPool).terminateIfCurrent(
      winner.session.sessionId,
      closed,
    );
    assert.equal(closeResult.terminated, true);
    assert.equal(await firstPool.query("SELECT id FROM live_sessions WHERE state = 'active'").then((result) => result.rowCount), 0);
    assert.equal(await firstPool.query("SELECT id FROM audit_events WHERE entity_type = 'live_session'").then((result) => result.rowCount), 1);
    assert.equal(await firstPool.query("SELECT id FROM matches").then((result) => result.rowCount), 2);

    const next = winner.session.matchId === firstMatchId ? secondMatchId : firstMatchId;
    assert.equal((await new PostgresLiveSessionOwnershipPort(secondPool).acquireIfEmpty(makeSession(next))).acquired, true);
  } finally {
    await secondPool?.end();
    await firstPool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

function makeSession(matchId: string): ActiveLiveSession {
  return {
    sessionId: randomUUID(),
    matchId,
    ownerSubject: `admin-${randomUUID()}`,
    clientId: `client-${randomUUID()}`,
    possessionProofHash: "a".repeat(64),
    state: "active",
    startedAt: new Date().toISOString(),
  };
}
