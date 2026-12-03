import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { prepareOfflineCommand } from "../../src/domain/offline-command.js";
import { PostgresOfflineCommandCustodyPort } from "../../src/persistence/offline-command-postgres.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const optedIn = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (optedIn) assertSafeIntegrationDatabaseUrl(testDatabaseUrl);

test("A2.5 same-match recovery, custody resolution and consented transfer preserve one authoritative LIVE", {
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
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "A2.5 integration requires PostgreSQL 16");
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    const playerId = randomUUID();
    const lineupId = randomUUID();
    const subjectId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [
      seasonId, `a25-${seasonId}`, "2026-07-01", "2027-06-30",
    ]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [opponentId, "A2.5 opponent"]);
    await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [playerId, "A2.5 Player"]);
    await pool.query(
      "INSERT INTO matches (id, season_id, opponent_id, is_official, scheduled_at, status) VALUES ($1, $2, $3, false, now(), 'scheduled')",
      [matchId, seasonId, opponentId],
    );
    await pool.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, 1, 'admin_entry', 'integration-test', 'A2.5 fixture')`,
      [lineupId, matchId],
    );
    await pool.query(
      "INSERT INTO match_lineup_subjects (id, match_id, player_id) VALUES ($1, $2, $3)",
      [subjectId, matchId, playerId],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries
         (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
       VALUES ($1, $2, $3, $4, 0, true, true)`,
      [lineupId, matchId, playerId, subjectId],
    );

    app = createApp({
      logger: false,
      pool,
      liveAcquireEnabled: true,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer a25-admin") return { subject: "a25-admin" };
        throw new Error("invalid A2.5 test credential");
      },
    });
    await app.ready();
    const headers = { authorization: "Bearer a25-admin" };
    const post = (url: string, payload: Record<string, unknown>) =>
      app!.inject({ method: "POST", url, headers, payload });

    const acquired = await post("/api/v1/admin/live/acquire", { matchId, clientId: "ios-a" });
    assert.equal(acquired.statusCode, 201, acquired.body);
    const sessionA = acquired.json<{ sessionId: string; matchId: string; clientId: string; possessionProof: string }>();
    assert.equal(sessionA.matchId, matchId);
    assert.equal(sessionA.clientId, "ios-a");

    const closedA = await post("/api/v1/admin/live/close", {
      matchId,
      sessionId: sessionA.sessionId,
      clientId: sessionA.clientId,
      possessionProof: sessionA.possessionProof,
    });
    assert.equal(closedA.statusCode, 200, closedA.body);

    const custody = new PostgresOfflineCommandCustodyPort(pool);
    const custodyFor = async (payload: Record<string, unknown>) => {
      const commandId = randomUUID();
      const prepared = prepareOfflineCommand({
        sessionId: sessionA.sessionId,
        matchId,
        clientId: sessionA.clientId,
        ownerSubject: "a25-admin",
        commandId,
        kind: "match.event",
        payload,
        enqueuedAt: "2026-11-20T10:00:00.000Z",
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) throw new Error("unreachable");
      const result = await custody.enqueue({
        ...prepared.command,
        possessionProofHash: createHash("sha256").update(sessionA.possessionProof, "utf8").digest("hex"),
      });
      assert.equal(result.accepted, true);
      if (!result.accepted) throw new Error("unreachable");
      return { receipt: result.receipt, commandId };
    };
    const archivedReceipt = await custodyFor({ kind: "yellow_card", creditedSide: "team", subjectId });
    const appliedReceipt = await custodyFor({
      kind: "goal",
      creditedSide: "team",
      periodIndex: 1,
      minute: 12,
      scorerSubjectId: subjectId,
    });

    const requestIdB = randomUUID();
    const newSession = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-b",
      expectedEndedSessionId: sessionA.sessionId,
      requestId: requestIdB,
      reason: "Ripresa dopo chiusura della prima sessione",
    });
    assert.equal(newSession.statusCode, 201, newSession.body);
    const sessionB = newSession.json<{ sessionId: string; matchId: string; clientId: string; possessionProof: string }>();
    assert.notEqual(sessionB.sessionId, sessionA.sessionId);
    assert.equal(sessionB.clientId, "ios-b");
    assert.equal((await pool.query("SELECT 1 FROM live_sessions WHERE state = 'active' AND id = $1", [sessionB.sessionId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM live_sessions WHERE id = $1 AND previous_session_id = $2", [sessionB.sessionId, sessionA.sessionId])).rowCount, 1);

    // A second active LIVE cannot be opened, and the previous proof cannot be
    // silently reused after the identity change.
    const activeConflict = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-c",
      expectedEndedSessionId: sessionA.sessionId,
      requestId: randomUUID(),
      reason: "Tentativo concorrente",
    });
    assert.equal(activeConflict.statusCode, 409, activeConflict.body);
    const oldProof = await post("/api/v1/admin/live/resume", {
      matchId,
      sessionId: sessionA.sessionId,
      clientId: sessionA.clientId,
      possessionProof: sessionA.possessionProof,
    });
    assert.equal(oldProof.statusCode, 403, oldProof.body);
    const oldProofCommand = await app!.inject({
      method: "POST",
      url: "/api/v1/admin/live/commands/match-events",
      headers: {
        authorization: "Bearer a25-admin",
        "x-live-session-id": sessionA.sessionId,
        "x-live-client-id": sessionA.clientId,
        "x-live-possession-proof": sessionA.possessionProof,
      },
      payload: {
        commandId: randomUUID(),
        matchId,
        kind: "match.event",
        payload: { kind: "goal", side: "team", period: 1, minute: 10, playerId },
      },
    });
    assert.equal(oldProofCommand.statusCode, 409, oldProofCommand.body);
    assert.deepEqual(oldProofCommand.json(), { error: "live_session_owner_required" });

    // A custody receipt on the active session blocks handoff until resolved.
    const pendingCustodyId = randomUUID();
    await pool.query(
      `INSERT INTO live_offline_commands
         (id, session_id, match_id, client_id, owner_subject, command_id, kind, content_hash, payload, enqueued_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'match.event', $7, '{}'::jsonb, now())`,
      [pendingCustodyId, sessionB.sessionId, matchId, sessionB.clientId, "a25-admin", randomUUID(), "e".repeat(64)],
    );
    const blockedTransfer = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
      targetClientId: "web-b",
      expectedQueueHighWatermark: 4,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(blockedTransfer.statusCode, 409, blockedTransfer.body);
    assert.deepEqual(blockedTransfer.json(), { error: "custody_pending" });
    await pool.query("DELETE FROM live_offline_commands WHERE id = $1", [pendingCustodyId]);

    const transferRequest = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
      targetClientId: "web-b",
      expectedQueueHighWatermark: 4,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(transferRequest.statusCode, 201, transferRequest.body);
    const transfer = transferRequest.json<{ transferId: string; status: string; fromClientId: string; targetClientId: string }>();
    assert.equal(transfer.status, "pending");
    assert.equal(transfer.fromClientId, "ios-b");
    assert.equal(transfer.targetClientId, "web-b");

    const cancelBody = {
      transferId: transfer.transferId,
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
      reason: "  Destinatario scelto per errore  ",
    };
    const cancelledTransfer = await post("/api/v1/admin/live/transfer/cancel", cancelBody);
    assert.equal(cancelledTransfer.statusCode, 200, cancelledTransfer.body);
    assert.deepEqual(cancelledTransfer.json(), {
      transferId: transfer.transferId,
      status: "cancelled",
      cancelledAt: cancelledTransfer.json<{ cancelledAt: string }>().cancelledAt,
    });
    assert.ok(Number.isFinite(Date.parse(cancelledTransfer.json<{ cancelledAt: string }>().cancelledAt)));
    const cancelRetry = await post("/api/v1/admin/live/transfer/cancel", cancelBody);
    assert.equal(cancelRetry.statusCode, 200, cancelRetry.body);
    assert.equal(cancelRetry.json<{ cancelledAt: string }>().cancelledAt, cancelledTransfer.json<{ cancelledAt: string }>().cancelledAt);
    assert.equal((await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM audit_events WHERE entity_id = $1 AND operation = 'cancel'",
      [transfer.transferId],
    )).rows[0]?.count, "1");
    const ownerAfterCancel = await post("/api/v1/admin/live/resume", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
    });
    assert.equal(ownerAfterCancel.statusCode, 200, ownerAfterCancel.body);

    const secondTransferRequest = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
      targetClientId: "web-b",
      expectedQueueHighWatermark: 4,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(secondTransferRequest.statusCode, 201, secondTransferRequest.body);
    const activeTransfer = secondTransferRequest.json<{ transferId: string; status: string; fromClientId: string; targetClientId: string }>();
    assert.notEqual(activeTransfer.transferId, transfer.transferId);
    const duplicateTransfer = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
      targetClientId: "web-c",
      expectedQueueHighWatermark: 4,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(duplicateTransfer.statusCode, 409, duplicateTransfer.body);

    const acceptedTransfer = await post("/api/v1/admin/live/transfer/accept", {
      transferId: activeTransfer.transferId,
      matchId,
      sessionId: sessionB.sessionId,
      targetClientId: "web-b",
    });
    assert.equal(acceptedTransfer.statusCode, 200, acceptedTransfer.body);
    const sessionC = acceptedTransfer.json<{ sessionId: string; clientId: string; possessionProof: string }>();
    assert.equal(sessionC.sessionId, sessionB.sessionId);
    assert.equal(sessionC.clientId, "web-b");
    assert.notEqual(sessionC.possessionProof, sessionB.possessionProof);

    const staleTransferProof = await post("/api/v1/admin/live/resume", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionB.clientId,
      possessionProof: sessionB.possessionProof,
    });
    assert.equal(staleTransferProof.statusCode, 403, staleTransferProof.body);
    const acceptedProof = await post("/api/v1/admin/live/resume", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionC.clientId,
      possessionProof: sessionC.possessionProof,
    });
    assert.equal(acceptedProof.statusCode, 200, acceptedProof.body);

    const archived = await post(`/api/v1/admin/live/offline-commands/${archivedReceipt.receipt.receiptId}/resolution`, {
      resolution: "archived",
      reason: "Evento non presente nel referto",
    });
    assert.equal(archived.statusCode, 200, archived.body);
    assert.deepEqual(archived.json(), {
      receiptId: archivedReceipt.receipt.receiptId,
      resolution: "archived",
      resolvedAt: archived.json<{ resolvedAt: string }>().resolvedAt,
      appliedEventId: null,
    });
    const archivedAgain = await post(`/api/v1/admin/live/offline-commands/${archivedReceipt.receipt.receiptId}/resolution`, {
      resolution: "archived",
      reason: "Ripetizione",
    });
    assert.equal(archivedAgain.statusCode, 409, archivedAgain.body);

    // While the new LIVE is active, reconciliation must not bypass the owner
    // fence. Closing it makes the same receipt applicable exactly once.
    const blockedApply = await post(`/api/v1/admin/live/offline-commands/${appliedReceipt.receipt.receiptId}/resolution`, {
      resolution: "applied",
      reason: "Applica dopo verifica",
    });
    assert.equal(blockedApply.statusCode, 409, blockedApply.body);
    assert.deepEqual(blockedApply.json(), { error: "live_session_owner_required" });

    const closedB = await post("/api/v1/admin/live/close", {
      matchId,
      sessionId: sessionB.sessionId,
      clientId: sessionC.clientId,
      possessionProof: sessionC.possessionProof,
    });
    assert.equal(closedB.statusCode, 200, closedB.body);

    const applied = await post(`/api/v1/admin/live/offline-commands/${appliedReceipt.receipt.receiptId}/resolution`, {
      resolution: "applied",
      reason: "Applica dopo verifica",
    });
    assert.equal(applied.statusCode, 200, applied.body);
    const appliedBody = applied.json<{ appliedEventId: string; resolution: string }>();
    assert.equal(appliedBody.resolution, "applied");
    assert.ok(appliedBody.appliedEventId);
    assert.equal((await pool.query(
      "SELECT 1 FROM match_events WHERE id = $1 AND match_id = $2 AND client_event_id = $3 AND source_kind = 'admin_entry'",
      [appliedBody.appliedEventId, matchId, appliedReceipt.commandId],
    )).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM match_events WHERE client_event_id = $1", [appliedReceipt.commandId])).rowCount, 1);
    const appliedAgain = await post(`/api/v1/admin/live/offline-commands/${appliedReceipt.receipt.receiptId}/resolution`, {
      resolution: "applied",
      reason: "Ripetizione",
    });
    assert.equal(appliedAgain.statusCode, 409, appliedAgain.body);
    assert.equal((await pool.query("SELECT 1 FROM match_events WHERE client_event_id = $1", [appliedReceipt.commandId])).rowCount, 1);

    const raceSessionResponse = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-race",
      expectedEndedSessionId: sessionB.sessionId,
      requestId: randomUUID(),
      reason: "Sessione sintetica per race accept/cancel",
    });
    assert.equal(raceSessionResponse.statusCode, 201, raceSessionResponse.body);
    const raceSession = raceSessionResponse.json<{ sessionId: string; matchId: string; clientId: string; possessionProof: string }>();
    const raceTransferResponse = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: raceSession.sessionId,
      clientId: raceSession.clientId,
      possessionProof: raceSession.possessionProof,
      targetClientId: "web-race",
      expectedQueueHighWatermark: 0,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(raceTransferResponse.statusCode, 201, raceTransferResponse.body);
    const raceTransfer = raceTransferResponse.json<{ transferId: string }>();
    const [raceCancel, raceAccept] = await Promise.all([
      post("/api/v1/admin/live/transfer/cancel", {
        transferId: raceTransfer.transferId,
        matchId,
        sessionId: raceSession.sessionId,
        clientId: raceSession.clientId,
        possessionProof: raceSession.possessionProof,
        reason: "Cancel concorrente sintetico",
      }),
      post("/api/v1/admin/live/transfer/accept", {
        transferId: raceTransfer.transferId,
        matchId,
        sessionId: raceSession.sessionId,
        targetClientId: "web-race",
      }),
    ]);
    const raceCancelled = raceCancel.statusCode === 200;
    const raceAccepted = raceAccept.statusCode === 200;
    assert.notEqual(raceCancelled, raceAccepted, "exactly one of cancel/accept must commit");
    assert.equal(raceCancel.statusCode, raceCancelled ? 200 : 409, raceCancel.body);
    assert.equal(raceAccept.statusCode, raceAccepted ? 200 : 409, raceAccept.body);
    let finalClientId = raceSession.clientId;
    let finalProof = raceSession.possessionProof;
    if (raceAccepted) {
      const accepted = raceAccept.json<{ clientId: string; possessionProof: string }>();
      finalClientId = accepted.clientId;
      finalProof = accepted.possessionProof;
      assert.equal(finalClientId, "web-race");
    }
    const finalOwner = await post("/api/v1/admin/live/resume", {
      matchId,
      sessionId: raceSession.sessionId,
      clientId: finalClientId,
      possessionProof: finalProof,
    });
    assert.equal(finalOwner.statusCode, 200, finalOwner.body);
    assert.equal((await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM audit_events WHERE entity_id = $1 AND operation IN ('accept', 'cancel')",
      [raceTransfer.transferId],
    )).rows[0]?.count, "1");
    const closedRace = await post("/api/v1/admin/live/close", {
      matchId,
      sessionId: raceSession.sessionId,
      clientId: finalClientId,
      possessionProof: finalProof,
    });
    assert.equal(closedRace.statusCode, 200, closedRace.body);

    const emergencySessionResponse = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-emergency",
      expectedEndedSessionId: raceSession.sessionId,
      requestId: randomUUID(),
      reason: "Sessione per verifica emergency con transfer pendente",
    });
    assert.equal(emergencySessionResponse.statusCode, 201, emergencySessionResponse.body);
    const emergencySession = emergencySessionResponse.json<{
      sessionId: string; matchId: string; clientId: string; possessionProof: string;
    }>();
    const emergencyTransferResponse = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: emergencySession.sessionId,
      clientId: emergencySession.clientId,
      possessionProof: emergencySession.possessionProof,
      targetClientId: "web-emergency",
      expectedQueueHighWatermark: 0,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(emergencyTransferResponse.statusCode, 201, emergencyTransferResponse.body);
    const emergencyTransfer = emergencyTransferResponse.json<{ transferId: string }>();
    const emergencyReason = "Sorgente non più disponibile";
    const [emergency, emergencyAccept] = await Promise.all([
      post("/api/v1/admin/live/emergency-terminate", { reason: emergencyReason }),
      post("/api/v1/admin/live/transfer/accept", {
        transferId: emergencyTransfer.transferId,
        matchId,
        sessionId: emergencySession.sessionId,
        targetClientId: "web-emergency",
      }),
    ]);
    assert.ok([200, 409].includes(emergency.statusCode), emergency.body);
    assert.ok([200, 409].includes(emergencyAccept.statusCode), emergencyAccept.body);
    const transferAfterEmergencyRace = (await pool.query<{ status: string; cancelled_by: string | null }>(
      "SELECT status, cancelled_by FROM live_session_transfers WHERE id = $1", [emergencyTransfer.transferId],
    )).rows[0];
    assert.ok(transferAfterEmergencyRace);
    if (emergencyAccept.statusCode === 409) {
      assert.equal(emergency.statusCode, 200, emergency.body);
      assert.deepEqual(transferAfterEmergencyRace, { status: "cancelled", cancelled_by: "a25-admin" });
      assert.deepEqual((await pool.query<{ operation: string; source_kind: string; actor_subject: string; reason: string }>(
        `SELECT operation, source_kind, actor_subject, reason FROM audit_events
          WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='live_transfer_cancelled'`,
        [emergencyTransfer.transferId],
      )).rows[0], {
        operation: "live_transfer_cancelled",
        source_kind: "admin_correction",
        actor_subject: "a25-admin",
        reason: emergencyReason,
      });
      assert.equal((await pool.query(
        "SELECT id FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='live_transfer_cancelled'",
        [emergencyTransfer.transferId],
      )).rowCount, 1);
    } else {
      assert.equal(emergencyAccept.statusCode, 200);
      assert.equal(transferAfterEmergencyRace.status, "accepted");
      assert.equal(transferAfterEmergencyRace.cancelled_by, null);
      assert.equal((await pool.query(
        "SELECT id FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='live_transfer_cancelled'",
        [emergencyTransfer.transferId],
      )).rowCount, 0);
      const sessionAfterRace = (await pool.query<{ state: string; client_id: string }>(
        "SELECT state, client_id FROM live_sessions WHERE id=$1", [emergencySession.sessionId],
      )).rows[0];
      if (emergency.statusCode === 200) {
        assert.deepEqual(sessionAfterRace, { state: "terminated", client_id: "web-emergency" });
      } else {
        assert.equal(emergency.statusCode, 409, emergency.body);
        assert.deepEqual(sessionAfterRace, { state: "active", client_id: "web-emergency" });
        const acceptedEmergency = emergencyAccept.json<{ possessionProof: string; clientId: string }>();
        const closeAfterRace = await post("/api/v1/admin/live/close", {
          matchId,
          sessionId: emergencySession.sessionId,
          clientId: acceptedEmergency.clientId,
          possessionProof: acceptedEmergency.possessionProof,
        });
        assert.equal(closeAfterRace.statusCode, 200, closeAfterRace.body);
      }
    }
    assert.equal((await pool.query(
      "SELECT id FROM audit_events WHERE entity_type='live_session' AND entity_id=$1 AND operation='live_session_terminated' AND reason=$2",
      [emergencySession.sessionId, emergencyReason],
    )).rowCount, emergency.statusCode === 200 ? 1 : 0);

    const emergencyCleanupSessionResponse = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-emergency-cleanup",
      expectedEndedSessionId: emergencySession.sessionId,
      requestId: randomUUID(),
      reason: "Sessione per verifica cleanup emergency deterministica",
    });
    assert.equal(emergencyCleanupSessionResponse.statusCode, 201, emergencyCleanupSessionResponse.body);
    const emergencyCleanupSession = emergencyCleanupSessionResponse.json<{
      sessionId: string; matchId: string; clientId: string; possessionProof: string;
    }>();
    const emergencyCleanupTransferResponse = await post("/api/v1/admin/live/transfer/request", {
      matchId,
      sessionId: emergencyCleanupSession.sessionId,
      clientId: emergencyCleanupSession.clientId,
      possessionProof: emergencyCleanupSession.possessionProof,
      targetClientId: "web-emergency-cleanup",
      expectedQueueHighWatermark: 0,
      attestedPendingCount: 0,
      attestedInFlightCount: 0,
    });
    assert.equal(emergencyCleanupTransferResponse.statusCode, 201, emergencyCleanupTransferResponse.body);
    const emergencyCleanupTransfer = emergencyCleanupTransferResponse.json<{ transferId: string }>();
    const cleanupReason = "Chiusura emergency con transfer pendente";
    const emergencyCleanup = await post("/api/v1/admin/live/emergency-terminate", { reason: cleanupReason });
    assert.equal(emergencyCleanup.statusCode, 200, emergencyCleanup.body);
    assert.deepEqual((await pool.query<{ status: string; cancelled_by: string }>(
      "SELECT status, cancelled_by FROM live_session_transfers WHERE id = $1", [emergencyCleanupTransfer.transferId],
    )).rows[0], { status: "cancelled", cancelled_by: "a25-admin" });
    assert.equal((await pool.query(
      `SELECT id FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1
        AND operation='live_transfer_cancelled' AND source_kind='admin_correction'
        AND actor_subject='a25-admin' AND reason=$2`,
      [emergencyCleanupTransfer.transferId, cleanupReason],
    )).rowCount, 1);

    const repeatedRequest = await post("/api/v1/admin/live/new-session", {
      matchId,
      clientId: "ios-d",
      expectedEndedSessionId: sessionA.sessionId,
      requestId: requestIdB,
      reason: "Ripetizione della stessa richiesta",
    });
    assert.equal(repeatedRequest.statusCode, 409, repeatedRequest.body);
    assert.deepEqual(repeatedRequest.json(), { error: "request_already_completed" });
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
