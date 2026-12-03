import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  deriveLiveTransferInvitationCode,
  digestLiveTransferInvitationCode,
  liveTransferInvitationDigestMatches,
  normalizeLiveTransferInvitationCode,
} from "../platform/live-transfer-invitation-code.js";
import { DomainError } from "../platform/errors.js";
import { takeGlobalLiveLock } from "./live-session-lock.js";

const INVITATION_LIFETIME_SECONDS = 5 * 60;
const INSERT_ATTEMPTS = 8;

interface InvitationRow {
  id: string;
  target_client_id: string;
  recipient_subject: string;
  recipient_device_proof_hash: string;
  code_digest: string;
  created_at: Date | string;
  expires_at: Date | string;
  used_at: Date | string | null;
  revoked_at: Date | string | null;
  bound_transfer_id: string | null;
  create_request_id: string;
  code_nonce: number;
  not_expired?: boolean;
}

export interface InvitationCreateInput {
  recipientSubject: string;
  targetClientId: string;
  deviceProof: string;
  requestId: string;
}

export interface InvitationCreateResult {
  invitationId: string;
  displayCode: string;
  expiresAt: string;
}

export interface InvitationRevokeResult {
  invitationId: string;
  status: "revoked";
  revokedAt: string;
}

export interface InvitationResolveInput {
  actorSubject: string;
  displayCode: string;
  matchId: string;
  sessionId: string;
  clientId: string;
  possessionProofHash: string;
}

export interface InvitationResolveResult {
  invitationId: string;
  targetClientId: string;
}

export interface TransferInboxInput {
  recipientSubject: string;
  targetClientId: string;
  deviceProof: string;
}

export interface ScopedTransferStatusInput {
  sourceSubject: string;
  sessionId: string;
  matchId: string;
  clientId: string;
  requestId: string;
  possessionProof: string;
}

export interface ScopedTransferStatus {
  transferId: string;
  sessionId: string;
  matchId: string;
  status: "pending" | "accepted" | "cancelled";
}

export class PostgresLiveTransferInvitationStore {
  constructor(private readonly pool: Pool, private readonly hmacKey: string) {}

