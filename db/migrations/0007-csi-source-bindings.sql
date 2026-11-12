-- Explicit admin configuration for mapping a CSI source selection to Core IDs.
-- This is configuration only: it neither fetches from CSI nor attests access rights.
CREATE TABLE csi_source_bindings (
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE RESTRICT,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  season_segment varchar(160) NOT NULL,
  competition_segment varchar(160) NOT NULL,
  group_key varchar(256) NOT NULL,
  expected_standings_rows integer NOT NULL,
  our_team_namespace varchar(32) NOT NULL,
  our_team_value varchar(160) NOT NULL,
  our_team_confidence varchar(16) NOT NULL,
  canonical_source_url varchar(2048) NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, competition_id),
  CONSTRAINT csi_source_bindings_season_segment_valid CHECK (length(btrim(season_segment)) BETWEEN 1 AND 160),
  CONSTRAINT csi_source_bindings_competition_segment_valid CHECK (length(btrim(competition_segment)) BETWEEN 1 AND 160),
  CONSTRAINT csi_source_bindings_group_key_valid CHECK (length(btrim(group_key)) BETWEEN 1 AND 256),
  CONSTRAINT csi_source_bindings_standings_rows_valid CHECK (expected_standings_rows BETWEEN 2 AND 100),
  CONSTRAINT csi_source_bindings_team_namespace_valid CHECK (our_team_namespace IN ('team-slug', 'daily-composite', 'crest-file')),
  CONSTRAINT csi_source_bindings_team_value_valid CHECK (length(btrim(our_team_value)) BETWEEN 1 AND 160),
  CONSTRAINT csi_source_bindings_team_confidence_valid CHECK (our_team_confidence IN ('observed', 'derived')),
  CONSTRAINT csi_source_bindings_source_url_valid CHECK (
    length(btrim(canonical_source_url)) BETWEEN 1 AND 2048 AND canonical_source_url LIKE 'https://%'
  )
);
