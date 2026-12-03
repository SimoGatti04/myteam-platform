BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM match_events
    WHERE kind = 'goal'
      AND subtype = 'penalty'
      AND (assist_player_id IS NOT NULL OR assist_subject_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Cannot enforce penalty-without-assist: existing penalty events have assist assignments';
  END IF;
END;
$$;

ALTER TABLE match_events
  DROP CONSTRAINT match_events_assist_requires_team_goal,
  DROP CONSTRAINT match_events_own_goal_side_valid,
  ADD CONSTRAINT match_events_assist_requires_team_goal CHECK (
    (assist_player_id IS NULL AND assist_subject_id IS NULL)
    OR (
      kind = 'goal'
      AND credited_side = 'team'
      AND subtype IS DISTINCT FROM 'own_goal'
      AND subtype IS DISTINCT FROM 'penalty'
    )
  ),
  ADD CONSTRAINT match_events_own_goal_side_valid CHECK (
    subtype IS DISTINCT FROM 'own_goal' OR team_side <> credited_side
  );

COMMIT;
