-- Immutable, manually maintained standings snapshots. Publication is a separate
-- transition; a later draft never changes the public snapshot.
CREATE TABLE competition_standings (
  id uuid PRIMARY KEY,
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE RESTRICT,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  revision integer NOT NULL,
  source_reference text NOT NULL,
  observed_at timestamptz NOT NULL,
  classification varchar(16) NOT NULL,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CONSTRAINT competition_standings_revision_positive CHECK (revision > 0),
  CONSTRAINT competition_standings_classification_valid CHECK (classification IN ('official', 'provisional')),
  CONSTRAINT competition_standings_source_nonempty CHECK (length(btrim(source_reference)) > 0),
  CONSTRAINT competition_standings_season_competition_revision_unique UNIQUE (season_id, competition_id, revision),
  CONSTRAINT competition_standings_season_competition_id_unique UNIQUE (season_id, competition_id, id)
);
CREATE INDEX competition_standings_public_idx
  ON competition_standings (season_id, competition_id, published_at, revision DESC);

CREATE TABLE competition_standing_rows (
  standing_id uuid NOT NULL REFERENCES competition_standings(id) ON DELETE RESTRICT,
  season_id uuid NOT NULL,
  competition_id uuid NOT NULL,
  sort_order integer NOT NULL,
  rank integer NOT NULL,
  is_our_team boolean NOT NULL,
  opponent_id uuid REFERENCES opponents(id) ON DELETE RESTRICT,
  points integer NOT NULL,
  played integer NOT NULL,
  wins integer NOT NULL,
  draws integer NOT NULL,
  losses integer NOT NULL,
  goals_for integer NOT NULL,
  goals_against integer NOT NULL,
  PRIMARY KEY (standing_id, sort_order),
  CONSTRAINT standing_rows_standing_scope_fk FOREIGN KEY (season_id, competition_id, standing_id)
    REFERENCES competition_standings (season_id, competition_id, id) ON DELETE RESTRICT,
  CONSTRAINT standing_rows_order_valid CHECK (sort_order >= 0),
  CONSTRAINT standing_rows_rank_valid CHECK (rank > 0),
  CONSTRAINT standing_rows_team_identity_valid CHECK (
    (is_our_team AND opponent_id IS NULL) OR (NOT is_our_team AND opponent_id IS NOT NULL)
  ),
  CONSTRAINT standing_rows_figures_nonnegative CHECK (
    points >= 0 AND played >= 0 AND wins >= 0 AND draws >= 0 AND losses >= 0
    AND goals_for >= 0 AND goals_against >= 0 AND wins + draws + losses = played
  )
);
CREATE UNIQUE INDEX standing_rows_one_our_team_idx ON competition_standing_rows (standing_id) WHERE is_our_team;
CREATE UNIQUE INDEX standing_rows_opponent_once_idx ON competition_standing_rows (standing_id, opponent_id) WHERE NOT is_our_team;
