-- Core-owned normalized CSI ingestion; no acquisition or HTML parsing here.
CREATE TABLE csi_import_previews (
  id uuid PRIMARY KEY,
  snapshot_digest char(64) NOT NULL,
  snapshot jsonb NOT NULL,
  preview jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  applied_at timestamptz
);
CREATE TABLE csi_import_runs (
  id uuid PRIMARY KEY,
  idempotency_key varchar(128) NOT NULL UNIQUE,
  preview_id uuid NOT NULL REFERENCES csi_import_previews(id) ON DELETE RESTRICT,
  snapshot_digest char(64) NOT NULL,
  confirmed_by text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  outcome jsonb NOT NULL
);
CREATE TABLE csi_external_ids (
  entity_type varchar(16) NOT NULL CHECK (entity_type IN ('opponent', 'match')),
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE RESTRICT,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  external_id varchar(160) NOT NULL,
  local_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, season_id, competition_id, external_id)
);
CREATE TABLE csi_field_authority (
  entity_type varchar(32) NOT NULL,
  entity_id text NOT NULL,
  field_name varchar(40) NOT NULL,
  source_kind varchar(32) NOT NULL CHECK (source_kind IN ('admin_correction', 'external_official', 'external_unofficial', 'ios', 'admin_entry')),
  source_reference text,
  observed_at timestamptz,
  is_admin_override boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id, field_name)
);
ALTER TABLE match_results DROP CONSTRAINT match_results_source_kind_valid;
ALTER TABLE match_results ADD CONSTRAINT match_results_source_kind_valid CHECK (source_kind IN ('admin_entry', 'external_official', 'external_unofficial'));
ALTER TABLE match_results ADD COLUMN source_reference text;
ALTER TABLE match_results ADD COLUMN observed_at timestamptz;
ALTER TABLE competition_standings ADD COLUMN source_kind varchar(32) NOT NULL DEFAULT 'admin_entry';
ALTER TABLE competition_standings ADD CONSTRAINT competition_standings_source_kind_valid CHECK (source_kind IN ('admin_entry', 'admin_correction', 'external_official', 'external_unofficial', 'ios'));
