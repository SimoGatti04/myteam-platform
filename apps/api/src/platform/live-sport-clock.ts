import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { LiveSportClockAck, LiveSportClockCommand } from "@myteam/contracts";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import { DomainError, isPostgresErrorCode } from "./errors.js";
import type { AdminActor } from "./service.js";

interface ClockRow extends QueryResultRow {
  match_id: string; session_id: string; client_id: string; owner_subject: string;
  period_index: number; elapsed_period_ms: string | number; elapsed_total_ms: string | number;
  running_since_utc: Date | string | null; running: boolean; revision: string | number;
  last_command_id: string; updated_at: Date | string;
}
interface ClockCommandRow extends QueryResultRow {
  command_id: string; receipt_id: string; match_id: string; session_id: string;
  client_id: string; owner_subject: string; expected_revision: string | number;
  kind: LiveSportClockCommand["kind"]; period_index: number;
  elapsed_period_ms: string | number; elapsed_total_ms: string | number;
  running: boolean; running_since_utc: Date | string | null; reason: string | null;
  applied_at: Date | string;
}
const millis = (value: string | number): number => Number(value);
const iso = (value: Date | string | null): string | null => value === null ? null : (value instanceof Date ? value : new Date(value)).toISOString();

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { await client.query("BEGIN"); const result = await fn(client); await client.query("COMMIT"); return result; }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

function values(command: LiveSportClockCommand, current: ClockRow | undefined, now: Date) {
  const delta = current?.running && current.running_since_utc
    ? Math.max(0, now.getTime() - new Date(current.running_since_utc).getTime()) : 0;
  const period = current ? millis(current.elapsed_period_ms) + delta : 0;
  const total = current ? millis(current.elapsed_total_ms) + delta : 0;
  let periodIndex = current?.period_index ?? 1;
  let elapsedPeriodMs = period;
  let elapsedTotalMs = total;
  let running = current?.running ?? false;
  let runningSince: Date | null = current?.running_since_utc ? new Date(current.running_since_utc) : null;
  if (command.kind === "start") {
    if (current || command.periodIndex !== 1) throw new DomainError(409, "live_clock_start_conflict");
    periodIndex = 1; elapsedPeriodMs = 0; elapsedTotalMs = 0; running = true; runningSince = now;
  } else if (command.kind === "pause") {
    if (!current?.running) throw new DomainError(409, "live_clock_not_running");
    elapsedPeriodMs = period; elapsedTotalMs = total; running = false; runningSince = null;
  } else if (command.kind === "resume") {
    if (!current || current.running) throw new DomainError(409, "live_clock_not_paused");
    running = true; runningSince = now;
  } else if (command.kind === "next_period") {
    if (!current) throw new DomainError(409, "live_clock_not_started");
    periodIndex += 1; elapsedPeriodMs = 0; elapsedTotalMs = total;
    running = current.running; runningSince = running ? now : null;
  } else {
    if (!current) throw new DomainError(409, "live_clock_not_started");
    periodIndex = command.periodIndex; elapsedPeriodMs = command.elapsedPeriodMs;
    elapsedTotalMs = command.elapsedTotalMs; running = current.running; runningSince = running ? now : null;
  }
  return { periodIndex, elapsedPeriodMs, elapsedTotalMs, running, runningSince, projectedPeriod: period, projectedTotal: total };
}

function ack(row: ClockCommandRow): LiveSportClockAck {
  return {
    receiptId: row.receipt_id, commandId: row.command_id, sessionId: row.session_id,
    matchId: row.match_id, clientId: row.client_id, kind: row.kind, status: "applied",
    periodIndex: row.period_index, elapsedPeriodMs: millis(row.elapsed_period_ms),
    elapsedTotalMs: millis(row.elapsed_total_ms), running: row.running,
    runningSinceUtc: iso(row.running_since_utc), revision: Number(row.expected_revision) + 1,
    appliedAt: iso(row.applied_at)!,
  };
}

function matches(row: ClockCommandRow, matchId: string, command: LiveSportClockCommand, actor: AdminActor, proof: LiveSessionOwnership): boolean {
  return row.match_id === matchId && row.command_id === command.commandId && row.session_id === proof.sessionId
    && row.client_id === proof.clientId && row.owner_subject === actor.subject
    && Number(row.expected_revision) === command.expectedClockRevision && row.kind === command.kind
    && (command.kind !== "start" || row.period_index === command.periodIndex)
    && (command.kind !== "adjust" || (row.period_index === command.periodIndex
      && millis(row.elapsed_period_ms) === command.elapsedPeriodMs && millis(row.elapsed_total_ms) === command.elapsedTotalMs && row.reason === command.reason));
}

