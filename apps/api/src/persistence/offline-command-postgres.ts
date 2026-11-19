import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { OfflineCommandReceipt } from "@myteam/contracts";
import {
  decideOfflineCustody,
  type OfflineCommandCandidate,
  type StoredLiveSessionRecord,
} from "../domain/offline-command.js";
import { takeGlobalLiveLock } from "./live-session-lock.js";

/** Receipt wording: durable custody only, never a sporting application. */
export const OFFLINE_COMMAND_ACCEPTED = "acceptedForReconciliation" as const;

export interface OfflineCommandCustodyCommand extends OfflineCommandCandidate {
  contentHash: string;
}

export type OfflineCustodyResult =
  | { accepted: true; receipt: OfflineCommandReceipt }
  | {
      accepted: false;
      reason: "session_not_found" | "session_owner_mismatch" | "live_session_active" | "command_conflict";
    };

export interface OfflineCommandCustodyPort {
  /** Persists one pending reconciliation command; never mutates sporting data. */
  enqueue(command: OfflineCommandCustodyCommand): Promise<OfflineCustodyResult>;
}

interface LiveSessionRow {
  id: string;
  match_id: string;
  owner_subject: string;
  client_id: string;
  possession_proof_hash: string;
  state: "active" | "terminated";
}

interface ReceiptRow {
  id: string;
  command_id: string;
  session_id: string;
  match_id: string;
  client_id: string;
  kind: string;
  content_hash: string;
  received_at: Date | string;
}

/**
 * PostgreSQL custody for offline commands of closed or revoked LIVE sessions.
 *
 * The whole operation is one transaction: the shared global LIVE advisory lock
 * keeps the session state consistent with acquisition/termination, the command
 * row and its audit entry commit together, and the receipt is only returned
 * after COMMIT. The unique `(session_id, command_id)` constraint makes a retry
 * idempotent: identical content returns the original receipt, different content
 * is a conflict.
 */
export class PostgresOfflineCommandCustodyPort implements OfflineCommandCustodyPort {
  constructor(private readonly pool: Pool) {}

  async enqueue(command: OfflineCommandCustodyCommand): Promise<OfflineCustodyResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await takeGlobalLiveLock(client);

      const stored = await this.readSession(client, command.sessionId);
      const decision = decideOfflineCustody(stored, command);
      if (!decision.accepted) {
        await client.query("ROLLBACK");
        return decision;
      }

      const receiptId = randomUUID();
      const inserted = await client.query<{ id: string; received_at: Date | string }>(
        `INSERT INTO live_offline_commands
           (id, session_id, match_id, client_id, owner_subject, command_id, kind, content_hash, payload, enqueued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
         ON CONFLICT (session_id, command_id) DO NOTHING
         RETURNING id, received_at`,
        [
          receiptId,
          command.sessionId,
          command.matchId,
          command.clientId,
          command.ownerSubject,
          command.commandId,
          command.kind,
          command.contentHash,
          JSON.stringify(command.payload ?? null),
          command.enqueuedAt,
        ],
      );

      if (inserted.rowCount === 0) {
        const existing = await this.readReceipt(client, command.sessionId, command.commandId);
        if (!existing) throw new Error("Offline command conflict row disappeared inside its transaction");
        if (existing.content_hash.trim() !== command.contentHash) {
          await client.query("ROLLBACK");
          return { accepted: false, reason: "command_conflict" };
        }
        await client.query("COMMIT");
        return { accepted: true, receipt: toReceipt(existing) };
      }

      const row = inserted.rows[0]!;
      await client.query(
        `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
         VALUES ($1, 'live_offline_command', $2, 'enqueue_for_reconciliation', 'ios', $3, NULL, $4::jsonb)`,
        [
          randomUUID(),
          row.id,
          command.ownerSubject,
          JSON.stringify({
            sessionId: command.sessionId,
            matchId: command.matchId,
            clientId: command.clientId,
            commandId: command.commandId,
            kind: command.kind,
            contentHash: command.contentHash,
            status: OFFLINE_COMMAND_ACCEPTED,
          }),
        ],
      );

      await client.query("COMMIT");
      return {
        accepted: true,
        receipt: {
          receiptId: row.id,
          commandId: command.commandId,
          sessionId: command.sessionId,
          matchId: command.matchId,
          clientId: command.clientId,
          kind: command.kind,
          status: OFFLINE_COMMAND_ACCEPTED,
          receivedAt: new Date(row.received_at).toISOString(),
        },
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async readSession(client: PoolClient, sessionId: string): Promise<StoredLiveSessionRecord | null> {
    const result = await client.query<LiveSessionRow & QueryResultRow>(
      `SELECT id, match_id, owner_subject, client_id, possession_proof_hash, state
       FROM live_sessions WHERE id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      sessionId: row.id,
      matchId: row.match_id,
      ownerSubject: row.owner_subject,
      clientId: row.client_id,
      possessionProofHash: row.possession_proof_hash.trim(),
      state: row.state,
    };
  }

  private async readReceipt(client: PoolClient, sessionId: string, commandId: string): Promise<ReceiptRow | null> {
    const result = await client.query<ReceiptRow & QueryResultRow>(
      `SELECT id, command_id, session_id, match_id, client_id, kind, content_hash, received_at
       FROM live_offline_commands WHERE session_id = $1 AND command_id = $2`,
      [sessionId, commandId],
    );
    return result.rows[0] ?? null;
  }
}

function toReceipt(row: ReceiptRow): OfflineCommandReceipt {
  return {
    receiptId: row.id,
    commandId: row.command_id,
    sessionId: row.session_id,
    matchId: row.match_id,
    clientId: row.client_id,
    kind: row.kind,
    status: OFFLINE_COMMAND_ACCEPTED,
    receivedAt: new Date(row.received_at).toISOString(),
  };
}
