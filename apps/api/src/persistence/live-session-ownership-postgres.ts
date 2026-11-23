import { randomUUID } from "node:crypto";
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
import { takeGlobalLiveLock } from "./live-session-lock.js";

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
  termination: "owner" | "emergency" | "timeout" | null;
  reason: string | null;
  auto_close_at: Date | string | null;
}

interface MatchStatusRow {
  status: string;
  opponent_id: string | null;
  home_participant_id: string | null;
  away_participant_id: string | null;
  our_participant_id: string | null;
}

/** PostgreSQL persistence adapter. Every state-changing operation owns its transaction. */
export class PostgresLiveSessionOwnershipPort implements LiveSessionOwnershipPort {
  constructor(private readonly pool: Pool) {}

  async readActive(): Promise<ActiveLiveSession | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await takeGlobalLiveLock(client);
      const result = await client.query<LiveSessionRow>(
        `SELECT id, match_id, owner_subject, client_id, possession_proof_hash,
                state, started_at, ended_at, ended_by, termination, reason, auto_close_at
         FROM live_sessions WHERE state = 'active'`,
      );
      if (result.rows.length > 1) throw new Error("Multiple active LIVE sessions violate the global ownership invariant");
      await client.query("COMMIT");
      const row = result.rows[0];
      return row ? toActiveSession(row) : null;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async expireDue(): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const expired = await takeGlobalLiveLock(client);
      await client.query("COMMIT");
      return expired;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async acquireIfEmpty(session: ActiveLiveSession): Promise<AcquireLiveSessionPortResult> {
    assertPersistableOwnership(session);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await takeGlobalLiveLock(client);

      const match = await client.query<MatchStatusRow>(
        `SELECT m.status, m.opponent_id, m.home_participant_id, m.away_participant_id, c.our_participant_id
         FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.id = $1 FOR SHARE OF m`,
        [session.matchId],
      );
      if (!match.rows[0]) {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "match_not_found" };
      }
      if (match.rows[0].status === "completed") {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "match_sportingly_concluded" };
      }
      const row = match.rows[0];
      if (row.home_participant_id !== null && row.away_participant_id !== null &&
          row.our_participant_id !== row.home_participant_id && row.our_participant_id !== row.away_participant_id) {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "third_party_match_not_live_eligible" };
      }

      const active = await client.query<{ id: string }>("SELECT id FROM live_sessions WHERE state = 'active' FOR UPDATE");
      if (active.rows.length > 0) {
        await client.query("ROLLBACK");
        return { acquired: false, reason: "live_already_active" };
      }

      const inserted = await client.query<LiveSessionRow>(
        `WITH start_time AS (SELECT clock_timestamp() AS started_at), policy AS (
           SELECT max_session_duration_seconds FROM live_timeout_policy WHERE id = 1
         )
         INSERT INTO live_sessions (id, match_id, owner_subject, client_id, possession_proof_hash,
                                    started_at, auto_close_at)
         SELECT $1, $2, $3, $4, $5, start_time.started_at,
                CASE WHEN policy.max_session_duration_seconds IS NULL THEN NULL
                     ELSE start_time.started_at + policy.max_session_duration_seconds * interval '1 second' END
           FROM start_time CROSS JOIN policy
         RETURNING id, match_id, owner_subject, client_id, possession_proof_hash,
                   state, started_at, ended_at, ended_by, termination, reason, auto_close_at`,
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
      await takeGlobalLiveLock(client);
      const currentResult = await client.query<LiveSessionRow>(
        `SELECT id, match_id, owner_subject, client_id, possession_proof_hash,
                state, started_at, ended_at, ended_by, termination, reason, auto_close_at
         FROM live_sessions WHERE state = 'active' FOR UPDATE`,
      );
      const current = currentResult.rows[0];
      if (!current || !ownershipMatches(current, expected)) {
        await client.query("ROLLBACK");
        return { terminated: false };
      }

      const endedAt = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      const sportClock = (await client.query<{
        match_id: string; session_id: string; client_id: string; owner_subject: string; period_index: number;
        elapsed_period_ms: string | number; elapsed_total_ms: string | number; running_since_utc: Date | string | null;
        running: boolean; revision: string | number;
      }>("SELECT * FROM match_sport_clock WHERE match_id = $1 FOR UPDATE", [current.match_id])).rows[0];
      if (sportClock?.running && sportClock.session_id === sessionId && sportClock.running_since_utc) {
        const delta = Math.max(0, endedAt.getTime() - new Date(sportClock.running_since_utc).getTime());
        const elapsedPeriodMs = Number(sportClock.elapsed_period_ms) + delta;
        const elapsedTotalMs = Number(sportClock.elapsed_total_ms) + delta;
        const commandId = randomUUID();
        await client.query(
          `INSERT INTO live_match_sport_clock_commands
            (command_id, receipt_id, match_id, session_id, client_id, owner_subject, expected_revision,
             kind, period_index, elapsed_period_ms, elapsed_total_ms, running, running_since_utc)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'session_freeze',$8,$9,$10,false,NULL)`,
          [commandId, randomUUID(), sportClock.match_id, sessionId, sportClock.client_id,
            sportClock.owner_subject, Number(sportClock.revision), sportClock.period_index, elapsedPeriodMs, elapsedTotalMs],
        );
        await client.query(
          `UPDATE match_sport_clock SET elapsed_period_ms = $2, elapsed_total_ms = $3,
             running = false, running_since_utc = NULL, revision = revision + 1,
             last_command_id = $4, updated_at = $5 WHERE match_id = $1`,
          [sportClock.match_id, elapsedPeriodMs, elapsedTotalMs, commandId, endedAt],
        );
      }

      const ended = await client.query<LiveSessionRow>(
        `UPDATE live_sessions
         SET state = 'terminated', ended_at = $5, ended_by = $2,
             termination = $3, reason = $4
         WHERE id = $1 AND state = 'active'
         RETURNING id, match_id, owner_subject, client_id, possession_proof_hash,
                   state, started_at, ended_at, ended_by, termination, reason, auto_close_at`,
        [sessionId, expected.endedBy, expected.termination, expected.reason, endedAt],
      );
      const row = ended.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return { terminated: false };
      }
      const persisted = toTerminatedSession(row);
      if (persisted.termination === "emergency") {
        const cancelled = await client.query<{ id: string }>(
          `UPDATE live_session_transfers
              SET status = 'cancelled', cancelled_at = $2, cancelled_by = $3
            WHERE session_id = $1 AND status = 'pending'
            RETURNING id`,
          [persisted.sessionId, persisted.endedAt, persisted.endedBy],
        );
        for (const transfer of cancelled.rows) {
          await client.query(
            `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                                       actor_subject, reason, changes, recorded_at)
             VALUES ($1, 'live_session_transfer', $2, 'live_transfer_cancelled', 'admin_correction',
                     $3, $4, $5::jsonb, $6)`,
            [
              randomUUID(),
              transfer.id,
              persisted.endedBy,
              persisted.reason,
              JSON.stringify({ sessionId: persisted.sessionId, matchId: persisted.matchId, termination: "emergency" }),
              persisted.endedAt,
            ],
          );
        }
      }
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
    autoCloseAt: row.auto_close_at === null ? null : timestamp(row.auto_close_at),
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