export async function applyLiveSportClockCommand(
  pool: Pool, matchId: string, command: LiveSportClockCommand, actor: AdminActor, proof: LiveSessionOwnership,
): Promise<{ ack: LiveSportClockAck; created: boolean }> {
  try {
    return await transaction(pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, proof);
      const match = (await client.query<{ competition_id: string | null; status: string }>(
        "SELECT competition_id, status FROM matches WHERE id = $1 FOR UPDATE", [matchId],
      )).rows[0];
      if (!match) throw new DomainError(404, "match_not_found");
      if (match.status === "cancelled" || match.status === "completed") throw new DomainError(409, "match_clock_not_mutable");
      const existing = (await client.query<ClockCommandRow>(
        "SELECT * FROM live_match_sport_clock_commands WHERE command_id = $1", [command.commandId],
      )).rows[0];
      if (existing) {
        if (!matches(existing, matchId, command, actor, proof)) throw new DomainError(409, "idempotency_key_conflict");
        return { ack: ack(existing), created: false };
      }
      if (!match.competition_id) throw new DomainError(409, "match_clock_competition_settings_required");
      const settings = (await client.query<{ number_of_periods: number | null }>(
        "SELECT number_of_periods FROM competitions WHERE id = $1 FOR SHARE", [match.competition_id],
      )).rows[0];
      if (!settings?.number_of_periods) throw new DomainError(409, "match_clock_competition_settings_required");
      const current = (await client.query<ClockRow>(
        "SELECT * FROM match_sport_clock WHERE match_id = $1 FOR UPDATE", [matchId],
      )).rows[0];
      const revision = Number(current?.revision ?? 0);
      if (revision !== command.expectedClockRevision) throw new DomainError(409, "command_revision_conflict");
      const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      let normalizedCommand = command;
      if (command.kind === "adjust") {
        if (command.periodIndex > current!.period_index) {
          throw new DomainError(409, "live_clock_adjust_future_period");
        }
        const previousPeriods = (await client.query<{
          period_count: string | number;
          incomplete_count: string | number;
          elapsed_total_ms: string | number;
        }>(
          `SELECT count(*)::int AS period_count,
                  count(*) FILTER (WHERE elapsed_final_ms IS NULL)::int AS incomplete_count,
                  COALESCE(sum(elapsed_final_ms), 0) AS elapsed_total_ms
           FROM match_periods WHERE match_id = $1 AND period_index < $2`,
          [matchId, command.periodIndex],
        )).rows[0]!;
        if (Number(previousPeriods.period_count) !== command.periodIndex - 1
          || Number(previousPeriods.incomplete_count) !== 0) {
          throw new DomainError(409, "live_clock_adjust_period_history_incomplete");
        }
        const elapsedTotalMs = millis(previousPeriods.elapsed_total_ms) + command.elapsedPeriodMs;
        if (!Number.isSafeInteger(elapsedTotalMs) || command.elapsedTotalMs !== elapsedTotalMs) {
          throw new DomainError(409, "live_clock_adjust_total_mismatch");
        }
        // A lineup recovered after the clock started is a baseline rather than
        // a substitution. Once all participation events have been undone, its
        // open intervals may follow a rewind that predates their introduction.
        await client.query(
          `UPDATE match_participation_intervals AS starter
           SET entered_at_total_ms = $2, updated_at = clock_timestamp()
           WHERE starter.match_id = $1 AND starter.source_kind = 'live_command'
             AND starter.exited_at_total_ms IS NULL AND starter.entered_at_total_ms > $2
             AND NOT EXISTS (
               SELECT 1 FROM match_participation_intervals other
               WHERE other.match_id = starter.match_id
                 AND (other.exited_at_total_ms IS NOT NULL OR other.source_command_id <> starter.source_command_id)
             )
             AND NOT EXISTS (
               SELECT 1 FROM match_events event
               WHERE event.match_id = starter.match_id
                 AND event.client_event_id = starter.source_command_id::text
                 AND event.kind = 'substitution'
             )`,
          [matchId, elapsedTotalMs],
        );
        const boundary = (await client.query<{ latest_ms: string | number }>(
          `SELECT COALESCE(max(GREATEST(entered_at_total_ms, exited_at_total_ms)), 0) AS latest_ms
           FROM match_participation_intervals WHERE match_id = $1`,
          [matchId],
        )).rows[0]!;
        if (elapsedTotalMs < millis(boundary.latest_ms)) {
          throw new DomainError(409, "live_clock_adjust_before_participation");
        }
        normalizedCommand = { ...command, elapsedTotalMs };
      }
      const next = values(normalizedCommand, current, now);
      if (next.periodIndex > settings.number_of_periods) throw new DomainError(409, "live_clock_period_limit_reached");
      if (command.kind === "next_period") {
        await client.query(
          `UPDATE match_periods SET elapsed_final_ms = $3, ended_at_utc = $4
           WHERE match_id = $1 AND period_index = $2`,
          [matchId, current!.period_index, next.projectedPeriod, now],
        );
      }
      const nextRevision = revision + 1;
      const inserted = (await client.query<ClockCommandRow>(
        `INSERT INTO live_match_sport_clock_commands
          (command_id, receipt_id, match_id, session_id, client_id, owner_subject, expected_revision,
           kind, period_index, elapsed_period_ms, elapsed_total_ms, running, running_since_utc, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [command.commandId, randomUUID(), matchId, proof.sessionId, proof.clientId, actor.subject,
          revision, command.kind, next.periodIndex, next.elapsedPeriodMs, next.elapsedTotalMs,
          next.running, next.runningSince, command.kind === "adjust" ? command.reason : null],
      )).rows[0]!;
      if (command.kind === "start") {
        // A2/D5: the first sport start is the only event that turns the
        // current lineup starter selection into actual participation. The
        // interval uses the persisted total-ms axis and the same transaction
        // as the clock command; acquiring a session alone never does this.
        await client.query(
          `INSERT INTO match_participation_intervals
            (id, match_id, lineup_subject_id, entered_at_total_ms, start_clock_revision,
             source_kind, source_command_id, session_id)
           SELECT gen_random_uuid(), ml.match_id, e.subject_id, $2, $3,
                  'live_command', $4, $5
           FROM match_lineups ml
           JOIN match_lineup_entries e ON e.lineup_id = ml.id
           WHERE ml.match_id = $1
             AND ml.revision = (SELECT max(current.revision) FROM match_lineups current WHERE current.match_id = ml.match_id)
             AND e.present = true AND e.starter = true
             AND NOT EXISTS (
               SELECT 1 FROM match_participation_intervals open_interval
               WHERE open_interval.match_id = ml.match_id
                 AND open_interval.lineup_subject_id = e.subject_id
                 AND open_interval.exited_at_total_ms IS NULL
             )`,
          [matchId, next.elapsedTotalMs, nextRevision, command.commandId, proof.sessionId],
        );
      }
      await client.query(
        `INSERT INTO match_sport_clock
          (match_id, session_id, client_id, owner_subject, period_index, elapsed_period_ms, elapsed_total_ms,
           running_since_utc, running, revision, last_command_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (match_id) DO UPDATE SET session_id=EXCLUDED.session_id, client_id=EXCLUDED.client_id,
           owner_subject=EXCLUDED.owner_subject, period_index=EXCLUDED.period_index,
           elapsed_period_ms=EXCLUDED.elapsed_period_ms, elapsed_total_ms=EXCLUDED.elapsed_total_ms,
           running_since_utc=EXCLUDED.running_since_utc, running=EXCLUDED.running, revision=EXCLUDED.revision,
           last_command_id=EXCLUDED.last_command_id, updated_at=EXCLUDED.updated_at`,
        [matchId, proof.sessionId, proof.clientId, actor.subject, next.periodIndex, next.elapsedPeriodMs,
          next.elapsedTotalMs, next.runningSince, next.running, nextRevision, command.commandId, now],
      );
      if (command.kind === "start" || command.kind === "next_period") {
        await client.query(
          `INSERT INTO match_periods (match_id, period_index, elapsed_final_ms, started_at_utc)
           VALUES ($1,$2,NULL,$3) ON CONFLICT (match_id,period_index) DO NOTHING`,
          [matchId, next.periodIndex, next.running ? now : null],
        );
      } else if (command.kind === "resume") {
        await client.query(
          `UPDATE match_periods SET started_at_utc = COALESCE(started_at_utc, $3), ended_at_utc = NULL, elapsed_final_ms = NULL
           WHERE match_id = $1 AND period_index = $2`, [matchId, next.periodIndex, now],
        );
      } else if (command.kind === "adjust" && current && command.periodIndex !== current.period_index) {
        await client.query("DELETE FROM match_periods WHERE match_id = $1 AND period_index > $2", [matchId, next.periodIndex]);
        await client.query(
          `INSERT INTO match_periods (match_id, period_index, elapsed_final_ms, started_at_utc)
           VALUES ($1,$2,NULL,$3)
           ON CONFLICT (match_id,period_index) DO UPDATE SET
             elapsed_final_ms=NULL, ended_at_utc=NULL,
             started_at_utc=COALESCE(match_periods.started_at_utc, EXCLUDED.started_at_utc)`,
          [matchId, next.periodIndex, next.running ? now : null],
        );
      }
      await client.query(
        `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
         VALUES ($1,'match_clock',$2,$3,'admin_entry',$4,$5,$6::jsonb,clock_timestamp())`,
        [randomUUID(), matchId, command.kind, actor.subject, command.kind === "adjust" ? command.reason : null,
          JSON.stringify({ periodIndex: { before: current?.period_index ?? null, after: next.periodIndex },
            elapsedPeriodMs: { before: current ? next.projectedPeriod : null, after: next.elapsedPeriodMs },
            elapsedTotalMs: { before: current ? next.projectedTotal : null, after: next.elapsedTotalMs },
            running: { before: current?.running ?? false, after: next.running } })],
      );
      return { ack: ack(inserted), created: true };
    });
  } catch (error) {
    if (!isPostgresErrorCode(error, "23505")) throw error;
    const existing = (await pool.query<ClockCommandRow>("SELECT * FROM live_match_sport_clock_commands WHERE command_id = $1", [command.commandId])).rows[0];
    if (!existing) throw error;
    if (!matches(existing, matchId, command, actor, proof)) throw new DomainError(409, "idempotency_key_conflict");
    return { ack: ack(existing), created: false };
  }
}