  async create(input: InvitationCreateInput): Promise<InvitationCreateResult> {
    const client = await this.pool.connect();
    const proofHash = hashDeviceProof(input.deviceProof);
    try {
      await client.query("BEGIN");
      await lockInstallation(client, input.targetClientId);
      const prior = await client.query<InvitationRow>(
        `SELECT id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,
                created_at,expires_at,used_at,revoked_at,bound_transfer_id,create_request_id,code_nonce,
                expires_at > clock_timestamp() AS not_expired
           FROM live_transfer_invitations
          WHERE recipient_subject=$1 AND target_client_id=$2 AND create_request_id=$3
          FOR UPDATE`,
        [input.recipientSubject, input.targetClientId, input.requestId],
      );
      if (prior.rows[0]) {
        const row = prior.rows[0];
        if (!sameHash(row.recipient_device_proof_hash, proofHash)) throw new DomainError(404, "invitation_unavailable");
        const code = deriveLiveTransferInvitationCode(row.id, row.code_nonce, this.hmacKey);
        const derivedDigest = code ? digestLiveTransferInvitationCode(code, this.hmacKey) : undefined;
        if (row.used_at || row.revoked_at || row.not_expired !== true ||
            !derivedDigest || !liveTransferInvitationDigestMatches(row.code_digest, derivedDigest)) {
          throw new DomainError(409, "invitation_unavailable");
        }
        await client.query("COMMIT");
        return { invitationId: row.id, displayCode: code!, expiresAt: new Date(row.expires_at).toISOString() };
      }

      const current = await client.query<InvitationRow>(
        `SELECT id FROM live_transfer_invitations
          WHERE target_client_id=$1 AND used_at IS NULL AND revoked_at IS NULL
          FOR UPDATE`,
        [input.targetClientId],
      );
      if (current.rows[0]) throw new DomainError(409, "invitation_unavailable");

      const invitationId = randomUUID();
      for (let nonce = 0; nonce < INSERT_ATTEMPTS; nonce += 1) {
        const code = deriveLiveTransferInvitationCode(invitationId, nonce, this.hmacKey);
        const digest = code ? digestLiveTransferInvitationCode(code, this.hmacKey) : undefined;
        if (!code || !digest) throw new Error("Unable to derive LIVE transfer invitation code");
        const collision = await client.query("SELECT 1 FROM live_transfer_invitations WHERE code_digest=$1", [digest]);
        if (collision.rows[0]) continue;
        await client.query("SAVEPOINT invitation_insert");
        try {
          const inserted = await client.query<{ expires_at: Date | string }>(
            `INSERT INTO live_transfer_invitations
               (id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,
                expires_at,created_by,create_request_id,code_nonce)
             VALUES ($1,$2,$3,$4,$5,clock_timestamp()+($6 * interval '1 second'),$3,$7,$8)
             RETURNING expires_at`,
            [invitationId,input.targetClientId,input.recipientSubject,proofHash,digest,
              INVITATION_LIFETIME_SECONDS,input.requestId,nonce],
          );
          await client.query(
            `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
             VALUES ($1,'live_transfer_invitation',$2,'created','admin_entry',$3,NULL,$4::jsonb)`,
            [randomUUID(),invitationId,input.recipientSubject,JSON.stringify({ targetClientId: input.targetClientId })],
          );
          await client.query("RELEASE SAVEPOINT invitation_insert");
          await client.query("COMMIT");
          return { invitationId, displayCode: code, expiresAt: new Date(inserted.rows[0]!.expires_at).toISOString() };
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT invitation_insert");
          await client.query("RELEASE SAVEPOINT invitation_insert");
          if (postgresConstraint(error) !== "live_transfer_invitations_code_digest_key") throw error;
        }
      }
      throw new DomainError(503, "invitation_code_unavailable");
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async resolve(input: InvitationResolveInput): Promise<InvitationResolveResult> {
    const precheck = await this.pool.connect();
    try {
      await precheck.query("BEGIN");
      await takeGlobalLiveLock(precheck);
      const owner = await precheck.query<{ id: string }>(
        `SELECT id FROM live_sessions
          WHERE id=$1 AND match_id=$2 AND client_id=$3 AND owner_subject=$4
            AND possession_proof_hash=$5 AND state='active'
          FOR UPDATE`,
        [input.sessionId,input.matchId,input.clientId,input.actorSubject,input.possessionProofHash],
      );
      await precheck.query("COMMIT");
      if (!owner.rows[0]) throw new DomainError(403, "live_session_owner_required");
    } catch (error) {
      await rollbackQuietly(precheck);
      throw error;
    } finally {
      precheck.release();
    }

    const rateClient = await this.pool.connect();
    let limited = false;
    try {
      await rateClient.query("BEGIN");
      await rateClient.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["myteam-platform:live-transfer-invitation:resolve-rate-limit"]);
      const window = (await rateClient.query<{ window_started_at: Date }>(
        "SELECT to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 300) * 300) AS window_started_at",
      )).rows[0]!.window_started_at;
      const scopes = [
        { kind: "actor", key: input.actorSubject, limit: 5 },
        { kind: "source_session", key: input.sessionId, limit: 10 },
        { kind: "global", key: "all", limit: 60 },
      ] as const;
      for (const scope of scopes) {
        const count = await rateClient.query<{ attempt_count: number }>(
          `INSERT INTO live_transfer_invite_resolve_counters (scope_kind,scope_key,window_started_at,attempt_count)
           VALUES ($1,$2,$3,1)
           ON CONFLICT (scope_kind,scope_key,window_started_at)
           DO UPDATE SET attempt_count=live_transfer_invite_resolve_counters.attempt_count+1,
                         updated_at=clock_timestamp()
           RETURNING attempt_count`, [scope.kind,scope.key,window],
        );
        if (count.rows[0]!.attempt_count > scope.limit) limited = true;
      }
      await rateClient.query(
        `WITH expired AS (
           SELECT scope_kind,scope_key,window_started_at
             FROM live_transfer_invite_resolve_counters
            WHERE window_started_at < clock_timestamp()-interval '24 hours'
            ORDER BY window_started_at LIMIT 500
         )
         DELETE FROM live_transfer_invite_resolve_counters c
          USING expired e
          WHERE c.scope_kind=e.scope_kind AND c.scope_key=e.scope_key AND c.window_started_at=e.window_started_at`,
      );
      await rateClient.query("COMMIT");
    } catch (error) {
      await rollbackQuietly(rateClient);
      throw error;
    } finally {
      rateClient.release();
    }
    if (limited) throw new DomainError(429, "invitation_rate_limited");

    const normalized = normalizeLiveTransferInvitationCode(input.displayCode);
    const digest = normalized ? digestLiveTransferInvitationCode(normalized, this.hmacKey) : undefined;
    if (!digest) throw new DomainError(409, "invalid_or_expired_code");

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await takeGlobalLiveLock(client);
      const current = await client.query<{ id: string }>(
        `SELECT id FROM live_sessions
          WHERE id=$1 AND match_id=$2 AND client_id=$3 AND owner_subject=$4
            AND possession_proof_hash=$5 AND state='active'
          FOR UPDATE`,
        [input.sessionId,input.matchId,input.clientId,input.actorSubject,input.possessionProofHash],
      );
      if (!current.rows[0]) throw new DomainError(403, "live_session_owner_required");
      const found = await client.query<{
        id: string; target_client_id: string; recipient_subject: string; expires_at: Date | string;
        used_at: Date | string | null; revoked_at: Date | string | null; bound_transfer_id: string | null;
      }>(
        `SELECT id,target_client_id,recipient_subject,expires_at,used_at,revoked_at,bound_transfer_id,
                expires_at > clock_timestamp() AS not_expired
           FROM live_transfer_invitations WHERE code_digest=$1 FOR UPDATE`, [digest],
      );
      const invitation = found.rows[0] as (typeof found.rows[number] & { not_expired: boolean }) | undefined;
      if (!invitation || !invitation.not_expired || invitation.used_at || invitation.revoked_at || invitation.bound_transfer_id ||
          invitation.target_client_id === input.clientId) {
        throw new DomainError(409, "invalid_or_expired_code");
      }
      await client.query("COMMIT");
      return { invitationId: invitation.id, targetClientId: invitation.target_client_id };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async inbox(input: TransferInboxInput): Promise<{ transfer: ScopedTransferStatus | null }> {
    const result = await this.pool.query<ScopedTransferStatus>(
      `SELECT t.id AS "transferId", t.session_id AS "sessionId", t.match_id AS "matchId", t.status
         FROM live_transfer_invitations i
         JOIN live_session_transfers t ON t.id=i.bound_transfer_id
        WHERE i.recipient_subject=$1 AND i.target_client_id=$2
          AND i.recipient_device_proof_hash=$3
        ORDER BY t.requested_at DESC, t.id LIMIT 1`,
      [input.recipientSubject, input.targetClientId, hashDeviceProof(input.deviceProof)],
    );
    return { transfer: result.rows[0] ?? null };
  }

  async sourceStatus(input: ScopedTransferStatusInput): Promise<ScopedTransferStatus> {
    const result = await this.pool.query<ScopedTransferStatus>(
      `SELECT id AS "transferId",session_id AS "sessionId",match_id AS "matchId",status
         FROM live_session_transfers
        WHERE session_id=$1 AND match_id=$2 AND from_client_id=$3
          AND requested_by=$4 AND source_request_id=$5 AND source_possession_proof_hash=$6`,
      [input.sessionId,input.matchId,input.clientId,input.sourceSubject,input.requestId,hashDeviceProof(input.possessionProof)],
    );
    if (!result.rows[0]) throw new DomainError(404, "transfer_unavailable");
    return result.rows[0];
  }

  async revoke(input: InvitationCreateInput): Promise<InvitationRevokeResult> {
    const client = await this.pool.connect();
    const proofHash = hashDeviceProof(input.deviceProof);
    try {
      await client.query("BEGIN");
      await lockInstallation(client, input.targetClientId);
      const selected = await client.query<InvitationRow>(
        `SELECT id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,
                created_at,expires_at,used_at,revoked_at,bound_transfer_id,create_request_id,code_nonce
           FROM live_transfer_invitations
          WHERE recipient_subject=$1 AND target_client_id=$2 AND create_request_id=$3
          FOR UPDATE`,
        [input.recipientSubject,input.targetClientId,input.requestId],
      );
      const row = selected.rows[0];
      if (!row || !sameHash(row.recipient_device_proof_hash, proofHash)) throw new DomainError(404, "invitation_unavailable");
      if (row.used_at || row.bound_transfer_id) throw new DomainError(409, "invitation_unavailable");
      if (row.revoked_at) {
        await client.query("COMMIT");
        return { invitationId: row.id, status: "revoked", revokedAt: new Date(row.revoked_at).toISOString() };
      }
      const revoked = await client.query<{ revoked_at: Date | string }>(
        `UPDATE live_transfer_invitations SET revoked_at=clock_timestamp()
          WHERE id=$1 AND revoked_at IS NULL AND used_at IS NULL RETURNING revoked_at`, [row.id],
      );
      const revokedAt = revoked.rows[0]?.revoked_at;
      if (!revokedAt) throw new DomainError(409, "invitation_unavailable");
      await client.query(
        `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
         VALUES ($1,'live_transfer_invitation',$2,'revoked','admin_entry',$3,NULL,$4::jsonb)`,
        [randomUUID(),row.id,input.recipientSubject,JSON.stringify({ targetClientId: input.targetClientId })],
      );
      await client.query("COMMIT");
      return { invitationId: row.id, status: "revoked", revokedAt: new Date(revokedAt).toISOString() };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

export function hashDeviceProof(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function lockInstallation(client: PoolClient, targetClientId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`myteam-platform:live-transfer-invitation:${targetClientId}`]);
}

function sameHash(actual: string, expected: string): boolean {
  return /^[a-f0-9]{64}$/i.test(actual) && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function postgresConstraint(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "constraint" in error && typeof error.constraint === "string"
    ? error.constraint : undefined;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try { await client.query("ROLLBACK"); } catch { /* preserve the original error */ }
}
