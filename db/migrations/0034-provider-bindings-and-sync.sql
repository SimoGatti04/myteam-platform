-- A4: provider-neutral persistence for bindings, snapshots, imports, sync runs
-- and conflicts. Additive only: the legacy CSI tables (0006-0009/0015) stay in
-- place as read-only compatibility and are never renamed or backfilled by guess.
--
-- The provider boundary is behind `ProviderAdapter` in @myteam/integrations and
-- every acquisition still has to pass the existing mobile network guard. These
-- tables store normalised, sanitised facts: never raw traffic, cookies or HTML.

CREATE TABLE provider_bindings (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  provider_id text NOT NULL,
  source_ref jsonb NOT NULL,
  our_external_participant_ref text NOT NULL,
  bound_at_utc timestamptz NOT NULL,
  cutoff_at_utc timestamptz NOT NULL,
  unbound_at_utc timestamptz,
  time_zone text,
  actor_subject text NOT NULL,
  revision bigint NOT NULL DEFAULT 0,
  last_successful_snapshot_id uuid,
  request_id uuid NOT NULL,
  detach_request_id uuid,
  detach_reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_bindings_cutoff_equals_bound CHECK (cutoff_at_utc = bound_at_utc),
  CONSTRAINT provider_bindings_unbound_after_bound CHECK (
    unbound_at_utc IS NULL OR unbound_at_utc >= bound_at_utc
  ),
  CONSTRAINT provider_bindings_provider_nonblank CHECK (length(btrim(provider_id)) > 0),
  CONSTRAINT provider_bindings_our_participant_nonblank CHECK (
    length(btrim(our_external_participant_ref)) > 0
  ),
  CONSTRAINT provider_bindings_revision_valid CHECK (revision >= 0),
  CONSTRAINT provider_bindings_time_zone_format CHECK (
    time_zone IS NULL OR time_zone ~ '^[A-Za-z][A-Za-z0-9_+\-]*(/[A-Za-z0-9_+\-]+)*$'
  )
);

-- One active binding per competition; terminated rows are kept for audit.
CREATE UNIQUE INDEX provider_bindings_active_competition_unique
  ON provider_bindings (competition_id)
  WHERE unbound_at_utc IS NULL;
CREATE UNIQUE INDEX provider_bindings_request_unique
  ON provider_bindings (request_id);
CREATE UNIQUE INDEX provider_bindings_detach_request_unique
  ON provider_bindings (detach_request_id)
  WHERE detach_request_id IS NOT NULL;
CREATE INDEX provider_bindings_active_provider_idx
  ON provider_bindings (provider_id)
  WHERE unbound_at_utc IS NULL;

-- Binding identity is immutable after commit: a re-association needs a new row.
CREATE FUNCTION provider_bindings_guard_identity() RETURNS trigger AS $$
BEGIN
  IF NEW.competition_id IS DISTINCT FROM OLD.competition_id
     OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.our_external_participant_ref IS DISTINCT FROM OLD.our_external_participant_ref
     OR NEW.bound_at_utc IS DISTINCT FROM OLD.bound_at_utc
     OR NEW.cutoff_at_utc IS DISTINCT FROM OLD.cutoff_at_utc
     OR NEW.request_id IS DISTINCT FROM OLD.request_id THEN
    RAISE EXCEPTION 'provider_binding_identity_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.unbound_at_utc IS NOT NULL AND NEW.unbound_at_utc IS DISTINCT FROM OLD.unbound_at_utc THEN
    RAISE EXCEPTION 'provider_binding_detach_immutable' USING ERRCODE = '23514';
  END IF;
  NEW.revision := OLD.revision + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER provider_bindings_identity_guard
  BEFORE UPDATE ON provider_bindings
  FOR EACH ROW EXECUTE FUNCTION provider_bindings_guard_identity();

CREATE TABLE provider_external_links (
  id uuid PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES provider_bindings(id) ON DELETE RESTRICT,
  entity_kind text NOT NULL,
  external_ref text NOT NULL,
  internal_id uuid,
  status text NOT NULL,
  confidence numeric(5, 4),
  revision bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_external_links_entity_kind_valid CHECK (
    entity_kind IN ('competition', 'participant', 'match', 'person', 'event')
  ),
  CONSTRAINT provider_external_links_status_valid CHECK (
    status IN ('confirmed', 'ambiguous', 'unmatched')
  ),
  CONSTRAINT provider_external_links_confidence_valid CHECK (
    confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
  ),
  CONSTRAINT provider_external_links_ref_nonblank CHECK (length(btrim(external_ref)) > 0),
  CONSTRAINT provider_external_links_revision_valid CHECK (revision >= 0),
  CONSTRAINT provider_external_links_identity_unique UNIQUE (binding_id, entity_kind, external_ref)
);
CREATE INDEX provider_external_links_internal_idx
  ON provider_external_links (binding_id, entity_kind, internal_id)
  WHERE internal_id IS NOT NULL;

