import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  OfflineCommandInboxDetail,
  OfflineCommandInboxItem,
  OfflineCommandInboxPage,
  OfflineCommandReceipt,
} from "@myteam/contracts";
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

export interface OfflineCommandInboxFilter {
  matchId?: string;
  limit: number;
  offset: number;
}

export interface OfflineCommandResolutionCommand {
  receiptId: string;
  resolution: "applied" | "archived";
  reason: string;
  actorSubject: string;
  appliedEventId?: string | null;
}

export type OfflineCommandResolutionResult =
  | {
      resolved: true;
      resolution: {
        receiptId: string;
        resolution: "applied" | "archived";
        resolvedAt: string;
        appliedEventId: string | null;
      };
    }
  | { resolved: false; reason: "not_found" | "already_resolved" | "applied_event_required" };

export interface OfflineCommandCustodyPort {
  /** Persists one pending reconciliation command; never mutates sporting data. */
  enqueue(command: OfflineCommandCustodyCommand): Promise<OfflineCustodyResult>;
  /** Reads a bounded page from the same custody ledger; payloads are excluded. */
  listInbox(filter: OfflineCommandInboxFilter): Promise<OfflineCommandInboxPage>;
  /** Reads one authorized detail projection from the same custody ledger. */
  getInboxDetail(receiptId: string): Promise<OfflineCommandInboxDetail | null>;
  /** Records the one terminal administrative decision for a custody receipt. */
  resolve(command: OfflineCommandResolutionCommand): Promise<OfflineCommandResolutionResult>;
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

interface InboxRow {
  id: string;
  command_id: string;
  session_id: string;
  match_id: string;
  client_id: string;
  kind: string;
  enqueued_at: Date | string | null;
  received_at: Date | string;
  payload?: unknown;
  resolution?: "applied" | "archived" | null;
  resolved_at?: Date | string | null;
  applied_event_id?: string | null;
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

  async listInbox(filter: OfflineCommandInboxFilter): Promise<OfflineCommandInboxPage> {
    const result = await this.pool.query<InboxRow & QueryResultRow>(
      `SELECT c.id, c.command_id, c.session_id, c.match_id, c.client_id, c.kind,
              c.enqueued_at, c.received_at, r.resolution, r.resolved_at, r.applied_event_id
       FROM live_offline_commands c
       LEFT JOIN live_offline_command_resolutions r ON r.receipt_id = c.id
       WHERE ($1::uuid IS NULL OR c.match_id = $1)
       ORDER BY c.received_at DESC, c.id ASC
       LIMIT $2 OFFSET $3`,
      [filter.matchId ?? null, filter.limit + 1, filter.offset],
    );
    const hasMore = result.rows.length > filter.limit;
    const rows = hasMore ? result.rows.slice(0, filter.limit) : result.rows;
    return {
      items: rows.map(toInboxItem),
      nextOffset: hasMore && filter.offset + filter.limit <= 100000
        ? filter.offset + filter.limit
        : null,
    };
  }

  async getInboxDetail(receiptId: string): Promise<OfflineCommandInboxDetail | null> {
    const result = await this.pool.query<InboxRow & QueryResultRow>(
      `SELECT c.id, c.command_id, c.session_id, c.match_id, c.client_id, c.kind,
              c.enqueued_at, c.received_at, c.payload,
              r.resolution, r.resolved_at, r.applied_event_id
       FROM live_offline_commands c
       LEFT JOIN live_offline_command_resolutions r ON r.receipt_id = c.id
       WHERE c.id = $1`,
      [receiptId],
    );
    const row = result.rows[0];
    return row ? { ...toInboxItem(row), payload: row.payload } : null;
  }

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

  async resolve(command: OfflineCommandResolutionCommand): Promise<OfflineCommandResolutionResult> {
    if (command.resolution === "applied" && !command.appliedEventId) {
      return { resolved: false, reason: "applied_event_required" };
    }
    if (!command.reason.trim() || command.reason.length > 500) {
      throw new Error("Offline command resolution requires a motivation of at most 500 characters");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const receipt = await client.query<{ id: string; match_id: string; command_id: string }>(
        "SELECT id, match_id, command_id FROM live_offline_commands WHERE id = $1 FOR UPDATE",
        [command.receiptId],
      );
      if (!receipt.rows[0]) {
        await client.query("ROLLBACK");
        return { resolved: false, reason: "not_found" };
      }
      const existing = await client.query<{ resolution: string; resolved_at: Date | string; applied_event_id: string | null }>(
        "SELECT resolution, resolved_at, applied_event_id FROM live_offline_command_resolutions WHERE receipt_id = $1",
        [command.receiptId],
      );
      if (existing.rows[0]) {
        await client.query("ROLLBACK");
        return { resolved: false, reason: "already_resolved" };
      }
      if (command.resolution === "applied") {
        const event = await client.query<{ id: string }>(
          "SELECT id FROM match_events WHERE id = $1 AND match_id = $2",
          [command.appliedEventId, receipt.rows[0].match_id],
        );
        if (!event.rows[0]) {
          await client.query("ROLLBACK");
          return { resolved: false, reason: "applied_event_required" };
        }
      }
      const inserted = await client.query<{ resolved_at: Date | string }>(
        `INSERT INTO live_offline_command_resolutions
           (receipt_id, resolution, reason, actor_subject, applied_event_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING resolved_at`,
        [
          command.receiptId,
          command.resolution,
          command.reason.trim(),
          command.actorSubject,
          command.resolution === "applied" ? command.appliedEventId : null,
        ],
      );
      await client.query(
        `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                                   actor_subject, reason, changes)
         VALUES ($1, 'live_offline_command', $2, $3, 'admin_entry', $4, $5, $6::jsonb)`,
        [
          randomUUID(),
          command.receiptId,
          command.resolution === "applied" ? "reconciliation_applied" : "reconciliation_archived",
          command.actorSubject,
          command.reason.trim(),
          JSON.stringify({
            sessionId: null,
            matchId: receipt.rows[0].match_id,
            commandId: receipt.rows[0].command_id,
            resolution: command.resolution,
            appliedEventId: command.appliedEventId ?? null,
          }),
        ],
      );
      await client.query("COMMIT");
      return {
        resolved: true,
        resolution: {
          receiptId: command.receiptId,
          resolution: command.resolution,
          resolvedAt: new Date(inserted.rows[0]!.resolved_at).toISOString(),
          appliedEventId: command.resolution === "applied" ? command.appliedEventId! : null,
        },
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string; constraint?: string }).code === "23505" &&
          (error as { constraint?: string }).constraint === "live_offline_command_resolutions_pkey") {
        return { resolved: false, reason: "already_resolved" };
      }
      throw error;
    } finally {
      client.release();
    }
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



function toInboxItem(row: InboxRow): OfflineCommandInboxItem {
  return {
    receiptId: row.id,
    commandId: row.command_id,
    sessionId: row.session_id,
    matchId: row.match_id,
    clientId: row.client_id,
    kind: row.kind,
    enqueuedAt: row.enqueued_at === null ? null : new Date(row.enqueued_at).toISOString(),
    receivedAt: new Date(row.received_at).toISOString(),
    status: OFFLINE_COMMAND_ACCEPTED,
    ...(row.resolution == null ? {} : {
      resolution: row.resolution,
      resolvedAt: row.resolved_at == null ? null : new Date(row.resolved_at).toISOString(),
      appliedEventId: row.applied_event_id ?? null,
    }),
  };
}
