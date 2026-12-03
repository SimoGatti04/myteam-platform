-- A2.3: atomic goal -> authoritative score, idempotent delta ledger and
-- explicit result revisions.
--
-- `match_results` remains the single authoritative score datum. A goal event
-- and its score delta commit in the same transaction; replaying the same
-- command never adds a second point. Admin result corrections establish a new
-- baseline by incrementing `revision`; later LIVE goals increment that current
-- baseline once.

ALTER TABLE match_events
  DROP CONSTRAINT match_events_source_kind_valid,
  ADD CONSTRAINT match_events_source_kind_valid
    CHECK (source_kind IN ('admin_entry', 'admin_correction', 'live_command', 'external_official'));

ALTER TABLE match_results
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT match_results_revision_valid CHECK (revision > 0);

ALTER TABLE match_results
  DROP CONSTRAINT match_results_source_kind_valid,
  ADD CONSTRAINT match_results_source_kind_valid
    CHECK (source_kind IN (
      'admin_entry', 'live_goal', 'live_score_command',
      'external_official', 'external_unofficial'
    ));

ALTER TABLE audit_events
  DROP CONSTRAINT audit_source_kind_valid,
  ADD CONSTRAINT audit_source_kind_valid
    CHECK (source_kind IN (
      'admin_entry', 'admin_correction', 'external_official',
      'external_unofficial', 'ios', 'live_command'
    ));

CREATE TABLE match_score_deltas (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  event_id uuid REFERENCES match_events(id) ON DELETE RESTRICT,
  command_id varchar(128),
  credited_side varchar(10) NOT NULL,
  team_delta smallint NOT NULL,
  opponent_delta smallint NOT NULL,
  result_revision_before integer NOT NULL,
  result_revision_after integer NOT NULL,
  team_score_after smallint,
  opponent_score_after smallint,
  home_score_after smallint,
  away_score_after smallint,
  source_kind varchar(32) NOT NULL,
  actor_subject text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT match_score_deltas_side_valid CHECK (credited_side IN ('team', 'opponent')),
  CONSTRAINT match_score_deltas_delta_valid CHECK (
    team_delta BETWEEN -99 AND 99
    AND opponent_delta BETWEEN -99 AND 99
    AND (team_delta <> 0 OR opponent_delta <> 0)
  ),
  CONSTRAINT match_score_deltas_revision_valid CHECK (
    result_revision_before >= 0
    AND result_revision_after = result_revision_before + 1
  ),
  CONSTRAINT match_score_deltas_score_valid CHECK (
    (team_score_after IS NULL OR team_score_after BETWEEN 0 AND 99)
    AND (opponent_score_after IS NULL OR opponent_score_after BETWEEN 0 AND 99)
    AND (home_score_after IS NULL OR home_score_after BETWEEN 0 AND 99)
    AND (away_score_after IS NULL OR away_score_after BETWEEN 0 AND 99)
  ),
  CONSTRAINT match_score_deltas_source_valid CHECK (
    source_kind IN ('live_command', 'admin_entry', 'admin_correction', 'external_official')
  ),
  CONSTRAINT match_score_deltas_actor_valid CHECK (length(btrim(actor_subject)) BETWEEN 1 AND 200)
);

CREATE UNIQUE INDEX match_score_deltas_event_unique
  ON match_score_deltas (match_id, event_id)
  WHERE event_id IS NOT NULL;

CREATE UNIQUE INDEX match_score_deltas_command_unique
  ON match_score_deltas (match_id, command_id)
  WHERE command_id IS NOT NULL;

CREATE INDEX match_score_deltas_match_idx
  ON match_score_deltas (match_id, created_at, id);
