-- A2: stable lineup subjects and configurable event timing.
-- Preserve all legacy player/side/time values; new subject references are
-- additive so old event rows remain readable during client migration.

ALTER TABLE match_events
  ADD COLUMN credited_side varchar(10),
  ADD COLUMN subtype varchar(16),
  ADD COLUMN subject_id uuid,
  ADD COLUMN scorer_subject_id uuid,
  ADD COLUMN assist_subject_id uuid,
  ADD COLUMN out_subject_id uuid,
  ADD COLUMN in_subject_id uuid;

UPDATE match_events
SET credited_side = team_side;

CREATE FUNCTION sync_match_event_credited_side_legacy() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credited_side IS NULL THEN
    NEW.credited_side := NEW.team_side;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER match_events_credited_side_legacy_trigger
BEFORE INSERT OR UPDATE OF team_side, credited_side ON match_events
FOR EACH ROW EXECUTE FUNCTION sync_match_event_credited_side_legacy();

ALTER TABLE match_events
  ALTER COLUMN period DROP NOT NULL,
  ALTER COLUMN period TYPE integer USING period::integer,
  ALTER COLUMN minute DROP NOT NULL,
  ALTER COLUMN minute TYPE integer USING minute::integer,
  ALTER COLUMN credited_side SET NOT NULL,
  DROP CONSTRAINT match_events_period_valid,
  DROP CONSTRAINT match_events_minute_valid,
  DROP CONSTRAINT match_events_team_event_has_player,
  DROP CONSTRAINT match_events_assist_is_team_goal,
  DROP CONSTRAINT match_events_assist_differs_from_scorer,
  DROP CONSTRAINT match_events_kind_valid,
  ADD CONSTRAINT match_events_period_valid CHECK (period IS NULL OR period > 0),
  ADD CONSTRAINT match_events_minute_valid CHECK (minute IS NULL OR minute >= 0),
  ADD CONSTRAINT match_events_credited_side_valid CHECK (credited_side IN ('team', 'opponent')),
  ADD CONSTRAINT match_events_kind_valid CHECK (kind IN ('goal', 'yellow_card', 'red_card', 'substitution')),
  ADD CONSTRAINT match_events_subtype_valid CHECK (
    (kind = 'goal' AND (subtype IS NULL OR subtype IN ('regular', 'penalty', 'own_goal')))
    OR (kind <> 'goal' AND subtype IS NULL)
  ),
  ADD CONSTRAINT match_events_subject_roles_valid CHECK (
    (kind = 'goal' AND subject_id IS NULL AND out_subject_id IS NULL AND in_subject_id IS NULL)
    OR (kind IN ('yellow_card', 'red_card') AND scorer_subject_id IS NULL AND assist_subject_id IS NULL
        AND out_subject_id IS NULL AND in_subject_id IS NULL)
    OR (kind = 'substitution' AND subject_id IS NULL AND scorer_subject_id IS NULL AND assist_subject_id IS NULL
        AND out_subject_id IS NOT NULL AND in_subject_id IS NOT NULL AND out_subject_id <> in_subject_id)
  ),
  ADD CONSTRAINT match_events_assist_requires_team_goal CHECK (
    assist_subject_id IS NULL OR (kind = 'goal' AND credited_side = 'team' AND subtype IS DISTINCT FROM 'own_goal')
  ),
  ADD CONSTRAINT match_events_own_goal_side_valid CHECK (
    subtype IS DISTINCT FROM 'own_goal' OR credited_side = 'opponent'
  ),
  ADD CONSTRAINT match_events_legacy_scorer_shape_valid CHECK (
    player_id IS NULL OR (kind = 'goal' AND (credited_side = 'team' OR subtype = 'own_goal'))
    OR (kind IN ('yellow_card', 'red_card') AND credited_side = 'team')
  );

ALTER TABLE match_events
  ADD CONSTRAINT match_events_subject_fk
    FOREIGN KEY (match_id, subject_id) REFERENCES match_lineup_subjects(match_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT match_events_scorer_subject_fk
    FOREIGN KEY (match_id, scorer_subject_id) REFERENCES match_lineup_subjects(match_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT match_events_assist_subject_fk
    FOREIGN KEY (match_id, assist_subject_id) REFERENCES match_lineup_subjects(match_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT match_events_out_subject_fk
    FOREIGN KEY (match_id, out_subject_id) REFERENCES match_lineup_subjects(match_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT match_events_in_subject_fk
    FOREIGN KEY (match_id, in_subject_id) REFERENCES match_lineup_subjects(match_id, id) ON DELETE RESTRICT;

-- Resolve legacy player references only where the stable match subject exists.
-- Unmappable rows keep their original player_id and are never reassigned by name.
UPDATE match_events event
SET scorer_subject_id = subject.id
FROM match_lineup_subjects subject
WHERE event.kind = 'goal'
  AND event.player_id = subject.player_id
  AND event.match_id = subject.match_id;

UPDATE match_events event
SET subject_id = subject.id
FROM match_lineup_subjects subject
WHERE event.kind IN ('yellow_card', 'red_card')
  AND event.player_id = subject.player_id
  AND event.match_id = subject.match_id;

UPDATE match_events event
SET assist_subject_id = subject.id
FROM match_lineup_subjects subject
WHERE event.kind = 'goal'
  AND event.assist_player_id = subject.player_id
  AND event.match_id = subject.match_id;
