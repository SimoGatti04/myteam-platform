import type { PoolClient } from "pg";
import type { PollKind } from "@myteam/contracts";
import { DomainError } from "./errors.js";

export interface PollEligibilityContext {
  kind: PollKind;
  match_id: string | null;
  period_start: string | null;
  period_end: string | null;
}

export interface PollEligibilitySuggestions {
  /** Players whose confirmed participation is proven by the D5 evidence. */
  playerIds: Set<string>;
  /** Present when sport-start evidence is missing for part of the scope. */
  warning: "participation_data_incomplete" | null;
}

/**
 * A2.4/A3: candidate players are those with a confirmed presence in the scope.
 *
 * Presence is proven by a durable participation interval of at least one
 * second, or by an explicit admin confirmation, and is revoked by an admin
 * exclusion/unknown fact. Event rows are no longer the primary evidence: a
 * goal proves the player entered the pitch only when no interval evidence
 * exists yet (backwards compatibility with pre-D5 data).
 */
export async function confirmedPlayerIds(
  client: Pick<PoolClient, "query">,
  matchIds: readonly string[],
): Promise<Set<string>> {
  if (matchIds.length === 0) return new Set();
  const rows = (await client.query<{ player_id: string }>(
    `WITH subject_evidence AS (
       SELECT mls.match_id, mls.id AS subject_id, mls.player_id,
              COALESCE(SUM(CASE WHEN i.exited_at_total_ms IS NOT NULL
                                THEN i.exited_at_total_ms - i.entered_at_total_ms ELSE 0 END), 0) AS closed_ms,
              COUNT(i.id) AS interval_count
       FROM match_lineup_subjects mls
       LEFT JOIN match_participation_intervals i
         ON i.match_id = mls.match_id AND i.lineup_subject_id = mls.id
       WHERE mls.match_id = ANY($1::uuid[]) AND mls.player_id IS NOT NULL
       GROUP BY mls.match_id, mls.id, mls.player_id
     )
     SELECT DISTINCT evidence.player_id
     FROM subject_evidence evidence
     LEFT JOIN match_participation_facts fact
       ON fact.match_id = evidence.match_id AND fact.lineup_subject_id = evidence.subject_id
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS event_count
       FROM match_events e
       WHERE e.match_id = evidence.match_id AND e.retired_at IS NULL AND e.team_side = 'team' AND e.player_id = evidence.player_id
     ) events ON true
     WHERE
       (fact.status = 'confirmed')
       OR (fact.status IS NULL AND evidence.closed_ms >= 1000)
       OR (fact.status IS NULL AND evidence.interval_count = 0 AND events.event_count > 0)
     ORDER BY evidence.player_id`,
    [matchIds],
  )).rows;
  return new Set(rows.map((row) => row.player_id));
}

export async function eligiblePollCandidateIds(
  client: Pick<PoolClient, "query">,
  poll: PollEligibilityContext,
): Promise<PollEligibilitySuggestions> {
  if (poll.kind === "generic") return { playerIds: new Set(), warning: null };

  if (poll.kind === "potm") {
    if (!poll.match_id) throw new DomainError(409, "poll_potm_match_not_eligible");
    const match = (
      await client.query<{ id: string; started: boolean }>(
        `SELECT m.id,
                EXISTS (SELECT 1 FROM match_sport_clock c WHERE c.match_id = m.id) AS started
         FROM matches m
         WHERE m.id = $1 AND m.archived_at IS NULL
         FOR SHARE OF m`,
        [poll.match_id],
      )
    ).rows[0];
    if (!match) throw new DomainError(409, "poll_potm_match_not_eligible");

    const playerIds = await confirmedPlayerIds(client, [poll.match_id]);
    return {
      playerIds,
      warning: match.started ? null : "participation_data_incomplete",
    };
  }

  if (!poll.period_start || !poll.period_end) {
    throw new DomainError(409, "poll_month_period_invalid");
  }

  const matches = (
    await client.query<{ id: string; started: boolean }>(
      `SELECT m.id, EXISTS (SELECT 1 FROM match_sport_clock c WHERE c.match_id = m.id) AS started
       FROM matches m
       WHERE m.archived_at IS NULL AND m.status = 'completed' AND m.played_on BETWEEN $1::date AND $2::date
       ORDER BY m.id`,
      [poll.period_start, poll.period_end],
    )
  ).rows;
  const playerIds = await confirmedPlayerIds(client, matches.map((row) => row.id));
  return {
    playerIds,
    warning: matches.length > 0 && matches.every((row) => row.started)
      ? null : "participation_data_incomplete",
  };
}
