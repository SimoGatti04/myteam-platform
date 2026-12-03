import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { LiveStartingLineupAck, LiveStartingLineupCommand } from "@myteam/contracts";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./service.js";

interface ClockRow extends QueryResultRow {
  session_id: string;
  period_index: number;
  elapsed_total_ms: string | number;
  running_since_utc: Date | string | null;
  running: boolean;
  revision: string | number;
}

interface IntervalRow extends QueryResultRow {
  lineup_subject_id: string;
  entered_at_total_ms: string | number;
  start_clock_revision: string | number;
  created_at: Date | string;
}

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const result = await fn(client); await client.query("COMMIT"); return result; }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * Recover an active LIVE whose clock was started before a starting lineup was
 * saved. The operation only creates the first participation intervals, is
 * owner fenced, revision checked and idempotent on the durable interval rows.
 */
export async function applyLiveStartingLineup(
  pool: Pool,
  command: LiveStartingLineupCommand,
  actor: AdminActor,
  proof: LiveSessionOwnership,
): Promise<{ ack: LiveStartingLineupAck; created: boolean }> {
  return transaction(pool, async (client) => {
    await assertLiveSportWriteAllowed(client, command.matchId, proof);
    const match = (await client.query<{ status: string }>(
      "SELECT status FROM matches WHERE id = $1 FOR UPDATE", [command.matchId],
    )).rows[0];
    if (!match) throw new DomainError(404, "match_not_found");
    if (match.status === "cancelled" || match.status === "completed") {
      throw new DomainError(409, "match_participation_not_mutable");
    }

    const priorCommand = (await client.query<IntervalRow>(
      `SELECT lineup_subject_id, entered_at_total_ms, start_clock_revision, created_at
       FROM match_participation_intervals
       WHERE match_id = $1 AND source_kind = 'live_command' AND source_command_id = $2
       ORDER BY lineup_subject_id`, [command.matchId, command.commandId],
    )).rows;
    if (priorCommand.length) {
      const savedIds = priorCommand.map((row) => row.lineup_subject_id).sort();
      const requestedIds = [...command.subjectIds].sort();
      if (savedIds.length !== requestedIds.length || savedIds.some((id, index) => id !== requestedIds[index])) {
        throw new DomainError(409, "idempotency_key_conflict");
      }
      const clock = (await client.query<ClockRow>(
        "SELECT session_id, period_index, elapsed_total_ms, running_since_utc, running, revision FROM match_sport_clock WHERE match_id = $1",
        [command.matchId],
      )).rows[0];
      if (!clock || clock.session_id !== proof.sessionId) throw new DomainError(409, "live_clock_session_mismatch");
      const first = priorCommand[0]!;
      return { created: false, ack: {
        receiptId: command.commandId, commandId: command.commandId, sessionId: proof.sessionId,
        matchId: command.matchId, clientId: proof.clientId, kind: "match.starting_lineup",
        status: "applied", subjectIds: savedIds, elapsedTotalMs: Number(first.entered_at_total_ms),
        clockRevision: Number(first.start_clock_revision), appliedAt: iso(first.created_at),
      } };
    }

    const clock = (await client.query<ClockRow>(
      `SELECT session_id, period_index, elapsed_total_ms, running_since_utc, running, revision
       FROM match_sport_clock WHERE match_id = $1 FOR UPDATE`, [command.matchId],
    )).rows[0];
    if (!clock || clock.session_id !== proof.sessionId) throw new DomainError(409, "live_clock_not_started");
    if (Number(clock.revision) !== command.expectedClockRevision) throw new DomainError(409, "command_revision_conflict");

    const currentIntervals = await client.query(
      "SELECT 1 FROM match_participation_intervals WHERE match_id = $1 LIMIT 1", [command.matchId],
    );
    if (currentIntervals.rowCount) throw new DomainError(409, "live_starting_lineup_already_initialized");

    const present = (await client.query<{ subject_id: string }>(
      `SELECT e.subject_id
       FROM match_lineups ml JOIN match_lineup_entries e ON e.lineup_id = ml.id
       WHERE ml.match_id = $1
         AND ml.revision = (SELECT max(revision) FROM match_lineups WHERE match_id = $1)
         AND e.present = true AND e.subject_id = ANY($2::uuid[])
       ORDER BY e.subject_id`, [command.matchId, command.subjectIds],
    )).rows.map((row) => row.subject_id);
    const requestedIds = [...command.subjectIds].sort();
    if (present.length !== requestedIds.length || present.some((id, index) => id !== requestedIds[index])) {
      throw new DomainError(409, "live_starting_lineup_subjects_not_present");
    }

    const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
    const delta = clock.running && clock.running_since_utc
      ? Math.max(0, now.getTime() - new Date(clock.running_since_utc).getTime()) : 0;
    const elapsedTotalMs = Number(clock.elapsed_total_ms) + delta;
    for (const subjectId of requestedIds) {
      await client.query(
        `INSERT INTO match_participation_intervals
          (id, match_id, lineup_subject_id, entered_at_total_ms, start_clock_revision,
           source_kind, source_command_id, session_id)
         VALUES ($1,$2,$3,$4,$5,'live_command',$6,$7)`,
        [randomUUID(), command.matchId, subjectId, elapsedTotalMs, Number(clock.revision), command.commandId, proof.sessionId],
      );
    }
    await client.query(
      `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
       VALUES ($1,'match_participation',$2,'live_starting_lineup','admin_entry',$3,NULL,$4::jsonb,$5)`,
      [randomUUID(), command.matchId, actor.subject, JSON.stringify({
        subjectIds: { before: [], after: requestedIds }, elapsedTotalMs, clockRevision: Number(clock.revision),
      }), now],
    );
    return { created: true, ack: {
      receiptId: command.commandId, commandId: command.commandId, sessionId: proof.sessionId,
      matchId: command.matchId, clientId: proof.clientId, kind: "match.starting_lineup",
      status: "applied", subjectIds: requestedIds, elapsedTotalMs,
      clockRevision: Number(clock.revision), appliedAt: now.toISOString(),
    } };
  });
}