CREATE TABLE provider_snapshots (
  id uuid PRIMARY KEY,
  binding_id uuid REFERENCES provider_bindings(id) ON DELETE RESTRICT,
  provider_id text NOT NULL,
  scope_ref text NOT NULL,
  acquired_at timestamptz NOT NULL,
  valid_acquisition boolean NOT NULL,
  officiality_by_match jsonb NOT NULL DEFAULT '{}'::jsonb,
  capabilities_version text NOT NULL,
  normalized_payload_digest text NOT NULL,
  normalized_data jsonb NOT NULL,
  source_observed_at timestamptz,
  expires_at timestamptz,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_snapshots_provider_nonblank CHECK (length(btrim(provider_id)) > 0),
  CONSTRAINT provider_snapshots_scope_nonblank CHECK (length(btrim(scope_ref)) > 0),
  CONSTRAINT provider_snapshots_status_valid CHECK (
    status IN ('available', 'stale', 'unavailable')
  ),
  CONSTRAINT provider_snapshots_digest_nonblank CHECK (length(btrim(normalized_payload_digest)) > 0)
);
CREATE INDEX provider_snapshots_binding_idx
  ON provider_snapshots (binding_id, acquired_at DESC);
CREATE INDEX provider_snapshots_scope_idx
  ON provider_snapshots (provider_id, scope_ref, acquired_at DESC);

ALTER TABLE provider_bindings
  ADD CONSTRAINT provider_bindings_last_snapshot_fk
  FOREIGN KEY (last_successful_snapshot_id)
  REFERENCES provider_snapshots(id) ON DELETE RESTRICT;

CREATE TABLE provider_import_requests (
  request_id uuid PRIMARY KEY,
  provider_id text NOT NULL,
  snapshot_id uuid NOT NULL REFERENCES provider_snapshots(id) ON DELETE RESTRICT,
  payload_digest text NOT NULL,
  competition_id uuid REFERENCES competitions(id) ON DELETE RESTRICT,
  outcome_code text NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_import_requests_digest_nonblank CHECK (length(btrim(payload_digest)) > 0)
);

CREATE TABLE provider_sync_runs (
  id uuid PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES provider_bindings(id) ON DELETE RESTRICT,
  trigger text NOT NULL,
  state text NOT NULL,
  snapshot_id uuid REFERENCES provider_snapshots(id) ON DELETE RESTRICT,
  diagnostics_code text,
  started_at timestamptz,
  completed_at timestamptz,
  applied_count integer NOT NULL DEFAULT 0,
  conflict_count integer NOT NULL DEFAULT 0,
  request_id uuid,
  dedup_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_sync_runs_trigger_valid CHECK (trigger IN ('scheduled', 'admin')),
  CONSTRAINT provider_sync_runs_state_valid CHECK (
    state IN ('pending', 'running', 'completed', 'blocked', 'failed')
  ),
  CONSTRAINT provider_sync_runs_counts_valid CHECK (applied_count >= 0 AND conflict_count >= 0),
  CONSTRAINT provider_sync_runs_dedup_nonblank CHECK (length(btrim(dedup_key)) > 0)
);
-- A single in-flight run per binding, and one row per admin request id.
CREATE UNIQUE INDEX provider_sync_runs_active_unique
  ON provider_sync_runs (binding_id)
  WHERE state IN ('pending', 'running');
CREATE UNIQUE INDEX provider_sync_runs_request_unique
  ON provider_sync_runs (binding_id, request_id)
  WHERE request_id IS NOT NULL;

CREATE TABLE provider_conflicts (
  id uuid PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES provider_bindings(id) ON DELETE RESTRICT,
  snapshot_id uuid NOT NULL REFERENCES provider_snapshots(id) ON DELETE RESTRICT,
  match_id uuid REFERENCES matches(id) ON DELETE RESTRICT,
  category text NOT NULL,
  reason_code text NOT NULL,
  candidate_group jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  revision bigint NOT NULL DEFAULT 0,
  resolution jsonb,
  actor_subject text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_conflicts_state_valid CHECK (
    state IN ('pending', 'resolved', 'stale')
  ),
  CONSTRAINT provider_conflicts_revision_valid CHECK (revision >= 0),
  CONSTRAINT provider_conflicts_category_nonblank CHECK (length(btrim(category)) > 0)
);
CREATE INDEX provider_conflicts_binding_state_idx
  ON provider_conflicts (binding_id, state, created_at DESC);

-- Explicit extension of the existing per-field provenance ledger (0006) instead
-- of a second authority table. `snapshot_id`/`command_id` reference the writer.
ALTER TABLE csi_field_authority
  ADD COLUMN snapshot_id uuid REFERENCES provider_snapshots(id) ON DELETE RESTRICT,
  ADD COLUMN command_id uuid;
