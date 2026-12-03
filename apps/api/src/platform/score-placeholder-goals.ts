import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

type CreditedSide = "team" | "opponent";

/**
 * Keep unattributed goal events aligned with both sides of the persisted result.
 * Detailed goals consume the score for their credited side, including own goals.
 * Placeholders count for the team but never for an individual player.
 *
 * The caller owns the transaction and the match lock.
 */
export async function syncScorePlaceholderGoals(
  client: PoolClient,
  matchId: string,
  actorSubject: string,
): Promise<{ inserted: number; retired: number }> {
  const result = await client.query<{
    team_score: number | null;
    opponent_score: number | null;
  }>(
    "SELECT team_score, opponent_score FROM match_results WHERE match_id = $1",
    [matchId],
  );
  const score = result.rows[0];
  if (!score || score.team_score === null || score.opponent_score === null) {
    return { inserted: 0, retired: 0 };
  }

  const events = await client.query<{
    id: string;
    source_kind: string;
    credited_side: CreditedSide;
    period: number | null;
    minute: number | null;
  }>(
    `SELECT id, source_kind, credited_side, period, minute
     FROM match_events
     WHERE match_id = $1 AND kind = 'goal' AND retired_at IS NULL
     ORDER BY credited_side, (source_kind = 'score_placeholder') DESC,
              (period IS NOT NULL OR minute IS NOT NULL) DESC, created_at, id`,
    [matchId],
  );

  let inserted = 0;
  let retired = 0;
  for (const [side, sideScore] of [
    ["team", score.team_score],
    ["opponent", score.opponent_score],
  ] as const) {
    const sideEvents = events.rows.filter((event) => event.credited_side === side);
    const placeholders = sideEvents.filter((event) => event.source_kind === "score_placeholder");
    const detailedGoals = sideEvents.length - placeholders.length;
    const desired = Math.max(0, sideScore - detailedGoals);

    if (placeholders.length > desired) {
      const excess = placeholders.slice(desired).map((event) => event.id);
      await client.query(
        `UPDATE match_events
         SET retired_at = now(), retired_by = $2,
             retired_reason = 'score_placeholder_reconciled', updated_at = now()
         WHERE id = ANY($1::uuid[]) AND retired_at IS NULL`,
        [excess, actorSubject],
      );
      retired += excess.length;
      continue;
    }

    for (let index = placeholders.length; index < desired; index += 1) {
      await client.query(
        `INSERT INTO match_events
          (id, match_id, kind, team_side, credited_side, subtype, period, minute,
           player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
           out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
         VALUES ($1, $2, 'goal', $3, $3, NULL, NULL, NULL,
                 NULL, NULL, NULL, NULL, NULL, NULL, NULL, $4, 'score_placeholder', $5)`,
        [randomUUID(), matchId, side, `score-placeholder:${randomUUID()}`, actorSubject],
      );
      inserted += 1;
    }
  }
  return { inserted, retired };
}
