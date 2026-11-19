import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import type { ActiveLiveSession, TerminatedLiveSession } from "../../src/domain/live-session-ownership.js";
import { prepareOfflineCommand } from "../../src/domain/offline-command.js";
import { PostgresOfflineCommandCustodyPort } from "../../src/persistence/offline-command-postgres.js";
import { PostgresLiveSessionOwnershipPort } from "../../src/persistence/live-session-ownership-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("offline custody stores terminated-session commands durably, idempotently and without touching sport data", {
  skip: !optedIn ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const connectionString = testDatabaseUrl!;
  const adminPool = new Pool({ connectionString });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    const version = await adminPool.query<{ server_version_num: string }>("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.server_version_num);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "offline custody integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `custody-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "Offline custody test"]);
    await pool.query(
      "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
      [matchId, seasonId, opponentId],
    );

    const rawProof = "integration-proof-value-0123456789abcdefghijkl";
    const session: ActiveLiveSession = {
      sessionId: randomUUID(),
      matchId,
      ownerSubject: "admin-custody",
      clientId: "ios-client-custody",
      possessionProofHash: createHash("sha256").update(rawProof, "utf8").digest("hex"),
      state: "active",
      startedAt: new Date().toISOString(),
    };
    const ownership = new PostgresLiveSessionOwnershipPort(pool);
    assert.equal((await ownership.acquireIfEmpty(session)).acquired, true);

    const custody = new PostgresOfflineCommandCustodyPort(pool);
    const prepared = prepareOfflineCommand({
      sessionId: session.sessionId,
      matchId,
      clientId: session.clientId,
      ownerSubject: session.ownerSubject,
      commandId: randomUUID(),
      kind: "match.event.goal",
      payload: { minute: 12 },
      enqueuedAt: "2026-11-19T12:10:00.000Z",
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) return;
    const command = { ...prepared.command, possessionProofHash: session.possessionProofHash };

    // While the LIVE is active, offline replay must not be stored as if applied.
    assert.deepEqual(await custody.enqueue(command), { accepted: false, reason: "live_session_active" });
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 0);

    const terminated: TerminatedLiveSession = {
      ...session,
      state: "terminated",
      endedAt: new Date().toISOString(),
      endedBy: "admin-custody",
      termination: "owner",
      reason: null,
    };
    assert.equal((await ownership.terminateIfCurrent(session.sessionId, terminated)).terminated, true);

    // Concurrent identical retries must produce exactly one durable receipt.
    const [first, second] = await Promise.all([custody.enqueue(command), custody.enqueue(command)]);
    assert.equal(first.accepted, true);
    assert.equal(second.accepted, true);
    if (!first.accepted || !second.accepted) return;
    assert.equal(first.receipt.receiptId, second.receipt.receiptId);
    assert.equal(first.receipt.status, "acceptedForReconciliation");
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands WHERE session_id = $1", [session.sessionId])).rowCount, 1);
    assert.equal(
      (await pool.query("SELECT 1 FROM audit_events WHERE entity_type = 'live_offline_command' AND entity_id = $1", [first.receipt.receiptId])).rowCount,
      1,
    );

    // Same command ID, different content: refused, receipt unchanged.
    const changed = prepareOfflineCommand({ ...command, payload: { minute: 13 } });
    assert.equal(changed.ok, true);
    if (!changed.ok) return;
    assert.deepEqual(
      await custody.enqueue({ ...changed.command, possessionProofHash: session.possessionProofHash }),
      { accepted: false, reason: "command_conflict" },
    );
    // Wrong proof or another admin subject: refused without a row.
    assert.deepEqual(
      await custody.enqueue({ ...command, possessionProofHash: "f".repeat(64) }),
      { accepted: false, reason: "session_owner_mismatch" },
    );
    assert.deepEqual(
      await custody.enqueue({ ...command, ownerSubject: "admin-other" }),
      { accepted: false, reason: "session_owner_mismatch" },
    );

    const match = await pool.query<{ status: string; published_at: Date | null }>(
      "SELECT status, published_at FROM matches WHERE id = $1", [matchId]);
    assert.deepEqual(match.rows[0], { status: "scheduled", published_at: null });
    assert.equal((await pool.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [matchId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM live_sessions WHERE state = 'active'")).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM live_offline_commands")).rowCount, 1);
  } finally {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
