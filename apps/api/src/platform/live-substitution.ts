import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { LiveMatchSubstitutionAck, LiveMatchSubstitutionCommand } from "@myteam/contracts";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import { DomainError, isPostgresErrorCode } from "./errors.js";
import type { AdminActor } from "./service.js";
import { resolveLineupSubject } from "./service.js";

interface ClockRow extends QueryResultRow {
  period_index: number;
  elapsed_period_ms: string | number;
  elapsed_total_ms: string | number;
  running_since_utc: Date | string | null;
  running: boolean;
  revision: string | number;
}

interface EventRow extends QueryResultRow {
  id: string;
  period: number | null;
  out_subject_id: string | null;
  in_subject_id: string | null;
  created_at: Date | string;
}

interface IncomingIntervalRow extends QueryResultRow {
  entered_at_total_ms: string | number;
  start_clock_revision: string | number;
}

const millis = (value: string | number): number => Number(value);
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const result = await fn(client); await client.query("COMMIT"); return result; }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

function ack(
  event: EventRow,
  command: LiveMatchSubstitutionCommand,
  proof: LiveSessionOwnership,
  elapsedTotalMs: number,
  clockRevision: number,
): LiveMatchSubstitutionAck {
  return {
    receiptId: event.id,
    commandId: command.commandId,
    sessionId: proof.sessionId,
    matchId: command.matchId,
    clientId: proof.clientId,
    kind: "match.substitution",
    status: "applied",
    eventId: event.id,
    outSubjectId: event.out_subject_id!,
    inSubjectId: event.in_subject_id!,
    periodIndex: event.period ?? 1,
    elapsedTotalMs,
    clockRevision,
    appliedAt: iso(event.created_at),
  };
}

/**
 * A2.4/D5 atomic on-field substitution.
 *
 * One transaction: fence check, lineup subject resolution, outgoing open
 * interval closed, incoming interval opened at the SAME persisted total-ms
 * instant, substitution event inserted and audit appended. The sport clock is
 * read (projected while running) but never advanced here.
 */
