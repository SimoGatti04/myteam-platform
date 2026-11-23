-- W11: stable player names, one current membership per season, and revisioned
-- lineup subjects shared by all revisions for a match.

ALTER TABLE players
  ADD COLUMN first_name varchar(120),
  ADD COLUMN last_name varchar(120),
  ADD CONSTRAINT players_structured_name_pair CHECK (
    (first_name IS NULL AND last_name IS NULL)
    OR (first_name IS NOT NULL AND last_name IS NOT NULL
        AND length(btrim(first_name)) > 0 AND length(btrim(last_name)) > 0)
  );

-- Legacy memberships may contain closed historical intervals. New W11 roster
-- operations create at most one open membership for a player and season.
CREATE UNIQUE INDEX season_roster_memberships_current_unique
  ON season_roster_memberships (season_id, player_id)
  WHERE active_until IS NULL;

CREATE TABLE season_roster_initializations (
  season_id uuid PRIMARY KEY REFERENCES seasons(id) ON DELETE RESTRICT,
  mode varchar(24) NOT NULL,
  source_season_id uuid REFERENCES seasons(id) ON DELETE RESTRICT,
  selected_player_ids uuid[] NOT NULL DEFAULT '{}',
  initialized_by text NOT NULL,
  initialized_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT season_roster_initialization_mode_valid CHECK (
    (mode = 'empty' AND source_season_id IS NULL AND cardinality(selected_player_ids) = 0)
    OR (mode = 'select_previous' AND source_season_id IS NOT NULL AND cardinality(selected_player_ids) > 0)
  ),
  CONSTRAINT season_roster_initialization_not_self CHECK (
    source_season_id IS NULL OR source_season_id <> season_id
  )
);

CREATE TABLE match_lineup_subjects (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  player_id uuid REFERENCES players(id) ON DELETE RESTRICT,
  extra_first_name varchar(120),
  extra_last_name varchar(120),
  suggested_jersey_number smallint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT match_lineup_subject_identity_valid CHECK (
    (player_id IS NOT NULL AND extra_first_name IS NULL AND extra_last_name IS NULL)
    OR (player_id IS NULL AND extra_first_name IS NOT NULL AND extra_last_name IS NOT NULL
        AND length(btrim(extra_first_name)) > 0 AND length(btrim(extra_last_name)) > 0)
  ),
  CONSTRAINT match_lineup_subject_suggested_jersey_valid CHECK (
    suggested_jersey_number IS NULL OR suggested_jersey_number BETWEEN 0 AND 99
  ),
  CONSTRAINT match_lineup_subject_match_id_unique UNIQUE (match_id, id)
);

CREATE UNIQUE INDEX match_lineup_subjects_player_unique
  ON match_lineup_subjects (match_id, player_id)
  WHERE player_id IS NOT NULL;

-- Backfill one stable subject per match/player, shared by every old lineup
-- revision. No player identity or revision is replaced or discarded.
INSERT INTO match_lineup_subjects (id, match_id, player_id)
SELECT gen_random_uuid(), legacy.match_id, legacy.player_id
FROM (
  SELECT DISTINCT match_id, player_id
  FROM match_lineup_entries
) legacy;

ALTER TABLE match_lineup_entries
  ADD COLUMN subject_id uuid,
  ADD COLUMN present boolean NOT NULL DEFAULT true,
  ADD COLUMN starter boolean NOT NULL DEFAULT false,
  ADD COLUMN jersey_number smallint;

UPDATE match_lineup_entries entry
SET subject_id = subject.id
FROM match_lineup_subjects subject
WHERE subject.match_id = entry.match_id
  AND subject.player_id = entry.player_id;

-- Preserve a historical jersey as a suggestion only. Duplicate numbers in a
-- match are left unresolved rather than silently assigned or renumbered.
WITH roster_choice AS (
  SELECT DISTINCT ON (membership.season_id, membership.player_id)
         membership.season_id, membership.player_id, membership.jersey_number
  FROM season_roster_memberships membership
  ORDER BY membership.season_id, membership.player_id,
           membership.active_until NULLS FIRST, membership.active_from DESC, membership.id
)
UPDATE match_lineup_subjects subject
SET suggested_jersey_number = roster_choice.jersey_number
FROM matches match
JOIN roster_choice ON roster_choice.season_id = match.season_id
WHERE subject.match_id = match.id
  AND subject.player_id = roster_choice.player_id;

WITH candidate_numbers AS (
  SELECT entry.lineup_id, entry.subject_id, subject.suggested_jersey_number AS jersey_number
  FROM match_lineup_entries entry
  JOIN match_lineup_subjects subject
    ON subject.match_id = entry.match_id AND subject.id = entry.subject_id
  WHERE subject.suggested_jersey_number IS NOT NULL
), unique_numbers AS (
  SELECT lineup_id, jersey_number
  FROM candidate_numbers
  GROUP BY lineup_id, jersey_number
  HAVING count(*) = 1
)
UPDATE match_lineup_entries entry
SET jersey_number = candidate.jersey_number
FROM candidate_numbers candidate
JOIN unique_numbers unique_number
  ON unique_number.lineup_id = candidate.lineup_id
 AND unique_number.jersey_number = candidate.jersey_number
WHERE entry.lineup_id = candidate.lineup_id
  AND entry.subject_id = candidate.subject_id;

ALTER TABLE match_lineup_entries
  DROP CONSTRAINT match_lineup_entries_pkey,
  ALTER COLUMN player_id DROP NOT NULL,
  ALTER COLUMN subject_id SET NOT NULL,
  ADD CONSTRAINT match_lineup_entries_starter_present CHECK (NOT starter OR present),
  ADD CONSTRAINT match_lineup_entries_jersey_valid CHECK (
    jersey_number IS NULL OR jersey_number BETWEEN 0 AND 99
  ),
  ADD CONSTRAINT match_lineup_entries_subject_fk
    FOREIGN KEY (match_id, subject_id)
    REFERENCES match_lineup_subjects (match_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT match_lineup_entries_revision_subject_pk PRIMARY KEY (lineup_id, subject_id);

CREATE UNIQUE INDEX match_lineup_entries_jersey_unique
  ON match_lineup_entries (lineup_id, jersey_number)
  WHERE jersey_number IS NOT NULL;

CREATE INDEX match_lineup_subjects_player_match_idx
  ON match_lineup_subjects (player_id, match_id)
  WHERE player_id IS NOT NULL;
