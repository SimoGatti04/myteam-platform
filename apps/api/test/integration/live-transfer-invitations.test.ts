import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { digestLiveTransferInvitationCode } from "../../src/platform/live-transfer-invitation-code.js";
import { DomainError } from "../../src/platform/errors.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const databaseUrl = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(databaseUrl);
const key = "0123456789abcdef".repeat(4);

test("A3 invite creation and revocation are device-scoped, recoverable, audited and code-secret", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `live_invites_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let disabledApp: ReturnType<typeof createApp> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());
    app = createApp({
      logger: false,
      pool,
      liveTransferInvitesEnabled: true,
      liveTransferInviteHmacKey: key,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer recipient") return { subject: "recipient-subject" };
        if (authorization === "Bearer other") return { subject: "other-subject" };
        if (authorization === "Bearer source") return { subject: "source-subject" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();
    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    const sessionId = randomUUID();
    const clientId = "web-source-installation";
    const possessionProof = "source-possession-proof-" + "s".repeat(48);
    const possessionProofHash = createHash("sha256").update(possessionProof).digest("hex");
    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'A3 source season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents (id,name) VALUES ($1,'A3 source opponent')", [opponentId]);
    await pool.query("INSERT INTO matches (id,season_id,opponent_id,is_official,scheduled_at,status) VALUES ($1,$2,$3,false,now(),'scheduled')", [matchId,seasonId,opponentId]);
    await pool.query(
      `INSERT INTO live_sessions (id,match_id,owner_subject,client_id,possession_proof_hash,state)
       VALUES ($1,$2,'source-subject',$3,$4,'active')`, [sessionId,matchId,clientId,possessionProofHash],
    );
    const sourceHeaders = { authorization: "Bearer source" };
    const targetClientId = "ios-installation-7f32";
    const deviceProof = "device-proof-" + "x".repeat(48);
    const requestId = randomUUID();
    const headers = { authorization: "Bearer recipient" };
    const create = () => app!.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations", headers,
      payload: { targetClientId, deviceProof, requestId } });

    const first = await create();
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    const invitation = first.json<{ invitationId: string; displayCode: string; expiresAt: string }>();
    assert.match(invitation.displayCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
    assert.ok(Date.parse(invitation.expiresAt) > Date.now());
    const stored = (await pool.query<{
      recipient_device_proof_hash: string; code_digest: string; expires_at: Date; code_nonce: number;
    }>("SELECT recipient_device_proof_hash,code_digest,expires_at,code_nonce FROM live_transfer_invitations WHERE id=$1", [invitation.invitationId])).rows[0]!;
    assert.notEqual(stored.recipient_device_proof_hash, deviceProof);
    assert.notEqual(stored.code_digest, invitation.displayCode);
    assert.equal(stored.code_digest, digestLiveTransferInvitationCode(invitation.displayCode, key));
    assert.equal(stored.expires_at.toISOString(), invitation.expiresAt);

    const retry = await create();
    assert.equal(retry.statusCode, 201, retry.body);
    assert.deepEqual(retry.json(), invitation, "same request recovers the same code without restarting expiry");
    const wrongDevice = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations",
      headers: { authorization: "Bearer other" }, payload: { targetClientId, deviceProof, requestId } });
    assert.equal(wrongDevice.statusCode, 409, wrongDevice.body);
    assert.deepEqual(wrongDevice.json(), { error: "invitation_unavailable" });
    const resolveBody = { displayCode: invitation.displayCode, matchId, sessionId, clientId, possessionProof };
    const invalidOwner = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/resolve",
      headers: { authorization: "Bearer other" }, payload: resolveBody });
    assert.equal(invalidOwner.statusCode, 403, invalidOwner.body);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM live_transfer_invite_resolve_counters")).rows[0]?.count, 0,
      "unauthorized ownership checks must not consume the code-guessing budget");
    const resolved = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/resolve",
      headers: sourceHeaders, payload: resolveBody });
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(resolved.headers["cache-control"], "no-store");
    assert.deepEqual(resolved.json(), { invitationId: invitation.invitationId, targetClientId });
    assert.equal(JSON.stringify(resolved.json()).includes(possessionProof), false);

    const emptyInbox = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/inbox", headers,
      payload: { targetClientId, deviceProof } });
    assert.equal(emptyInbox.statusCode, 200, emptyInbox.body);
    assert.equal(emptyInbox.headers["cache-control"], "no-store");
    assert.deepEqual(emptyInbox.json(), { transfer: null });
    const otherDeviceInbox = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/inbox", headers,
      payload: { targetClientId, deviceProof: "other-device-proof-" + "z".repeat(40) } });
    assert.deepEqual(otherDeviceInbox.json(), { transfer: null });
    const unknownSourceStatus = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/status", headers: sourceHeaders,
      payload: { sessionId, matchId, clientId, requestId: randomUUID(), possessionProof } });
    assert.equal(unknownSourceStatus.statusCode, 404, unknownSourceStatus.body);
    assert.deepEqual(unknownSourceStatus.json(), { error: "transfer_unavailable" });
    assert.equal(unknownSourceStatus.headers["cache-control"], "no-store");

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const invalidCode: { statusCode: number; body: string; json<T = unknown>(): T } = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/resolve",
        headers: sourceHeaders, payload: { ...resolveBody, displayCode: "AAAAA-BBBBB" } });
      assert.equal(invalidCode.statusCode, 409, invalidCode.body);
      assert.deepEqual(invalidCode.json(), { error: "invalid_or_expired_code" });
    }
    const rateLimited = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/resolve",
      headers: sourceHeaders, payload: { ...resolveBody, displayCode: "CCCCC-DDDDD" } });
    assert.equal(rateLimited.statusCode, 429, rateLimited.body);
    assert.deepEqual(rateLimited.json(), { error: "invitation_rate_limited" });
    assert.equal((await pool.query<{ attempt_count: number }>(
      "SELECT attempt_count FROM live_transfer_invite_resolve_counters WHERE scope_kind='actor' AND scope_key='source-subject'",
    )).rows[0]?.attempt_count, 6, "limited attempts remain counted across calls");

    const secondActive = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations", headers,
      payload: { targetClientId, deviceProof, requestId: randomUUID() } });
    assert.equal(secondActive.statusCode, 409, secondActive.body);
    assert.deepEqual(secondActive.json(), { error: "invitation_unavailable" });

    const revokeBody = { targetClientId, deviceProof, requestId };
    const revoked = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/revoke", headers, payload: revokeBody });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal(revoked.headers["cache-control"], "no-store");
    const revokedResult = revoked.json<{ invitationId: string; status: string; revokedAt: string }>();
    assert.equal(revokedResult.invitationId, invitation.invitationId);
    assert.equal(revokedResult.status, "revoked");
    const revokeRetry = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/revoke", headers, payload: revokeBody });
    assert.equal(revokeRetry.statusCode, 200, revokeRetry.body);
    assert.deepEqual(revokeRetry.json(), revokedResult);

    const replacement = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations", headers,
      payload: { targetClientId, deviceProof, requestId: randomUUID() } });
    assert.equal(replacement.statusCode, 201, replacement.body);
    assert.notEqual(replacement.json<{ invitationId: string }>().invitationId, invitation.invitationId);
    const audits = await pool.query<{ operation: string }>(
      "SELECT operation FROM audit_events WHERE entity_type='live_transfer_invitation' ORDER BY operation",
    );
    assert.deepEqual(audits.rows.map(({ operation }) => operation), ["created", "created", "revoked"]);

    disabledApp = createApp({ logger: false, pool, verifyAdminToken: async () => ({ subject: "recipient-subject" }) });
    await disabledApp.ready();
    const disabled = await disabledApp.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations", headers,
      payload: { targetClientId: "other-installation", deviceProof, requestId: randomUUID() } });
    assert.equal(disabled.statusCode, 503, disabled.body);
    assert.deepEqual(disabled.json(), { error: "live_transfer_invitations_disabled" });
  } finally {
    if (disabledApp) await disabledApp.close();
    if (app) await app.close();
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test("A3 transfer request consumes its invitation atomically and is idempotent by request fingerprint", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `live_invite_request_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());
    app = createApp({ logger: false, pool, liveTransferInvitesEnabled: true, liveTransferInviteHmacKey: key,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer recipient") return { subject: "recipient-subject" };
        if (authorization === "Bearer source") return { subject: "source-subject" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();
    const seasonId = randomUUID(), opponentId = randomUUID(), matchId = randomUUID(), sessionId = randomUUID();
    const sourceClientId = "source-installation", targetClientId = "recipient-installation";
    const possessionProof = Buffer.alloc(32, 0x61).toString("base64url");
    const sourceProofHash = createHash("sha256").update(possessionProof).digest("hex");
    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'A3 request season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents (id,name) VALUES ($1,'A3 request opponent')", [opponentId]);
    await pool.query("INSERT INTO matches (id,season_id,opponent_id,is_official,scheduled_at,status) VALUES ($1,$2,$3,false,now(),'scheduled')", [matchId,seasonId,opponentId]);
    await pool.query(`INSERT INTO live_sessions (id,match_id,owner_subject,client_id,possession_proof_hash,state)
      VALUES ($1,$2,'source-subject',$3,$4,'active')`, [sessionId,matchId,sourceClientId,sourceProofHash]);

    const recipientHeaders = { authorization: "Bearer recipient" };
    const sourceHeaders = { authorization: "Bearer source" };
    const deviceProof = "recipient-device-proof-" + "b".repeat(48);
    const createRequestId = randomUUID();
    const created = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations", headers: recipientHeaders,
      payload: { targetClientId, deviceProof, requestId: createRequestId } });
    assert.equal(created.statusCode, 201, created.body);
    const invitation = created.json<{ invitationId: string; displayCode: string }>();
    const resolved = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/invitations/resolve", headers: sourceHeaders,
      payload: { displayCode: invitation.displayCode, matchId, sessionId, clientId: sourceClientId, possessionProof } });
    assert.equal(resolved.statusCode, 200, resolved.body);

    const requestId = randomUUID();
    const requestBody = { matchId, sessionId, clientId: sourceClientId, possessionProof, targetClientId,
      expectedQueueHighWatermark: 0, attestedPendingCount: 0, attestedInFlightCount: 0,
      invitationId: invitation.invitationId, requestId };
    const requested = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/request", headers: sourceHeaders, payload: requestBody });
    assert.equal(requested.statusCode, 201, requested.body);
    assert.equal(requested.headers["cache-control"], "no-store");
    const transfer = requested.json<{ transferId: string; status: string; targetClientId: string }>();
    assert.equal(transfer.status, "pending");
    assert.equal(transfer.targetClientId, targetClientId);
    const bound = (await pool.query<{ used_at: Date | null; bound_transfer_id: string | null }>(
      "SELECT used_at,bound_transfer_id FROM live_transfer_invitations WHERE id=$1", [invitation.invitationId])).rows[0]!;
    assert.ok(bound.used_at);
    assert.equal(bound.bound_transfer_id, transfer.transferId);

    const postTransferWrite = await app.inject({ method: "POST", url: "/api/v1/admin/live/commands/sport-clock", headers: {
      ...sourceHeaders, "x-live-session-id": sessionId, "x-live-client-id": sourceClientId, "x-live-possession-proof": possessionProof,
    }, payload: { commandId: randomUUID(), matchId, sessionId, clientId: sourceClientId,
      expectedClockRevision: 0, kind: "start", periodIndex: 1 } });
    assert.equal(postTransferWrite.statusCode, 409, postTransferWrite.body);
    assert.deepEqual(postTransferWrite.json(), { error: "live_transfer_pending" }, "pending transfer freezes every sport write behind the shared fence");

    const retry = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/request", headers: sourceHeaders, payload: requestBody });
    assert.equal(retry.statusCode, 201, retry.body);
    assert.deepEqual(retry.json(), transfer, "same request returns the durable original transfer");
    const mismatch = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/request", headers: sourceHeaders,
      payload: { ...requestBody, expectedQueueHighWatermark: 1 } });
    assert.equal(mismatch.statusCode, 409, mismatch.body);
    assert.deepEqual(mismatch.json(), { error: "request_payload_mismatch" });
    assert.equal((await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM live_session_transfers WHERE source_request_id=$1", [requestId])).rows[0]?.count, 1);

    const newPossessionProof = "recipient-owned-possession-proof-" + "c".repeat(48);
    const acceptBody = { transferId: transfer.transferId, matchId, sessionId, targetClientId,
      recipientDeviceProof: deviceProof, newPossessionProof };
    const postRequestScoreCommandId = randomUUID();
    await pool.query(`INSERT INTO live_match_score_commands
      (command_id,receipt_id,match_id,session_id,client_id,owner_subject,team_score,opponent_score,applied_at)
      VALUES ($1,$2,$3,$4,$5,'source-subject',1,0,clock_timestamp())`,
      [postRequestScoreCommandId, randomUUID(), matchId, sessionId, sourceClientId]);
    const blockedAccept = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/accept", headers: recipientHeaders, payload: acceptBody });
    assert.equal(blockedAccept.statusCode, 409, blockedAccept.body);
    assert.deepEqual(blockedAccept.json(), { error: "activity_since_request" }, "a score command after request must prevent ownership transfer");
    assert.equal((await pool.query<{ client_id: string }>("SELECT client_id FROM live_sessions WHERE id=$1", [sessionId])).rows[0]?.client_id, sourceClientId);
    await pool.query("DELETE FROM live_match_score_commands WHERE command_id=$1", [postRequestScoreCommandId]);
    const accepted = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/accept", headers: recipientHeaders, payload: acceptBody });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const acceptedResult = accepted.json<{ status: string; transferId: string; session: { clientId: string } }>();
    assert.deepEqual(acceptedResult, { status: "accepted", transferId: transfer.transferId,
      session: { sessionId, matchId, clientId: targetClientId,
        startedAt: (await pool.query<{ started_at: Date }>("SELECT started_at FROM live_sessions WHERE id=$1", [sessionId])).rows[0]!.started_at.toISOString(),
        autoCloseAt: null } });
    assert.equal(JSON.stringify(acceptedResult).includes(newPossessionProof), false, "accept never returns the possession proof");
    const persisted = await pool.query<{ owner_subject: string; client_id: string; possession_proof_hash: string; accepted_possession_proof_hash: string }>(
      `SELECT s.owner_subject,s.client_id,s.possession_proof_hash,t.accepted_possession_proof_hash
         FROM live_sessions s JOIN live_session_transfers t ON t.session_id=s.id WHERE t.id=$1`, [transfer.transferId]);
    assert.equal(persisted.rows[0]!.owner_subject, "recipient-subject");
    assert.equal(persisted.rows[0]!.client_id, targetClientId);
    assert.equal(persisted.rows[0]!.possession_proof_hash, createHash("sha256").update(newPossessionProof).digest("hex"));
    assert.equal(persisted.rows[0]!.accepted_possession_proof_hash, persisted.rows[0]!.possession_proof_hash);
    const acceptRetry = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/accept", headers: recipientHeaders, payload: acceptBody });
    assert.equal(acceptRetry.statusCode, 200, acceptRetry.body);
    assert.deepEqual(acceptRetry.json(), acceptedResult, "identical accept retry is idempotent after commit");
    const wrongDevice = await app.inject({ method: "POST", url: "/api/v1/admin/live/transfer/accept", headers: recipientHeaders,
      payload: { ...acceptBody, recipientDeviceProof: "wrong-device-proof-" + "d".repeat(48) } });
    assert.equal(wrongDevice.statusCode, 409, wrongDevice.body);
    assert.deepEqual(wrongDevice.json(), { error: "recipient_device_mismatch" });
    assert.equal((await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM audit_events WHERE entity_type='live_session_transfer' AND entity_id=$1 AND operation='accept'", [transfer.transferId])).rows[0]?.count, 1,
      "idempotent retries do not duplicate accept audit");
  } finally {
    if (app) await app.close();
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
