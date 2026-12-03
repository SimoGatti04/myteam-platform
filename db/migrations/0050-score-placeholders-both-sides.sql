-- Keep both sides' unattributed goal events aligned with the authoritative score.
-- Reconcile existing placeholders first because earlier versions counted by
-- team_side instead of credited_side (notably for own goals).

WITH result_sides AS (
  SELECT match_id, 'team'::varchar(10) AS credited_side, team_score AS score
  FROM match_results WHERE team_score IS NOT NULL
  UNION ALL
  SELECT match_id, 'opponent'::varchar(10), opponent_score
  FROM match_results WHERE opponent_score IS NOT NULL
), detailed_goals AS (
  SELECT match_id, credited_side, count(*)::int AS goal_count
  FROM match_events
  WHERE kind = 'goal' AND source_kind <> 'score_placeholder' AND retired_at IS NULL
  GROUP BY match_id, credited_side
), desired_placeholders AS (
  SELECT side.match_id, side.credited_side,
         GREATEST(side.score - COALESCE(detailed.goal_count, 0), 0) AS goal_count
  FROM result_sides side
  LEFT JOIN detailed_goals detailed USING (match_id, credited_side)
), ranked_placeholders AS (
  SELECT event.id,
         row_number() OVER (
           PARTITION BY event.match_id, event.credited_side
           ORDER BY event.created_at, event.id
         ) AS position,
         desired.goal_count
  FROM match_events event
  JOIN desired_placeholders desired
    ON desired.match_id = event.match_id
   AND desired.credited_side = event.credited_side
  WHERE event.kind = 'goal'
    AND event.source_kind = 'score_placeholder'
    AND event.retired_at IS NULL
)
UPDATE match_events event
SET retired_at = now(),
    retired_by = 'score-backfill-0050',
    retired_reason = 'score_placeholder_reconciled',
    updated_at = now()
FROM ranked_placeholders placeholder
WHERE event.id = placeholder.id
  AND placeholder.position > placeholder.goal_count;

WITH result_sides AS (
  SELECT match_id, 'team'::varchar(10) AS credited_side, team_score AS score
  FROM match_results WHERE team_score IS NOT NULL
  UNION ALL
  SELECT match_id, 'opponent'::varchar(10), opponent_score
  FROM match_results WHERE opponent_score IS NOT NULL
), detailed_goals AS (
  SELECT match_id, credited_side, count(*)::int AS goal_count
  FROM match_events
  WHERE kind = 'goal' AND source_kind <> 'score_placeholder' AND retired_at IS NULL
  GROUP BY match_id, credited_side
), desired_placeholders AS (
  SELECT side.match_id, side.credited_side,
         GREATEST(side.score - COALESCE(detailed.goal_count, 0), 0) AS goal_count
  FROM result_sides side
  LEFT JOIN detailed_goals detailed USING (match_id, credited_side)
), current_placeholders AS (
  SELECT match_id, credited_side, count(*)::int AS goal_count
  FROM match_events
  WHERE kind = 'goal' AND source_kind = 'score_placeholder' AND retired_at IS NULL
  GROUP BY match_id, credited_side
)
INSERT INTO match_events
  (id, match_id, kind, team_side, credited_side, subtype, period, minute,
   player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
   out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
SELECT gen_random_uuid(), desired.match_id, 'goal', desired.credited_side,
       desired.credited_side, NULL, NULL, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       'score-placeholder:' || gen_random_uuid(), 'score_placeholder', 'score-backfill-0050'
FROM desired_placeholders desired
LEFT JOIN current_placeholders current USING (match_id, credited_side)
CROSS JOIN LATERAL generate_series(
  1,
  GREATEST(desired.goal_count - COALESCE(current.goal_count, 0), 0)
) AS missing_goal;
