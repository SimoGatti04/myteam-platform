import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

/**
 * Keep the number of team-side goal events aligned with the persisted result.
 *
 * A confirmed score is authoritative even when the provider does not expose
 * scorers. Missing goals are represented by unattributed `score_placeholder`
 * events: they count for the team, but not for any player. When a detailed
 * goal or a provider event arrives, excess placeholders are retired. When a
 * detailed event is removed, the missing goal is represented again.
 *
 * The caller owns the transaction and the match lock.
 */
export async function syncScorePlaceholderGoals(
  client: PoolClient,
  matchId: string,
  actorSubject: string,
): Promise<{ inserted: number; retired: number }> {
  const result = await client.query<{ team_score: number | null }>(
    "SELECT team_score FROM match_results WHERE match_id = $1",
    [matchId],
  );
  const teamScore = result.rows[0]?.team_score ?? null;
  if (teamScore === null) return { inserted: 0, retired: 0 };

  const events = await client.query<{ id: string; source_kind: string }>(
    `SELECT id, source_kind
     FROM match_events
     WHERE match_id = $1 AND kind = 'goal' AND team_side = 'team' AND retired_at IS NULL
     ORDER BY (source_kind = 'score_placeholder') DESC, created_at, id`,
    [matchId],
  );
  const placeholders = events.rows.filter((event) => event.source_kind === "score_placeholder");
  const detailed = events.rows.length - placeholders.length;
  const desired = Math.max(0, teamScore - detailed);

  if (placeholders.length > desired) {
    const excess = placeholders.slice(desired).map((event) => event.id);
    if (excess.length > 0) {
      await client.query(
        `UPDATE match_events
         SET retired_at = now(), retired_by = $2,
             retired_reason = 'score_placeholder_reconciled', updated_at = now()
         WHERE id = ANY($1::uuid[]) AND retired_at IS NULL`,
        [excess, actorSubject],
      );
    }
    return { inserted: 0, retired: excess.length };
  }

  let inserted = 0;
  for (let index = placeholders.length; index < desired; index += 1) {
    await client.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute,
         player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
         out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
       VALUES ($1, $2, 'goal', 'team', 'team', NULL, NULL, NULL,
               NULL, NULL, NULL, NULL, NULL, NULL, NULL, $3, 'score_placeholder', $4)`,
      [randomUUID(), matchId, `score-placeholder:${randomUUID()}`, actorSubject],
    );
    inserted += 1;
  }
  return { inserted, retired: 0 };
}
