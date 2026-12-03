import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

interface DueLiveSession {
  id: string;
  match_id: string;
  owner_subject: string;
  client_id: string;
  auto_close_at: Date | string;
  db_now: Date;
}

/**
 * Expires the due global LIVE session. The caller must already hold the global
 * LIVE advisory transaction lock; this function is safe to invoke from both
 * the periodic dispatcher and every ownership/write fence.
 */
export async function expireDueLiveSession(client: PoolClient): Promise<boolean> {
  const selected = await client.query<DueLiveSession>(
    `SELECT id, match_id, owner_subject, client_id, auto_close_at, clock_timestamp() AS db_now
       FROM live_sessions
      WHERE state = 'active' AND auto_close_at IS NOT NULL AND auto_close_at <= clock_timestamp()
      FOR UPDATE`,
  );
  const session = selected.rows[0];
  if (!session) return false;

  const deadline = asDate(session.auto_close_at);
  const endedAt = session.db_now;
  const clock = await client.query<{
    match_id: string;
    session_id: string;
    client_id: string;
    owner_subject: string;
    period_index: number;
    elapsed_period_ms: string | number;
    elapsed_total_ms: string | number;
    running_since_utc: Date | string | null;
    running: boolean;
    revision: string | number;
  }>("SELECT * FROM match_sport_clock WHERE match_id = $1 FOR UPDATE", [session.match_id]);
  const sportClock = clock.rows[0];
  if (sportClock?.running && sportClock.session_id === session.id && sportClock.running_since_utc) {
    const runningSince = asDate(sportClock.running_since_utc);
    const delta = Math.max(0, deadline.getTime() - runningSince.getTime());
    const elapsedPeriodMs = Number(sportClock.elapsed_period_ms) + delta;
    const elapsedTotalMs = Number(sportClock.elapsed_total_ms) + delta;
    const commandId = randomUUID();
    await client.query(
      `INSERT INTO live_match_sport_clock_commands
        (command_id, receipt_id, match_id, session_id, client_id, owner_subject, expected_revision,
         kind, period_index, elapsed_period_ms, elapsed_total_ms, running, running_since_utc, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'session_freeze',$8,$9,$10,false,NULL,'configured_session_limit')`,
      [commandId, randomUUID(), sportClock.match_id, session.id, sportClock.client_id,
        sportClock.owner_subject, Number(sportClock.revision), sportClock.period_index, elapsedPeriodMs, elapsedTotalMs],
    );
    await client.query(
      `UPDATE match_sport_clock SET elapsed_period_ms = $2, elapsed_total_ms = $3,
         running = false, running_since_utc = NULL, revision = revision + 1,
         last_command_id = $4, updated_at = $5 WHERE match_id = $1`,
      [sportClock.match_id, elapsedPeriodMs, elapsedTotalMs, commandId, deadline],
    );
  }

  const cancelled = await client.query<{ id: string }>(
    `UPDATE live_session_transfers
        SET status = 'cancelled', cancelled_at = $2, cancelled_by = 'system:live-timeout'
      WHERE session_id = $1 AND status = 'pending'
      RETURNING id`,
    [session.id, endedAt],
  );
  for (const transfer of cancelled.rows) {
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                                 actor_subject, reason, changes, recorded_at)
       VALUES ($1, 'live_session_transfer', $2, 'live_transfer_cancelled', 'admin_correction',
               'system:live-timeout', 'configured_session_limit', $3::jsonb, $4)`,
      [randomUUID(), transfer.id, JSON.stringify({ sessionId: session.id, matchId: session.match_id }), endedAt],
    );
  }

  await client.query(
    `UPDATE live_sessions
        SET state = 'terminated', ended_at = $2, ended_by = 'system:live-timeout',
            termination = 'timeout', reason = 'configured_session_limit'
      WHERE id = $1 AND state = 'active'`,
    [session.id, endedAt],
  );
  await client.query(
    `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                               actor_subject, reason, changes, recorded_at)
     VALUES ($1, 'live_session', $2, 'live_session_terminated', 'admin_correction',
             'system:live-timeout', 'configured_session_limit', $3::jsonb, $4)`,
    [randomUUID(), session.id, JSON.stringify({
      matchId: session.match_id,
      clientId: session.client_id,
      termination: 'timeout',
      autoCloseAt: deadline.toISOString(),
    }), endedAt],
  );
  return true;
}

function asDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid persisted LIVE timeout timestamp");
  return date;
}
