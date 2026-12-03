import type { PoolClient } from "pg";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import { DomainError } from "../platform/errors.js";
import { takeGlobalLiveLock } from "./live-session-lock.js";

export interface LockedActiveLiveSession {
  sessionId: string;
  matchId: string;
  ownerSubject: string;
  clientId: string;
  possessionProofHash: string;
}

/**
 * Takes the global LIVE advisory lock and reads the single active session.
 * Must be called inside the same transaction as the protected write.
 */
export async function readLockedActiveLive(client: PoolClient): Promise<LockedActiveLiveSession | null> {
  await takeGlobalLiveLock(client);
  const result = await client.query<{ id: string; match_id: string; owner_subject: string; client_id: string; possession_proof_hash: string }>(
    "SELECT id, match_id, owner_subject, client_id, possession_proof_hash FROM live_sessions WHERE state = 'active'",
  );
  if (result.rows.length > 1) {
    throw new Error("Multiple active LIVE sessions violate the global ownership invariant");
  }
  const row = result.rows[0];
  return row
    ? { sessionId: row.id, matchId: row.match_id, ownerSubject: row.owner_subject, clientId: row.client_id, possessionProofHash: row.possession_proof_hash.trim() }
    : null;
}

/**
 * Transactional fence for sport writes (match schedule, publication, result,
 * events, lineups, provider merges).
 *
 * D4: while one LIVE session is active, only that session may mutate its own
 * match. Legacy admin routes carry no possession proof, so they fail closed with
 * `409 live_session_owner_required` instead of writing; operations on other
 * matches stay allowed. Nothing is written when this throws and the caller's
 * transaction rolls back.
 */
export async function assertLiveSportWriteAllowed(
  client: PoolClient,
  matchId: string,
  proof: LiveSessionOwnership | null = null,
): Promise<void> {
  const active = await readLockedActiveLive(client);
  if (!proof) {
    if (!active || active.matchId !== matchId) return;
    throw new DomainError(409, "live_session_owner_required");
  }
  if (
    active && proof.sessionId === active.sessionId && proof.matchId === active.matchId &&
    proof.matchId === matchId && proof.ownerSubject === active.ownerSubject &&
    proof.clientId === active.clientId && proof.possessionProofHash === active.possessionProofHash
  ) {
    const pending = await client.query(
      "SELECT 1 FROM live_session_transfers WHERE session_id=$1 AND status='pending' LIMIT 1",
      [active.sessionId],
    );
    if (pending.rows[0]) throw new DomainError(409, "live_transfer_pending");
    return;
  }
  throw new DomainError(409, "live_session_owner_required");
}
