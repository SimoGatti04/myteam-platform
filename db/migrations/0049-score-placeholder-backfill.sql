-- Backfill unattributed team goals for results that predate the placeholder
-- feature. The score stays authoritative; only the missing breakdown is added.

WITH existing_team_goals AS (
  SELECT match_id, count(*)::int AS goal_count
  FROM match_events
  WHERE kind = 'goal' AND team_side = 'team' AND retired_at IS NULL
  GROUP BY match_id
)
INSERT INTO match_events
  (id, match_id, kind, team_side, credited_side, subtype, period, minute,
   player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
   out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
SELECT gen_random_uuid(), r.match_id, 'goal', 'team', 'team', NULL, NULL, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       'score-placeholder:' || gen_random_uuid(), 'score_placeholder', 'score-backfill'
FROM match_results r
LEFT JOIN existing_team_goals e ON e.match_id = r.match_id
CROSS JOIN LATERAL generate_series(
  1,
  GREATEST(0, COALESCE(r.team_score, 0) - COALESCE(e.goal_count, 0))
) AS missing_goal;
