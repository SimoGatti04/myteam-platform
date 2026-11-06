-- Match lineups ("distinta"): players selected for one specific match.
-- Additive only: no existing table is altered.
--
-- A lineup is deliberately independent from roster membership and from actual
-- playing time. Being listed here never creates a statistical appearance.
-- Each save creates a new immutable revision; the current lineup is the row
-- with the highest revision for the match. Old revisions and their entries are
-- retained as history.

CREATE TABLE match_lineups (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  revision integer NOT NULL,
  source_kind varchar(32) NOT NULL,
  recorded_by text NOT NULL,
  reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT match_lineups_revision_positive CHECK (revision > 0),
  CONSTRAINT match_lineups_source_kind_valid CHECK (
    source_kind IN ('admin_entry', 'admin_correction', 'external_official', 'external_unofficial', 'ios')
  ),
  CONSTRAINT match_lineups_match_revision_unique UNIQUE (match_id, revision),
  -- Required as the target of the composite entry -> lineup foreign key.
  CONSTRAINT match_lineups_match_id_unique UNIQUE (match_id, id)
);

CREATE TABLE match_lineup_entries (
  lineup_id uuid NOT NULL,
  match_id uuid NOT NULL,
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  sort_order integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lineup_id, player_id),
  CONSTRAINT match_lineup_entries_order_valid CHECK (sort_order >= 0),
  CONSTRAINT match_lineup_entries_lineup_unique UNIQUE (lineup_id, sort_order),
  CONSTRAINT match_lineup_entries_lineup_matches FOREIGN KEY (match_id, lineup_id)
    REFERENCES match_lineups (match_id, id) ON DELETE CASCADE
);

CREATE INDEX match_lineup_entries_player_idx
  ON match_lineup_entries (player_id, match_id);
CREATE INDEX match_lineup_entries_match_idx
  ON match_lineup_entries (match_id, lineup_id, player_id);
