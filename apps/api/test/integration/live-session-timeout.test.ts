import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { expireDueLiveSessions } from "../../src/persistence/live-session-timeout-dispatcher.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApiProcess(databaseUrl: string, port: number): Promise<ChildProcess> {
  const env = { ...process.env };
  for (const key of ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JWKS_URL", "OIDC_ADMIN_SCOPE",
    "LOGTO_ISSUER", "LOGTO_AUDIENCE", "LOGTO_JWKS_URL", "LOGTO_ADMIN_SCOPE"]) delete env[key];
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: process.cwd(),
    env: { ...env, DATABASE_URL: databaseUrl, HOST: "127.0.0.1", PORT: String(port),
      LIVE_ACQUIRE_ENABLED: "false", PROVIDER_NETWORK_ENABLED: "false" },
    stdio: "ignore",
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("API child process exited before readiness");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`);
      if (response.status === 200) {
        Object.assign(child, { readyExit: exited });
        return child;
      }
    } catch { /* listener is not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  await exited;
  throw new Error("API child process did not become ready");
}

async function stopApiProcess(child: ChildProcess): Promise<void> {
  const exited = (child as ChildProcess & { readyExit?: Promise<void> }).readyExit;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  if (exited) {
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    if (exited) await exited;
  }
}

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("PostgreSQL LIVE timeout policy is audited and expiry freezes exactly at the deadline", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let secondPool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const childProcesses: ChildProcess[] = [];
  try {
    const version = Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, "LIVE timeout integration requires PostgreSQL 16");
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    secondPool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: true,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer timeout-admin") return { subject: "timeout-admin" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();
    const headers = { authorization: "Bearer timeout-admin" };
    const post = async (url: string, payload: object) => app!.inject({ method: "POST", url, headers, payload });
    const get = async (url: string) => app!.inject({ method: "GET", url, headers });

    const policy0 = await get("/api/v1/admin/live/timeout-policy");
    assert.equal(policy0.statusCode, 200, policy0.body);
    assert.deepEqual(policy0.json(), { maxSessionDurationSeconds: null, revision: 1 });
    const invalidPolicy = await app.inject({ method: "PUT", url: "/api/v1/admin/live/timeout-policy", headers,
      payload: { maxSessionDurationSeconds: 30, expectedRevision: 1, reason: "too short" } });
    assert.equal(invalidPolicy.statusCode, 400, invalidPolicy.body);
    const policy1 = await app.inject({ method: "PUT", url: "/api/v1/admin/live/timeout-policy", headers,
      payload: { maxSessionDurationSeconds: 60, expectedRevision: 1, reason: "Limitare una sessione LIVE" } });
    assert.equal(policy1.statusCode, 200, policy1.body);
    assert.deepEqual(policy1.json(), { maxSessionDurationSeconds: 60, revision: 2 });
    const stalePolicy = await app.inject({ method: "PUT", url: "/api/v1/admin/live/timeout-policy", headers,
      payload: { maxSessionDurationSeconds: null, expectedRevision: 1, reason: "stale update" } });
    assert.equal(stalePolicy.statusCode, 409, stalePolicy.body);

    const season = await (await post("/api/v1/admin/seasons", {
      label: "Timeout season", startsOn: "2026-07-01", endsOn: "2027-06-30",
    })).json<{ id: string }>();
    const opponent = await (await post("/api/v1/admin/opponents", { name: "Timeout opponent" })).json<{ id: string }>();
    const matchResponse = await post("/api/v1/admin/matches", {
      seasonId: season.id, opponentId: opponent.id, isOfficial: true,
      scheduledAt: "2026-11-22T18:00:00.000Z", status: "scheduled",
    });
    assert.equal(matchResponse.statusCode, 201, matchResponse.body);
    const match = matchResponse.json<{ id: string }>();

    const acquireResponse = await post("/api/v1/admin/live/acquire", { matchId: match.id, clientId: "timeout-ios" });
    assert.equal(acquireResponse.statusCode, 201, acquireResponse.body);
    const acquired = acquireResponse.json<{ sessionId: string; clientId: string; startedAt: string; possessionProof: string; autoCloseAt: string }>();
    assert.ok(Date.parse(acquired.autoCloseAt) > Date.now());
    const activeState = await get("/api/v1/admin/live/state");
    assert.equal(activeState.statusCode, 200, activeState.body);
    assert.equal(activeState.json().session.autoCloseAt, acquired.autoCloseAt);
    const policy2 = await app.inject({ method: "PUT", url: "/api/v1/admin/live/timeout-policy", headers,
      payload: { maxSessionDurationSeconds: 120, expectedRevision: 2, reason: "Aggiornamento per le prossime sessioni" } });
    assert.equal(policy2.statusCode, 200, policy2.body);
    assert.equal((await pool.query<{ auto_close_at: Date }>("SELECT auto_close_at FROM live_sessions WHERE id = $1", [acquired.sessionId])).rows[0]!.auto_close_at.toISOString(), acquired.autoCloseAt,
      "a policy update must not change a running session's captured deadline");

    // Simulate a clock running across the configured deadline, then let the
    // same durable sweep used at process startup/timer perform the transition.
    const deadlineRow = await pool.query<{ auto_close_at: Date }>(
      "UPDATE live_sessions SET auto_close_at = clock_timestamp() - interval '1 second' WHERE id = $1 RETURNING auto_close_at",
      [acquired.sessionId],
    );
    const deadline = deadlineRow.rows[0]!.auto_close_at;
    const clockCommandId = randomUUID();
    await pool.query(
      `INSERT INTO live_match_sport_clock_commands
         (command_id, receipt_id, match_id, session_id, client_id, owner_subject, expected_revision,
          kind, period_index, elapsed_period_ms, elapsed_total_ms, running, running_since_utc)
       VALUES ($1,$2,$3,$4,$5,'timeout-admin',0,'start',1,1000,1000,true,$6)`,
      [clockCommandId, randomUUID(), match.id, acquired.sessionId, acquired.clientId,
        new Date(deadline.getTime() - 10_000)],
    );
    await pool.query(
      `INSERT INTO match_sport_clock
         (match_id, session_id, client_id, owner_subject, period_index, elapsed_period_ms, elapsed_total_ms,
          running_since_utc, running, revision, last_command_id, updated_at)
       VALUES ($1,$2,$3,'timeout-admin',1,1000,1000,$4,true,1,$5,$4)`,
      [match.id, acquired.sessionId, acquired.clientId, new Date(deadline.getTime() - 10_000), clockCommandId],
    );
    assert.equal(await expireDueLiveSessions(pool), true);
    assert.equal(await expireDueLiveSessions(pool), false, "timeout retry must not create a second transition");
    const session = await pool.query<{ state: string; termination: string; reason: string; ended_at: Date }>(
      "SELECT state, termination, reason, ended_at FROM live_sessions WHERE id = $1", [acquired.sessionId],
    );
    assert.equal(session.rows[0]!.state, "terminated");
    assert.equal(session.rows[0]!.termination, "timeout");
    assert.equal(session.rows[0]!.reason, "configured_session_limit");
    assert.ok(session.rows[0]!.ended_at.getTime() >= deadline.getTime());
    const terminatedState = await get("/api/v1/admin/live/state");
    assert.equal(terminatedState.statusCode, 200, terminatedState.body);
    assert.deepEqual(terminatedState.json().session, {
      sessionId: acquired.sessionId, matchId: match.id, clientId: acquired.clientId,
      state: "terminated", startedAt: acquired.startedAt, autoCloseAt: deadline.toISOString(),
      endedAt: session.rows[0]!.ended_at.toISOString(),
    });

    const frozen = await pool.query<{ elapsed_period_ms: string; elapsed_total_ms: string; running: boolean; running_since_utc: Date | null }>(
      "SELECT elapsed_period_ms, elapsed_total_ms, running, running_since_utc FROM match_sport_clock WHERE match_id = $1", [match.id],
    );
    assert.deepEqual(frozen.rows[0], {
      elapsed_period_ms: "11000", elapsed_total_ms: "11000", running: false, running_since_utc: null,
    });
    const freezeAudit = await pool.query<{ reason: string; applied_at: Date }>(
      "SELECT reason, applied_at FROM live_match_sport_clock_commands WHERE match_id = $1 AND kind = 'session_freeze'", [match.id],
    );
    assert.equal(freezeAudit.rowCount, 1);
    assert.equal(freezeAudit.rows[0]!.reason, "configured_session_limit");
    assert.ok(freezeAudit.rows[0]!.applied_at.getTime() >= deadline.getTime());
    assert.equal((await pool.query("SELECT status FROM matches WHERE id = $1", [match.id])).rows[0]!.status, "scheduled");

    const oldProof = await post("/api/v1/admin/live/resume", {
      matchId: match.id, sessionId: acquired.sessionId, clientId: acquired.clientId,
      possessionProof: acquired.possessionProof,
    });
    assert.equal(oldProof.statusCode, 409, oldProof.body);
    const staleCommand = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events",
      headers: { ...headers, "x-live-session-id": acquired.sessionId, "x-live-client-id": acquired.clientId,
        "x-live-possession-proof": acquired.possessionProof },
      payload: { commandId: randomUUID(), matchId: match.id, kind: "match.event",
        payload: { kind: "goal", side: "team", period: 1, minute: 1 } },
    });
    assert.equal(staleCommand.statusCode, 409, staleCommand.body);
    assert.equal((await pool.query("SELECT 1 FROM match_events WHERE match_id = $1", [match.id])).rowCount, 0);
    const newSessionResponse = await post("/api/v1/admin/live/new-session", {
      matchId: match.id, clientId: "timeout-ios-2", expectedEndedSessionId: acquired.sessionId,
      requestId: randomUUID(), reason: "Ripresa dopo timeout amministrativo",
    });
    assert.equal(newSessionResponse.statusCode, 201, newSessionResponse.body);
    const next = newSessionResponse.json<{ sessionId: string; autoCloseAt: string; possessionProof: string }>();
    assert.notEqual(next.sessionId, acquired.sessionId);
    assert.ok(Date.parse(next.autoCloseAt) - Date.now() > 115_000);

    const audits = await pool.query<{ operation: string }>(
      "SELECT operation FROM audit_events WHERE entity_type = 'live_session' AND entity_id = $1 ORDER BY recorded_at", [acquired.sessionId],
    );
    assert.ok(audits.rows.some(({ operation }) => operation === "live_session_terminated"));

    await pool.query("UPDATE live_sessions SET auto_close_at = clock_timestamp() - interval '1 second' WHERE id = $1", [next.sessionId]);
    const [sweepWon, ownerClose] = await Promise.all([
      expireDueLiveSessions(secondPool!),
      post("/api/v1/admin/live/close", {
        sessionId: next.sessionId, matchId: match.id, clientId: "timeout-ios-2",
        possessionProof: next.possessionProof,
      }),
    ]);
    assert.equal(typeof sweepWon, "boolean");
    assert.equal(ownerClose.statusCode, 409, ownerClose.body);
    const racedSession = await pool.query<{ state: string; termination: string; ended_by: string }>(
      "SELECT state,termination,ended_by FROM live_sessions WHERE id = $1", [next.sessionId],
    );
    assert.deepEqual(racedSession.rows[0], {
      state: "terminated", termination: "timeout", ended_by: "system:live-timeout",
    }, "an expired session must not be manually closed after the timeout fence wins");
    assert.equal(
      (await pool.query("SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated'", [next.sessionId])).rowCount,
      1,
      "the sweep and concurrent close must persist exactly one terminal transition",
    );

    const emergencySessionResponse = await post("/api/v1/admin/live/acquire", {
      matchId: match.id, clientId: "timeout-emergency-ios",
    });
    assert.equal(emergencySessionResponse.statusCode, 201, emergencySessionResponse.body);
    const emergencySession = emergencySessionResponse.json<{ sessionId: string; clientId: string; possessionProof: string }>();
    const emergencyTransferResponse = await post("/api/v1/admin/live/transfer/request", {
      matchId: match.id, sessionId: emergencySession.sessionId, clientId: emergencySession.clientId,
      possessionProof: emergencySession.possessionProof, targetClientId: "timeout-emergency-web",
      expectedQueueHighWatermark: 0, attestedPendingCount: 0, attestedInFlightCount: 0,
    });
    assert.equal(emergencyTransferResponse.statusCode, 201, emergencyTransferResponse.body);
    const emergencyTransfer = emergencyTransferResponse.json<{ transferId: string }>();
    await pool.query("UPDATE live_sessions SET auto_close_at = clock_timestamp() - interval '1 second' WHERE id = $1", [emergencySession.sessionId]);
    const [emergencySweep] = await Promise.all([
      expireDueLiveSessions(secondPool!),
      post("/api/v1/admin/live/emergency-terminate", { reason: "Emergency concorrente con timeout" }),
    ]);
    assert.equal(typeof emergencySweep, "boolean");
    assert.deepEqual((await pool.query<{ state: string; termination: string; ended_by: string }>(
      "SELECT state,termination,ended_by FROM live_sessions WHERE id = $1", [emergencySession.sessionId],
    )).rows[0], { state: "terminated", termination: "timeout", ended_by: "system:live-timeout" });
    assert.deepEqual((await pool.query<{ status: string; cancelled_by: string }>(
      "SELECT status,cancelled_by FROM live_session_transfers WHERE id = $1", [emergencyTransfer.transferId],
    )).rows[0], { status: "cancelled", cancelled_by: "system:live-timeout" });
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated'", [emergencySession.sessionId],
    )).rowCount, 1, "timeout and emergency must persist one terminal transition and audit");
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='live_transfer_cancelled'", [emergencyTransfer.transferId],
    )).rowCount, 1, "timeout must close and audit the pending transfer once");

    const acceptSessionResponse = await post("/api/v1/admin/live/acquire", {
      matchId: match.id, clientId: "timeout-accept-ios",
    });
    assert.equal(acceptSessionResponse.statusCode, 201, acceptSessionResponse.body);
    const acceptSession = acceptSessionResponse.json<{ sessionId: string; clientId: string; possessionProof: string }>();
    const acceptTransferResponse = await post("/api/v1/admin/live/transfer/request", {
      matchId: match.id, sessionId: acceptSession.sessionId, clientId: acceptSession.clientId,
      possessionProof: acceptSession.possessionProof, targetClientId: "timeout-accept-web",
      expectedQueueHighWatermark: 0, attestedPendingCount: 0, attestedInFlightCount: 0,
    });
    assert.equal(acceptTransferResponse.statusCode, 201, acceptTransferResponse.body);
    const transferToAccept = acceptTransferResponse.json<{ transferId: string }>();
    await pool.query("UPDATE live_sessions SET auto_close_at = clock_timestamp() - interval '1 second' WHERE id = $1", [acceptSession.sessionId]);
    const [acceptSweep, lateAccept] = await Promise.all([
      expireDueLiveSessions(secondPool!),
      post("/api/v1/admin/live/transfer/accept", {
        transferId: transferToAccept.transferId, matchId: match.id,
        sessionId: acceptSession.sessionId, targetClientId: "timeout-accept-web",
      }),
    ]);
    assert.equal(typeof acceptSweep, "boolean");
    assert.equal(lateAccept.statusCode, 409, lateAccept.body);
    assert.deepEqual((await pool.query<{ state: string; termination: string; ended_by: string; client_id: string }>(
      "SELECT state,termination,ended_by,client_id FROM live_sessions WHERE id = $1", [acceptSession.sessionId],
    )).rows[0], {
      state: "terminated", termination: "timeout", ended_by: "system:live-timeout", client_id: "timeout-accept-ios",
    });
    assert.deepEqual((await pool.query<{ status: string; cancelled_by: string }>(
      "SELECT status,cancelled_by FROM live_session_transfers WHERE id = $1", [transferToAccept.transferId],
    )).rows[0], { status: "cancelled", cancelled_by: "system:live-timeout" });
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated'", [acceptSession.sessionId],
    )).rowCount, 1, "timeout and accept must persist one terminal transition and audit");
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='accept'", [transferToAccept.transferId],
    )).rowCount, 0, "a transfer cannot be accepted after its session deadline");

    // Exercise the startup sweep across actual API PIDs, not only Fastify
    // instances or direct dispatcher calls. Admin routes remain verified via
    // the injected test app because the child intentionally has no OIDC setup.
    const scopedUrl = new URL(url!);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    const firstPort = await reserveLoopbackPort();
    const firstProcess = await startApiProcess(scopedUrl.toString(), firstPort);
    childProcesses.push(firstProcess);

    const restartSessionResponse = await post("/api/v1/admin/live/new-session", {
      matchId: match.id, clientId: "timeout-restart-ios", expectedEndedSessionId: next.sessionId,
      requestId: randomUUID(), reason: "Prova restart API auto-close",
    });
    assert.equal(restartSessionResponse.statusCode, 201, restartSessionResponse.body);
    const restartSession = restartSessionResponse.json<{
      sessionId: string; clientId: string; startedAt: string; possessionProof: string;
    }>();
    await pool.query(
      `INSERT INTO match_results (match_id, team_score, opponent_score, source_kind, recorded_by)
       VALUES ($1, 2, 1, 'admin_entry', 'timeout-admin')
       ON CONFLICT (match_id) DO UPDATE SET team_score=2, opponent_score=1,
         source_kind='admin_entry', recorded_by='timeout-admin', updated_at=clock_timestamp()`,
      [match.id],
    );
    await stopApiProcess(firstProcess);

    const expiredDeadline = (await pool.query<{ auto_close_at: Date }>(
      "UPDATE live_sessions SET auto_close_at = clock_timestamp() - interval '1 second' WHERE id = $1 RETURNING auto_close_at",
      [restartSession.sessionId],
    )).rows[0]!.auto_close_at;
    const restartClockCommandId = randomUUID();
    const runningSince = new Date(expiredDeadline.getTime() - 10_000);
    await pool.query(
      `INSERT INTO live_match_sport_clock_commands
         (command_id, receipt_id, match_id, session_id, client_id, owner_subject, expected_revision,
          kind, period_index, elapsed_period_ms, elapsed_total_ms, running, running_since_utc)
       VALUES ($1,$2,$3,$4,$5,'timeout-admin',10,'start',1,1000,1000,true,$6)`,
      [restartClockCommandId, randomUUID(), match.id, restartSession.sessionId,
        restartSession.clientId, runningSince],
    );
    await pool.query(
      `INSERT INTO match_sport_clock
         (match_id, session_id, client_id, owner_subject, period_index, elapsed_period_ms, elapsed_total_ms,
          running_since_utc, running, revision, last_command_id, updated_at)
       VALUES ($1,$2,$3,'timeout-admin',1,1000,1000,$4,true,10,$5,$4)
       ON CONFLICT (match_id) DO UPDATE SET session_id=EXCLUDED.session_id,
         client_id=EXCLUDED.client_id, owner_subject=EXCLUDED.owner_subject,
         period_index=EXCLUDED.period_index, elapsed_period_ms=EXCLUDED.elapsed_period_ms,
         elapsed_total_ms=EXCLUDED.elapsed_total_ms, running_since_utc=EXCLUDED.running_since_utc,
         running=EXCLUDED.running, revision=EXCLUDED.revision,
         last_command_id=EXCLUDED.last_command_id, updated_at=EXCLUDED.updated_at`,
      [match.id, restartSession.sessionId, restartSession.clientId, runningSince, restartClockCommandId],
    );
    const pendingTransferId = randomUUID();
    await pool.query(
      `INSERT INTO live_session_transfers
         (id, session_id, match_id, from_client_id, target_client_id, expected_queue_high_watermark,
          attested_pending_count, attested_in_flight_count, status, requested_by)
       VALUES ($1,$2,$3,$4,'timeout-restart-web',0,0,0,'pending','timeout-admin')`,
      [pendingTransferId, restartSession.sessionId, match.id, restartSession.clientId],
    );

    const secondPort = await reserveLoopbackPort();
    const secondProcess = await startApiProcess(scopedUrl.toString(), secondPort);
    childProcesses.push(secondProcess);
    assert.notEqual(firstProcess.pid, secondProcess.pid, "the bootstrap recovery must run in a distinct API process");
    const afterBootstrap = await pool.query<{
      state: string; termination: string; ended_by: string; reason: string;
    }>("SELECT state, termination, ended_by, reason FROM live_sessions WHERE id = $1", [restartSession.sessionId]);
    assert.deepEqual(afterBootstrap.rows[0], {
      state: "terminated", termination: "timeout", ended_by: "system:live-timeout", reason: "configured_session_limit",
    }, "the second process bootstrap must durably expire the session before readiness");
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated'",
      [restartSession.sessionId],
    )).rowCount, 1);
    assert.deepEqual((await pool.query<{ status: string; cancelled_by: string }>(
      "SELECT status, cancelled_by FROM live_session_transfers WHERE id = $1", [pendingTransferId],
    )).rows[0], { status: "cancelled", cancelled_by: "system:live-timeout" });
    assert.deepEqual((await pool.query(
      "SELECT elapsed_period_ms, elapsed_total_ms, running, running_since_utc FROM match_sport_clock WHERE match_id=$1",
      [match.id],
    )).rows[0], { elapsed_period_ms: "11000", elapsed_total_ms: "11000", running: false, running_since_utc: null });
    assert.deepEqual((await pool.query(
      "SELECT team_score, opponent_score FROM match_results WHERE match_id=$1", [match.id],
    )).rows[0], { team_score: 2, opponent_score: 1 });
    assert.equal((await pool.query("SELECT id FROM match_events WHERE match_id=$1", [match.id])).rowCount, 0);
    assert.equal((await pool.query("SELECT status FROM matches WHERE id=$1", [match.id])).rows[0]!.status, "scheduled");

    await stopApiProcess(secondProcess);
    const thirdPort = await reserveLoopbackPort();
    const thirdProcess = await startApiProcess(scopedUrl.toString(), thirdPort);
    childProcesses.push(thirdProcess);
    assert.notEqual(secondProcess.pid, thirdProcess.pid, "read-after-restart must use another API process");
    const restartedState = await get("/api/v1/admin/live/state");
    assert.equal(restartedState.statusCode, 200, restartedState.body);
    assert.equal(restartedState.json().session.state, "terminated");
    assert.equal(restartedState.json().session.sessionId, restartSession.sessionId);
    const staleRestartProof = await post("/api/v1/admin/live/resume", {
      matchId: match.id, sessionId: restartSession.sessionId, clientId: restartSession.clientId,
      possessionProof: restartSession.possessionProof,
    });
    assert.equal(staleRestartProof.statusCode, 409, staleRestartProof.body);
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated'",
      [restartSession.sessionId],
    )).rowCount, 1, "an additional API restart must not duplicate the timeout audit");
    await stopApiProcess(thirdProcess);
  } finally {
    await Promise.all(childProcesses.map(stopApiProcess));
    if (app) await app.close();
    if (secondPool) await secondPool.end();
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
