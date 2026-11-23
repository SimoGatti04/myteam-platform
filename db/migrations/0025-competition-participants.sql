-- W10: explicit competition participants and the managed team's identity.
-- Additive by design: legacy competitions/matches are preserved unresolved.
-- No participant is inferred from a team name, an opponent name, or a provider ID.

ALTER TABLE competitions
  ADD COLUMN season_id uuid REFERENCES seasons(id) ON DELETE RESTRICT;

-- Historical competitions are linked only when every recorded match agrees.
-- Ambiguous competitions remain unlinked for explicit administrative repair.
UPDATE competitions c
SET season_id = scoped.season_id
FROM (
  SELECT competition_id, min(season_id::text)::uuid AS season_id
  FROM matches
  WHERE competition_id IS NOT NULL
  GROUP BY competition_id
  HAVING count(DISTINCT season_id) = 1
) scoped
WHERE c.id = scoped.competition_id;

ALTER TABLE competitions
  ADD CONSTRAINT competitions_id_season_unique UNIQUE (id, season_id);

CREATE TABLE competition_participants (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  display_name varchar(120) NOT NULL,
  provider_key varchar(80),
  external_ref varchar(200),
  logo_ref text,
  source_kind varchar(24) NOT NULL DEFAULT 'admin_entry',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT competition_participants_name_nonblank CHECK (length(btrim(display_name)) > 0),
  CONSTRAINT competition_participants_provider_ref_pair CHECK (
    (provider_key IS NULL AND external_ref IS NULL)
    OR (provider_key IS NOT NULL AND external_ref IS NOT NULL)
  ),
  CONSTRAINT competition_participants_source_valid CHECK (
    source_kind IN ('admin_entry', 'external_official', 'external_unofficial')
  ),
  CONSTRAINT competition_participants_competition_id_unique UNIQUE (competition_id, id)
);

CREATE UNIQUE INDEX competition_participants_external_ref_unique
  ON competition_participants (competition_id, provider_key, external_ref)
  WHERE provider_key IS NOT NULL AND external_ref IS NOT NULL;

ALTER TABLE competitions
  ADD COLUMN our_participant_id uuid;

ALTER TABLE competitions
  ADD CONSTRAINT competitions_our_participant_same_competition_fk
    FOREIGN KEY (id, our_participant_id)
    REFERENCES competition_participants (competition_id, id)
    ON DELETE RESTRICT;

CREATE FUNCTION prevent_competition_our_participant_reassignment()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.our_participant_id IS NOT NULL
     AND NEW.our_participant_id IS DISTINCT FROM OLD.our_participant_id THEN
    RAISE EXCEPTION 'competition own participant is immutable after finalization'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER competitions_our_participant_immutable
BEFORE UPDATE OF our_participant_id ON competitions
FOR EACH ROW EXECUTE FUNCTION prevent_competition_our_participant_reassignment();

-- Legacy matches retain their opponent link; W10 matches use participant IDs.
ALTER TABLE matches ALTER COLUMN opponent_id DROP NOT NULL;

ALTER TABLE matches
  ADD COLUMN home_participant_id uuid,
  ADD COLUMN away_participant_id uuid;

ALTER TABLE matches
  ADD CONSTRAINT matches_home_participant_same_competition_fk
    FOREIGN KEY (competition_id, home_participant_id)
    REFERENCES competition_participants (competition_id, id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT matches_away_participant_same_competition_fk
    FOREIGN KEY (competition_id, away_participant_id)
    REFERENCES competition_participants (competition_id, id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT matches_participant_pair_valid CHECK (
    (home_participant_id IS NULL AND away_participant_id IS NULL)
    OR (
      competition_id IS NOT NULL
      AND home_participant_id IS NOT NULL
      AND away_participant_id IS NOT NULL
      AND home_participant_id <> away_participant_id
    )
  );

CREATE FUNCTION validate_match_competition_season()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  competition_season_id uuid;
BEGIN
  IF NEW.competition_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT season_id INTO competition_season_id
  FROM competitions WHERE id = NEW.competition_id;
  IF competition_season_id IS NOT NULL AND competition_season_id <> NEW.season_id THEN
    RAISE EXCEPTION 'match season differs from its competition season'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER matches_competition_season_consistent
BEFORE INSERT OR UPDATE ON matches
FOR EACH ROW EXECUTE FUNCTION validate_match_competition_season();

CREATE INDEX matches_home_participant_idx
  ON matches (competition_id, home_participant_id)
  WHERE home_participant_id IS NOT NULL;
CREATE INDEX matches_away_participant_idx
  ON matches (competition_id, away_participant_id)
  WHERE away_participant_id IS NOT NULL;

-- Legacy score fields are relative to the managed team/opponent and cannot be
-- interpreted as home/away for an unresolved historic match. New W10 writes
-- populate both pairs; existing rows intentionally remain NULL here.
ALTER TABLE match_results
  ALTER COLUMN team_score DROP NOT NULL,
  ALTER COLUMN opponent_score DROP NOT NULL,
  ADD COLUMN home_score smallint,
  ADD COLUMN away_score smallint,
  ADD CONSTRAINT match_results_home_score_valid
    CHECK (home_score IS NULL OR home_score BETWEEN 0 AND 99),
  ADD CONSTRAINT match_results_away_score_valid
    CHECK (away_score IS NULL OR away_score BETWEEN 0 AND 99),
  ADD CONSTRAINT match_results_home_away_pair_valid
    CHECK ((home_score IS NULL) = (away_score IS NULL)),
  ADD CONSTRAINT match_results_team_opponent_pair_valid
    CHECK ((team_score IS NULL) = (opponent_score IS NULL)),
  ADD CONSTRAINT match_results_has_a_score_pair
    CHECK (team_score IS NOT NULL OR home_score IS NOT NULL);
