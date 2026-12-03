import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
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
    assert.equal(ownerWrite.status, "in_progress");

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


test("the authenticated schedule HTTP route carries LIVE proof through the PostgreSQL write fence", {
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
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "LIVE HTTP fence integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const liveMatchId = randomUUID();
    const otherMatchId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `http-fence-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "LIVE HTTP fence test"]);
    for (const matchId of [liveMatchId, otherMatchId]) {
      await pool.query(
        "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
        [matchId, seasonId, opponentId],
      );
    }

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

    const scheduleRequest = (status: "scheduled" | "postponed", extraHeaders: Record<string, string> = {}) =>
      app!.inject({
        method: "PATCH",
        url: `/api/v1/admin/matches/${liveMatchId}/schedule`,
        headers: { authorization: "Bearer integration-admin-a", ...extraHeaders },
        payload: { status },
      });
    const liveHeaders = {
      "x-live-session-id": session.sessionId,
      "x-live-client-id": session.clientId,
      "x-live-possession-proof": rawProof,
    };
    const assertDeniedWithoutMutation = async (headers: Record<string, string>, authorization?: string) => {
      const response = await app!.inject({
        method: "PATCH",
        url: `/api/v1/admin/matches/${liveMatchId}/schedule`,
        headers: { ...(authorization ? { authorization } : { authorization: "Bearer integration-admin-a" }), ...headers },
        payload: { status: "postponed" },
      });
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json<{ error: string }>().error, "live_session_owner_required");
      const match = await pool!.query<{ status: string }>("SELECT status FROM matches WHERE id = $1", [liveMatchId]);
      assert.equal(match.rows[0]?.status, "scheduled");
      assert.equal((await pool!.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [liveMatchId])).rowCount, 0);
      assert.equal((await pool!.query("SELECT 1 FROM audit_events WHERE entity_id = $1::text", [liveMatchId])).rowCount, 0);
    };

    // Authentication is verifier-derived. A forged actor header and no proof do not bypass the LIVE fence.
    const unauthenticated = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/matches/${liveMatchId}/schedule`,
      payload: { status: "postponed" },
    });
    assert.equal(unauthenticated.statusCode, 401);
    await assertDeniedWithoutMutation({ "x-admin-subject": "verified-admin-a", "x-live-owner-subject": "verified-admin-a" });
    await assertDeniedWithoutMutation({ ...liveHeaders, "x-live-session-id": randomUUID() });
    await assertDeniedWithoutMutation({ ...liveHeaders, "x-live-client-id": "another-device" });
    await assertDeniedWithoutMutation({ ...liveHeaders, "x-live-possession-proof": randomBytes(32).toString("base64url") });
    await assertDeniedWithoutMutation(liveHeaders, "Bearer integration-admin-b");

    // Exact proof succeeds; untrusted actor headers cannot change the audited actor.
    const ownerWrite = await scheduleRequest("postponed", {
      ...liveHeaders,
      "x-admin-subject": "forged-admin",
      "x-live-owner-subject": "forged-owner",
    });
    assert.equal(ownerWrite.statusCode, 200, ownerWrite.body);
    assert.equal(ownerWrite.json<{ status: string }>().status, "in_progress");
    const history = await pool.query<{ actor_subject: string; status: string }>(
      "SELECT actor_subject, status FROM match_schedule_history WHERE match_id = $1", [liveMatchId],
    );
    assert.deepEqual(history.rows, [{ actor_subject: "verified-admin-a", status: "postponed" }]);
    const audit = await pool.query<{ actor_subject: string; operation: string }>(
      "SELECT actor_subject, operation FROM audit_events WHERE entity_id = $1::text ORDER BY recorded_at, id", [liveMatchId],
    );
    assert.deepEqual(audit.rows, [
      { actor_subject: "verified-admin-a", operation: "reschedule" },
      { actor_subject: "verified-admin-a", operation: "field_authority_admin" },
    ]);

    // Other matches remain writable; explicit emergency termination does not erase sports history.
    const otherWrite = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/matches/${otherMatchId}/schedule`,
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { status: "postponed" },
    });
    assert.equal(otherWrite.statusCode, 200, otherWrite.body);
    const terminated = await app.inject({
      method: "POST",
      url: "/api/v1/admin/live/emergency-terminate",
      headers: { authorization: "Bearer integration-admin-a" },
      payload: { reason: "integration test emergency stop" },
    });
    assert.equal(terminated.statusCode, 200, terminated.body);

    await assertDeniedWithoutMutationAfterTermination(app, pool, liveMatchId, liveHeaders);
    const legacyAfterStop = await scheduleRequest("scheduled");
    assert.equal(legacyAfterStop.statusCode, 200, legacyAfterStop.body);
    const finalHistory = await pool.query<{ actor_subject: string; status: string }>(
      "SELECT actor_subject, status FROM match_schedule_history WHERE match_id = $1", [liveMatchId],
    );
    assert.deepEqual(
      finalHistory.rows.sort((a, b) => a.status.localeCompare(b.status)),
      [
        { actor_subject: "verified-admin-a", status: "postponed" },
        { actor_subject: "verified-admin-a", status: "scheduled" },
      ].sort((a, b) => a.status.localeCompare(b.status)),
    );
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

async function assertDeniedWithoutMutationAfterTermination(
  app: ReturnType<typeof createApp>,
  pool: Pool,
  matchId: string,
  headers: Record<string, string>,
): Promise<void> {
  const response = await app.inject({
    method: "PATCH",
    url: `/api/v1/admin/matches/${matchId}/schedule`,
    headers: { authorization: "Bearer integration-admin-a", ...headers },
    payload: { status: "scheduled" },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json<{ error: string }>().error, "live_session_owner_required");
  assert.equal((await pool.query<{ status: string }>("SELECT status FROM matches WHERE id = $1", [matchId])).rows[0]?.status, "postponed");
  assert.equal((await pool.query("SELECT 1 FROM match_schedule_history WHERE match_id = $1", [matchId])).rowCount, 1);
  assert.equal((await pool.query("SELECT 1 FROM audit_events WHERE entity_id = $1::text", [matchId])).rowCount, 2);
}
