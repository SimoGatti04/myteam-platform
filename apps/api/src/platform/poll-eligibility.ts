import type { PoolClient } from "pg";
import type { PollKind } from "@myteam/contracts";
import { DomainError } from "./errors.js";

export interface PollEligibilityContext {
  kind: PollKind;
  match_id: string | null;
  period_start: string | null;
  period_end: string | null;
}

/** Read the authoritative lineup-backed candidate set inside the caller's transaction. */
export async function eligiblePollCandidateIds(
  client: Pick<PoolClient, "query">,
  poll: PollEligibilityContext,
): Promise<Set<string>> {
  if (poll.kind === "generic") return new Set();

  if (poll.kind === "potm") {
    const match = (
      await client.query<{ id: string }>(
        `SELECT id FROM matches
         WHERE id = $1 AND is_official = true AND status <> 'cancelled'
         FOR SHARE`,
        [poll.match_id],
      )
    ).rows[0];
    if (!match) throw new DomainError(409, "poll_potm_match_not_eligible");

    const lineup = await client.query<{ player_id: string | null }>(
      `SELECT e.player_id
       FROM match_lineups l
       LEFT JOIN match_lineup_entries e ON e.lineup_id = l.id AND e.match_id = l.match_id
       WHERE l.match_id = $1
         AND l.revision = (SELECT MAX(latest.revision) FROM match_lineups latest WHERE latest.match_id = l.match_id)`,
      [poll.match_id],
    );
    if (lineup.rowCount === 0) throw new DomainError(409, "poll_potm_lineup_required");
    return new Set(lineup.rows.flatMap((row) => row.player_id === null ? [] : [row.player_id]));
  }

  if (!poll.period_start || !poll.period_end) {
    throw new DomainError(409, "poll_month_period_invalid");
  }

  // Eligibility follows the match's current scheduled_at, not schedule history.
  // A still-postponed match is excluded because this model cannot distinguish
  // its stale prior date from a confirmed effective reschedule. ISO dates use UTC.
  await client.query(
    `SELECT id FROM matches
     WHERE is_official = true AND status NOT IN ('cancelled', 'postponed')
       AND scheduled_at IS NOT NULL
       AND (scheduled_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
     ORDER BY id
     FOR SHARE`,
    [poll.period_start, poll.period_end],
  );
  const lineups = await client.query<{ player_id: string }>(
    `SELECT DISTINCT e.player_id
     FROM matches m
     JOIN LATERAL (
       SELECT l.id, l.revision
       FROM match_lineups l
       WHERE l.match_id = m.id
       ORDER BY l.revision DESC
       LIMIT 1
     ) latest ON true
     JOIN match_lineup_entries e ON e.match_id = m.id AND e.lineup_id = latest.id
     WHERE m.is_official = true AND m.status NOT IN ('cancelled', 'postponed')
       AND m.scheduled_at IS NOT NULL
       AND (m.scheduled_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date`,
    [poll.period_start, poll.period_end],
  );
  if (lineups.rowCount === 0) throw new DomainError(409, "poll_month_lineups_required");
  return new Set(lineups.rows.map((row) => row.player_id));
}
