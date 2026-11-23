import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import type {
  MatchParticipationDto,
  MatchParticipationEntryDto,
  MatchParticipationFactUpsertRequest,
  MatchParticipationPrecision,
  MatchParticipationStatus,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./service.js";

interface ClockRow extends QueryResultRow {
  session_id: string; client_id: string; owner_subject: string;
  period_index: number; elapsed_period_ms: string | number; elapsed_total_ms: string | number;
  running_since_utc: Date | string | null; running: boolean; revision: string | number;
}

const millis = (value: string | number): number => Number(value);
const isoDateTime = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

/**
 * A2.4/A2.5: closing the sportive match freezes the authoritative total-ms
 * clock and closes every open participation interval at that same instant.
 * This is an internal transition, not a client command; the ledger record
 * preserves the old session/client provenance while making the clock frozen.
 */
export async function freezeClockAndCloseParticipation(
  client: PoolClient,
  matchId: string,
  actor: AdminActor,
  reason: string,
): Promise<{ elapsedTotalMs: number | null; closedIntervals: number }> {
  const clock = (await client.query<ClockRow>(
    "SELECT session_id,client_id,owner_subject,period_index,elapsed_period_ms,elapsed_total_ms,running_since_utc,running,revision FROM match_sport_clock WHERE match_id = $1 FOR UPDATE",
    [matchId],
  )).rows[0];

  let elapsedTotalMs: number | null = null;
  let revision: number | null = null;
  if (clock) {
    const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
    const delta = clock.running && clock.running_since_utc
      ? Math.max(0, now.getTime() - new Date(clock.running_since_utc).getTime()) : 0;
    const elapsedPeriodMs = millis(clock.elapsed_period_ms) + delta;
    elapsedTotalMs = millis(clock.elapsed_total_ms) + delta;
    const currentRevision = Number(clock.revision);
    revision = clock.running ? currentRevision + 1 : currentRevision;
    if (clock.running) {
      const commandId = randomUUID();
      await client.query(
        `INSERT INTO live_match_sport_clock_commands
          (command_id,receipt_id,match_id,session_id,client_id,owner_subject,expected_revision,
           kind,period_index,elapsed_period_ms,elapsed_total_ms,running,running_since_utc,reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'session_freeze',$8,$9,$10,false,NULL,$11)` ,
        [commandId, randomUUID(), matchId, clock.session_id, clock.client_id, clock.owner_subject,
          currentRevision, clock.period_index, elapsedPeriodMs, elapsedTotalMs, reason],
      );
      await client.query(
        `UPDATE match_sport_clock
         SET elapsed_period_ms=$2, elapsed_total_ms=$3, running=false, running_since_utc=NULL,
             revision=$4, last_command_id=$5, updated_at=clock_timestamp()
         WHERE match_id=$1`,
        [matchId, elapsedPeriodMs, elapsedTotalMs, revision, commandId],
      );
    }
  }

  const closed = await client.query(
    `UPDATE match_participation_intervals
     SET exited_at_total_ms=COALESCE($2, entered_at_total_ms),
         end_clock_revision=COALESCE($3, start_clock_revision),
         updated_at=clock_timestamp()
     WHERE match_id=$1 AND exited_at_total_ms IS NULL`,
    [matchId, elapsedTotalMs, revision],
  );
  await client.query(
    `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
     VALUES ($1,'match_participation',$2,'close','admin_entry',$3,$4,$5::jsonb,clock_timestamp())`,
    [randomUUID(), matchId, actor.subject, reason, JSON.stringify({
      elapsedTotalMs: { before: elapsedTotalMs === null ? null : null, after: elapsedTotalMs },
      closedIntervals: { before: null, after: closed.rowCount },
    })],
  );
  return { elapsedTotalMs, closedIntervals: closed.rowCount ?? 0 };
}
interface ParticipationEntryRow extends QueryResultRow {
  subject_id: string; player_id: string | null; display_name: string;
  extra_first_name: string | null; extra_last_name: string | null;
  present: boolean; starter: boolean;
}
interface IntervalRow extends QueryResultRow {
  lineup_subject_id: string; entered_at_total_ms: string | number; exited_at_total_ms: string | number | null;
}
interface FactRow extends QueryResultRow {
  lineup_subject_id: string; status: MatchParticipationStatus; minutes_override_ms: string | number | null;
  reason: string; revision: string | number; updated_at: Date | string;
}

const MS_CONFIRM_THRESHOLD = 1000;

/**
 * A2.4 D5 read model. The current lineup revision defines who can be reported;
 * intervals provide measured time, explicit admin facts override the derived
 * status until revoked, and an open interval is only ever a projection.
 */
export async function readMatchParticipation(
  client: PoolClient,
  matchId: string,
): Promise<MatchParticipationDto> {
  const match = (await client.query("SELECT id FROM matches WHERE id = $1", [matchId])).rowCount;
  if (match === 0) throw new DomainError(404, "match_not_found");

  const entries = (await client.query<ParticipationEntryRow>(
    `SELECT e.subject_id, e.player_id, e.present, e.starter,
            mls.extra_first_name, mls.extra_last_name,
            COALESCE(p.display_name,
                     NULLIF(btrim(concat_ws(' ', mls.extra_first_name, mls.extra_last_name)), ''),
                     'Giocatore') AS display_name
     FROM match_lineups ml
     JOIN match_lineup_entries e ON e.lineup_id = ml.id
     JOIN match_lineup_subjects mls ON mls.id = e.subject_id AND mls.match_id = ml.match_id
     LEFT JOIN players p ON p.id = e.player_id
     WHERE ml.match_id = $1
       AND ml.revision = (SELECT max(revision) FROM match_lineups WHERE match_id = $1)
     ORDER BY e.sort_order, e.subject_id`,
    [matchId],
  )).rows;
  const intervals = (await client.query<IntervalRow>(
    `SELECT lineup_subject_id, entered_at_total_ms, exited_at_total_ms
     FROM match_participation_intervals WHERE match_id = $1 ORDER BY entered_at_total_ms, id`,
    [matchId],
  )).rows;
  const facts = (await client.query<FactRow>(
    `SELECT lineup_subject_id, status, minutes_override_ms, reason, revision, updated_at
     FROM match_participation_facts WHERE match_id = $1`,
    [matchId],
  )).rows;
  const clock = (await client.query<ClockRow>(
    "SELECT session_id, client_id, owner_subject, period_index, elapsed_period_ms, elapsed_total_ms, running_since_utc, running, revision FROM match_sport_clock WHERE match_id = $1",
    [matchId],
  )).rows[0];
  const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
  const clockDelta = clock?.running && clock.running_since_utc
    ? Math.max(0, now.getTime() - new Date(clock.running_since_utc).getTime()) : 0;
  const currentTotal = clock ? millis(clock.elapsed_total_ms) + clockDelta : null;

  const intervalsBySubject = new Map<string, IntervalRow[]>();
  for (const interval of intervals) {
    const list = intervalsBySubject.get(interval.lineup_subject_id) ?? [];
    list.push(interval);
    intervalsBySubject.set(interval.lineup_subject_id, list);
  }
  const factBySubject = new Map(facts.map((fact) => [fact.lineup_subject_id, fact]));

  const participants: MatchParticipationEntryDto[] = entries.map((entry) => {
    const own = intervalsBySubject.get(entry.subject_id) ?? [];
    const closedMs = own
      .filter((interval) => interval.exited_at_total_ms !== null)
      .reduce((sum, interval) => sum + Math.max(0, millis(interval.exited_at_total_ms!) - millis(interval.entered_at_total_ms)), 0);
    const open = own.find((interval) => interval.exited_at_total_ms === null) ?? null;
    const projectedOpenMs = open && currentTotal !== null
      ? Math.max(0, currentTotal - millis(open.entered_at_total_ms)) : 0;
    const liveProjectedMs = own.length === 0 ? null : closedMs + projectedOpenMs;
    const fact = factBySubject.get(entry.subject_id) ?? null;

    let status: MatchParticipationStatus;
    let minutesPlayedMs: number | null;
    let minutesPrecision: MatchParticipationPrecision;

    if (fact) {
      status = fact.status;
      if (fact.minutes_override_ms !== null) {
        minutesPlayedMs = millis(fact.minutes_override_ms);
        minutesPrecision = "known";
      } else if (status === "confirmed") {
        minutesPlayedMs = closedMs > 0 ? closedMs : null;
        minutesPrecision = closedMs > 0 ? (open ? "partial" : "known") : "unknown";
      } else if (status === "excluded") {
        minutesPlayedMs = 0;
        minutesPrecision = "known";
      } else {
        minutesPlayedMs = null;
        minutesPrecision = "unknown";
      }
    } else if ((liveProjectedMs ?? 0) >= MS_CONFIRM_THRESHOLD) {
      status = "confirmed";
      minutesPlayedMs = closedMs > 0 ? closedMs : null;
      minutesPrecision = open ? (clock?.running ? "provisional" : "partial") : "known";
    } else if (clock && liveProjectedMs === null) {
      status = "excluded";
      minutesPlayedMs = 0;
      minutesPrecision = "known";
    } else {
      status = "unknown";
      minutesPlayedMs = closedMs > 0 ? closedMs : null;
      minutesPrecision = closedMs > 0 ? "known" : "unknown";
    }

    return {
      subjectId: entry.subject_id,
      playerId: entry.player_id,
      displayName: entry.display_name,
      extra: entry.extra_first_name === null && entry.extra_last_name === null
        ? null : { firstName: entry.extra_first_name ?? "", lastName: entry.extra_last_name ?? "" },
      present: entry.present,
      starter: entry.starter,
      status,
      minutesPlayedMs,
      liveProjectedMs,
      minutesPrecision,
      onPitch: open !== null,
      adminFact: fact === null ? null : {
        status: fact.status,
        minutesOverrideMs: fact.minutes_override_ms === null ? null : millis(fact.minutes_override_ms),
        reason: fact.reason,
        revision: Number(fact.revision),
        updatedAt: isoDateTime(fact.updated_at),
      },
    };
  });

  return {
    matchId,
    started: clock !== undefined,
    clockRevision: clock ? Number(clock.revision) : null,
    elapsedTotalMs: currentTotal,
    entries: participants,
  };
}

async function assertParticipationSubject(client: PoolClient, matchId: string, subjectId: string): Promise<void> {
  const row = (await client.query(
    `SELECT 1 FROM match_lineups ml JOIN match_lineup_entries e ON e.lineup_id = ml.id
     WHERE ml.match_id = $1
       AND ml.revision = (SELECT max(revision) FROM match_lineups WHERE match_id = $1)
       AND e.subject_id = $2`,
    [matchId, subjectId],
  )).rowCount;
  if (row === 0) throw new DomainError(404, "lineup_subject_not_found");
}

/**
 * A2.4 explicit manual participation assertion. Admin facts prevail over the
 * LIVE derivation until revoked; each write increments the fact revision and is
 * audited in the same transaction.
 */
export async function upsertMatchParticipationFact(
  client: PoolClient,
  matchId: string,
  subjectId: string,
  input: MatchParticipationFactUpsertRequest,
  actor: AdminActor,
): Promise<void> {
  await assertParticipationSubject(client, matchId, subjectId);
  const existing = (await client.query<FactRow>(
    "SELECT lineup_subject_id, status, minutes_override_ms, reason, revision, updated_at FROM match_participation_facts WHERE match_id = $1 AND lineup_subject_id = $2 FOR UPDATE",
    [matchId, subjectId],
  )).rows[0];
  const minutes = input.minutesOverrideMs ?? null;
  const revision = existing ? Number(existing.revision) + 1 : 1;
  await client.query(
    `INSERT INTO match_participation_facts
       (match_id, lineup_subject_id, status, minutes_override_ms, reason, actor_subject, revision, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp())
     ON CONFLICT (match_id, lineup_subject_id) DO UPDATE SET
       status = EXCLUDED.status, minutes_override_ms = EXCLUDED.minutes_override_ms,
       reason = EXCLUDED.reason, actor_subject = EXCLUDED.actor_subject,
       revision = EXCLUDED.revision, updated_at = clock_timestamp()`,
    [matchId, subjectId, input.status, minutes, input.reason, actor.subject, revision],
  );
  await client.query(
    `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
     VALUES ($1,'match_participation_fact',$2,$3,'admin_entry',$4,$5,$6::jsonb,clock_timestamp())`,
    [randomUUID(), `${matchId}:${subjectId}`, existing ? "update" : "create", actor.subject, input.reason,
      JSON.stringify({
        status: { before: existing?.status ?? null, after: input.status },
        minutesOverrideMs: {
          before: existing?.minutes_override_ms === null || existing?.minutes_override_ms === undefined
            ? null : millis(existing.minutes_override_ms),
          after: minutes,
        },
        revision: { before: existing ? Number(existing.revision) : null, after: revision },
      })],
  );
}

export async function clearMatchParticipationFact(
  client: PoolClient,
  matchId: string,
  subjectId: string,
  reason: string,
  actor: AdminActor,
): Promise<void> {
  const existing = (await client.query<FactRow>(
    "SELECT lineup_subject_id, status, minutes_override_ms, reason, revision, updated_at FROM match_participation_facts WHERE match_id = $1 AND lineup_subject_id = $2 FOR UPDATE",
    [matchId, subjectId],
  )).rows[0];
  if (!existing) throw new DomainError(404, "match_participation_fact_not_found");
  await client.query(
    "DELETE FROM match_participation_facts WHERE match_id = $1 AND lineup_subject_id = $2",
    [matchId, subjectId],
  );
  await client.query(
    `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
     VALUES ($1,'match_participation_fact',$2,'delete','admin_entry',$3,$4,$5::jsonb,clock_timestamp())`,
    [randomUUID(), `${matchId}:${subjectId}`, actor.subject, reason, JSON.stringify({
      status: { before: existing.status, after: null },
      revision: { before: Number(existing.revision), after: null },
    })],
  );
}
