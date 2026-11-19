import type { Pool, PoolClient } from "pg";
import type {
  ActiveLiveSession,
  LiveSessionOwnership,
  TerminatedLiveSession,
} from "../domain/live-session-ownership.js";
import type {
  AcquireLiveSessionPortResult,
  LiveSessionOwnershipPort,
  TerminateLiveSessionPortResult,
} from "../application/live-session-ownership-service.js";

const GLOBAL_LIVE_LOCK = "myteam-platform:live-session:global";

interface LiveSessionRow {
  id: string;
  match_id: string;
  owner_subject: string;
  client_id: string;
  possession_proof_hash: string;
  state: "active" | "terminated";
  started_at: Date | string;
  ended_at: Date | string | null;
  ended_by: string | null;
  termination: "owner" | "emergency" | null;
  reason: string | null;
}

interface MatchStatusRow {
  status: string;
}

/** PostgreSQL persistence adapter. Every state-changing operation owns its transaction. */
export class PostgresLiveSessionOwnershipPort implements LiveSessionOwnershipPort {
  constructor(private readonly pool: Pool) {}

  async readActive(): Promise<ActiveLiveSession | null> {
    const result = await this.pool.query<LiveSessionRow>(
      `SELECT id, match_id, owner_subject, client_id, possession_proof_hash,
              state, started_at, ended_at, ended_by, termination, reason
       FROM live_sessions WHERE state = 'active'`,
    );
    if (result.rows.length > 1) throw new Error("Multiple active LIVE sessions violate the global ownership invariant");
    const row = result.rows[0];
    return row ? toActiveSession(row) : null;
  }

  async acquireIfEmpty(session: ActiveLiveSession): Promise<AcquireLiveSessionPortResult> {
    assertPersistableOwnership(session);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [GLOBAL_LIVE_LOCK]);

      const match = await client.query<MatchStatusRow>("SELECT status FROM matches WHERE id = $1 FOR SHARE", [session.matchId]);
      if (!match.rows[0]) {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "match_not_found" };
      }
      if (match.rows[0].status === "completed") {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "match_sportingly_concluded" };
      }

      const active = await client.query<{ id: string }>("SELECT id FROM live_sessions WHERE state = 'active' FOR UPDATE");
      if (active.rows.length > 0) {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "live_already_active" };
      }

      const inserted = await client.query<LiveSessionRow>(
        `INSERT INTO live_sessions (id, match_id, owner_subject, client_id, possession_proof_hash)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, match_id, owner_subject, client_id, possession_proof_hash,
                   state, started_at, ended_at, ended_by, termination, reason`,
        [session.sessionId, session.matchId, session.ownerSubject, session.clientId, session.possessionProofHash],
      );
      await client.query("COMMIT");
      return { acquired: true, session: toActiveSession(inserted.rows[0]!) };
    } catch (error) {
      await rollbackQuietly(client);
      if (postgresConstraint(error) === "live_sessions_one_global_active_idx") {
        return { acquired: false, reason: "live_already_active" };
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async terminateIfCurrent(
    sessionId: string,
    expected: TerminatedLiveSession,
  ): Promise<TerminateLiveSessionPortResult> {
    assertPersistableOwnership(expected);
    if (expected.sessionId !== sessionId) throw new Error("LIVE termination session ID mismatch");
    if (expected.termination === "emergency" && !expected.reason?.trim()) {
      throw new Error("LIVE emergency termination requires a reason");
    }
    if (expected.reason && expected.reason.length > 500) throw new Error("LIVE termination reason exceeds 500 characters");

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [GLOBAL_LIVE_LOCK]);
      const currentResult = await client.query<LiveSessionRow>(
        `SELECT id, match_id, owner_subject, client_id, possession_proof_hash,
                state, started_at, ended_at, ended_by, termination, reason
         FROM live_sessions WHERE state = 'active' FOR UPDATE`,
      );
      const current = currentResult.rows[0];
      if (!current || !ownershipMatches(current, expected)) {
        await client.query("ROLLBACK");
        return { terminated: false };
      }

      const ended = await client.query<LiveSessionRow>(
        `UPDATE live_sessions
         SET state = 'terminated', ended_at = clock_timestamp(), ended_by = $2,
             termination = $3, reason = $4
         WHERE id = $1 AND state = 'active'
         RETURNING id, match_id, owner_subject, client_id, possession_proof_hash,
                   state, started_at, ended_at, ended_by, termination, reason`,
        [sessionId, expected.endedBy, expected.termination, expected.reason],
      );
      const row = ended.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return { terminated: false };
      }
      const persisted = toTerminatedSession(row);
      await client.query(
        `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                                   actor_subject, reason, changes, recorded_at)
         VALUES ($1, 'live_session', $2, 'live_session_terminated', $3, $4, $5, $6::jsonb, $7)`,
        [
          persisted.sessionId,
          persisted.sessionId,
          persisted.termination === "emergency" ? "admin_correction" : "admin_entry",
          persisted.endedBy,
          persisted.reason,
          JSON.stringify({ matchId: persisted.matchId, clientId: persisted.clientId, termination: persisted.termination }),
          persisted.endedAt,
        ],
      );
      await client.query("COMMIT");
      return { terminated: true, session: persisted };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

function toActiveSession(row: LiveSessionRow): ActiveLiveSession {
  return {
    sessionId: row.id,
    matchId: row.match_id,
    ownerSubject: row.owner_subject,
    clientId: row.client_id,
    possessionProofHash: row.possession_proof_hash.trim(),
    state: "active",
    startedAt: timestamp(row.started_at),
  };
}

function toTerminatedSession(row: LiveSessionRow): TerminatedLiveSession {
  if (!row.ended_at || !row.ended_by || !row.termination) throw new Error("Invalid persisted LIVE termination row");
  return {
    ...toActiveSession({ ...row, state: "active" }),
    state: "terminated",
    endedAt: timestamp(row.ended_at),
    endedBy: row.ended_by,
    termination: row.termination,
    reason: row.reason,
  };
}

function timestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid persisted LIVE timestamp");
  return date.toISOString();
}

function assertPersistableOwnership(session: LiveSessionOwnership): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session.sessionId)) {
    throw new Error("LIVE session ID must be a UUID");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session.matchId)) {
    throw new Error("LIVE match ID must be a UUID");
  }
  if (!session.ownerSubject.trim() || !session.clientId.trim()) throw new Error("LIVE owner and client IDs are required");
  if (!/^[0-9a-f]{64}$/.test(session.possessionProofHash)) {
    throw new Error("LIVE possession proof must be a lowercase SHA-256 digest; raw proofs are not accepted");
  }
}

function ownershipMatches(row: LiveSessionRow, expected: LiveSessionOwnership): boolean {
  return row.id === expected.sessionId && row.match_id === expected.matchId &&
    row.owner_subject === expected.ownerSubject && row.client_id === expected.clientId &&
    row.possession_proof_hash.trim() === expected.possessionProofHash;
}

function postgresConstraint(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "constraint" in error && typeof error.constraint === "string"
    ? error.constraint
    : undefined;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure; connection release also aborts an open transaction.
  }
}