export async function applyLiveMatchSubstitution(
  pool: Pool,
  matchId: string,
  command: LiveMatchSubstitutionCommand,
  actor: AdminActor,
  proof: LiveSessionOwnership,
): Promise<{ ack: LiveMatchSubstitutionAck; created: boolean }> {
  try {
    return await transaction(pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, proof);

      const match = (await client.query<{ status: string; is_third_party: boolean }>(
        `SELECT m.status,
                (m.home_participant_id IS NOT NULL AND m.away_participant_id IS NOT NULL
                 AND (c.our_participant_id IS NULL
                      OR (c.our_participant_id <> m.home_participant_id
                          AND c.our_participant_id <> m.away_participant_id))) AS is_third_party
         FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.id = $1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!match) throw new DomainError(404, "match_not_found");
      if (match.is_third_party) throw new DomainError(409, "third_party_match_has_no_personal_events");
      if (match.status === "cancelled" || match.status === "completed") {
        throw new DomainError(409, "match_substitution_not_allowed");
      }

      // Idempotency is checked before any pitch/lineup validation: a committed
      // substitution must replay even after the lineup revision changed.
      const existing = (await client.query<EventRow & { retired_at: Date | null }>(
        `SELECT id, period, out_subject_id, in_subject_id, created_at, retired_at
         FROM match_events WHERE match_id = $1 AND client_event_id = $2`,
        [matchId, command.commandId],
      )).rows[0];
      if (existing) {
        if (existing.retired_at) throw new DomainError(409, "live_event_undone");
        if (existing.out_subject_id !== command.outSubjectId || existing.in_subject_id !== command.inSubjectId) {
          throw new DomainError(409, "idempotency_key_conflict");
        }
        const opened = (await client.query<IncomingIntervalRow>(
          `SELECT entered_at_total_ms, start_clock_revision FROM match_participation_intervals
           WHERE match_id = $1 AND lineup_subject_id = $2 AND source_command_id = $3`,
          [matchId, command.inSubjectId, command.commandId],
        )).rows[0];
        return {
          ack: ack(existing, command, proof, opened ? millis(opened.entered_at_total_ms) : 0,
            opened ? Number(opened.start_clock_revision) : 1),
          created: false,
        };
      }

      if (command.outSubjectId === command.inSubjectId) {
        throw new DomainError(400, "match_event_substitution_subjects_must_differ");
      }

      const clock = (await client.query<ClockRow>(
        `SELECT period_index, elapsed_period_ms, elapsed_total_ms, running_since_utc, running, revision
         FROM match_sport_clock WHERE match_id = $1 FOR UPDATE`,
        [matchId],
      )).rows[0];
      if (!clock) throw new DomainError(409, "match_substitution_requires_running_clock");
      const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      const delta = clock.running && clock.running_since_utc
        ? Math.max(0, now.getTime() - new Date(clock.running_since_utc).getTime()) : 0;
      const elapsedTotalMs = millis(clock.elapsed_total_ms) + delta;
      const elapsedPeriodMs = millis(clock.elapsed_period_ms) + delta;
      const clockRevision = Number(clock.revision);

      const outSubject = await resolveLineupSubject(client, matchId, command.outSubjectId, null);
      const inSubject = await resolveLineupSubject(client, matchId, command.inSubjectId, null);
      if (!outSubject || !inSubject) throw new DomainError(409, "lineup_subject_resolution_required");

      const present = (await client.query<{ subject_id: string; present: boolean }>(
        `SELECT e.subject_id, e.present
         FROM match_lineups ml JOIN match_lineup_entries e ON e.lineup_id = ml.id
         WHERE ml.match_id = $1
           AND ml.revision = (SELECT max(revision) FROM match_lineups WHERE match_id = $1)
           AND e.subject_id = ANY($2::uuid[])`,
        [matchId, [outSubject.subjectId, inSubject.subjectId]],
      )).rows;
      if (present.length !== 2 || present.some((entry) => !entry.present)) {
        throw new DomainError(409, "match_substitution_subject_not_present");
      }

      const outgoing = (await client.query<{ id: string; entered_at_total_ms: string | number }>(
        `SELECT id, entered_at_total_ms FROM match_participation_intervals
         WHERE match_id = $1 AND lineup_subject_id = $2 AND exited_at_total_ms IS NULL
         FOR UPDATE`,
        [matchId, outSubject.subjectId],
      )).rows[0];
      if (!outgoing) throw new DomainError(409, "substitution_out_subject_not_on_pitch");
      if (elapsedTotalMs < millis(outgoing.entered_at_total_ms)) {
        // A clock correction may intentionally move behind a recorded entry.
        // Keep the correction and event history, but reject this later
        // substitution cleanly until its time is consistent with that entry.
        // Without this guard PostgreSQL rejects the interval update as a 500.
        throw new DomainError(409, "live_substitution_clock_before_entry");
      }

      const incomingOpen = (await client.query(
        `SELECT 1 FROM match_participation_intervals
         WHERE match_id = $1 AND lineup_subject_id = $2 AND exited_at_total_ms IS NULL`,
        [matchId, inSubject.subjectId],
      )).rowCount;
      if (incomingOpen !== 0) throw new DomainError(409, "substitution_in_subject_already_on_pitch");

      const overlap = (await client.query(
        `SELECT 1 FROM match_participation_intervals
         WHERE match_id = $1 AND lineup_subject_id = $2 AND exited_at_total_ms > $3`,
        [matchId, inSubject.subjectId, elapsedTotalMs],
      )).rowCount;
      if (overlap !== 0) throw new DomainError(409, "substitution_interval_overlap");

      await client.query(
        `UPDATE match_participation_intervals
         SET exited_at_total_ms = $3, end_clock_revision = $4, updated_at = clock_timestamp()
         WHERE id = $1 AND match_id = $2`,
        [outgoing.id, matchId, elapsedTotalMs, clockRevision],
      );
      await client.query(
        `INSERT INTO match_participation_intervals
          (id, match_id, lineup_subject_id, entered_at_total_ms, start_clock_revision,
           source_kind, source_command_id, session_id)
         VALUES ($1,$2,$3,$4,$5,'live_command',$6,$7)`,
        [randomUUID(), matchId, inSubject.subjectId, elapsedTotalMs, clockRevision, command.commandId, proof.sessionId],
      );

      const eventId = randomUUID();
      const inserted = (await client.query<EventRow>(
        `INSERT INTO match_events
          (id, match_id, kind, team_side, credited_side, subtype, period, minute,
           player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
           out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
         VALUES ($1,$2,'substitution','team','team',NULL,$3,$4,
                 NULL,NULL,NULL,NULL,NULL,$5,$6,$7,'live_command',$8)
         RETURNING id, period, out_subject_id, in_subject_id, created_at`,
        [eventId, matchId, clock.period_index, Math.floor(elapsedPeriodMs / 60_000), outSubject.subjectId, inSubject.subjectId,
          command.commandId, actor.subject],
      )).rows[0];
      if (!inserted) throw new Error("Match substitution insert returned no row");

      await client.query(
        `INSERT INTO audit_events
          (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
         VALUES ($1,'match_substitution',$2,'create','live_command',$3,NULL,$4::jsonb,clock_timestamp())`,
        [randomUUID(), eventId, actor.subject, JSON.stringify({
          matchId: { before: null, after: matchId },
          outSubjectId: { before: null, after: outSubject.subjectId },
          inSubjectId: { before: null, after: inSubject.subjectId },
          elapsedTotalMs: { before: null, after: elapsedTotalMs },
          clockRevision: { before: null, after: clockRevision },
          closedIntervalId: { before: null, after: outgoing.id },
          clientEventId: { before: null, after: command.commandId },
        })],
      );

      return { ack: ack(inserted, command, proof, elapsedTotalMs, clockRevision), created: true };
    });
  } catch (error) {
    if (!isPostgresErrorCode(error, "23505")) throw error;
    const client = await pool.connect();
    try {
      const existing = (await client.query<EventRow>(
        `SELECT id, period, out_subject_id, in_subject_id, created_at
         FROM match_events WHERE match_id = $1 AND client_event_id = $2`,
        [matchId, command.commandId],
      )).rows[0];
      if (!existing) throw error;
      if (existing.out_subject_id !== command.outSubjectId || existing.in_subject_id !== command.inSubjectId) {
        throw new DomainError(409, "idempotency_key_conflict");
      }
      const opened = (await client.query<IncomingIntervalRow>(
        `SELECT entered_at_total_ms, start_clock_revision FROM match_participation_intervals
         WHERE match_id = $1 AND lineup_subject_id = $2 AND source_command_id = $3`,
        [matchId, command.inSubjectId, command.commandId],
      )).rows[0];
      return {
        ack: ack(existing, command, proof, opened ? millis(opened.entered_at_total_ms) : 0,
          opened ? Number(opened.start_clock_revision) : 1),
        created: false,
      };
    } finally {
      client.release();
    }
  }
}
