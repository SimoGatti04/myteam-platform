-- Standalone admin-entered recognitions; independent of polls and ballots.
CREATE TABLE recognitions (
  id uuid PRIMARY KEY,
  kind varchar(80) NOT NULL CHECK (length(btrim(kind)) > 0),
  reference_kind varchar(8) NOT NULL CHECK (reference_kind IN ('match', 'period')),
  match_id uuid REFERENCES matches(id) ON DELETE RESTRICT,
  period_start date,
  period_end date,
  -- Frozen at creation for period references; later match edits do not change the award's scope.
  match_ids uuid[] NOT NULL DEFAULT '{}',
  match_scope_status varchar(24) NOT NULL DEFAULT 'captured' CHECK (match_scope_status IN ('captured', 'effective_date_unavailable', 'incomplete_dates')),
  status varchar(12) NOT NULL DEFAULT 'private' CHECK (status IN ('private', 'published', 'revoked')),
  published_at timestamptz,
  source_kind varchar(16) NOT NULL DEFAULT 'admin_entry' CHECK (source_kind = 'admin_entry'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((reference_kind = 'match' AND match_id IS NOT NULL AND period_start IS NULL AND period_end IS NULL)
      OR (reference_kind = 'period' AND match_id IS NULL AND period_start IS NOT NULL AND period_end IS NOT NULL AND period_start <= period_end))
);
CREATE INDEX recognitions_status_idx ON recognitions (status, created_at DESC);
CREATE TABLE recognition_players (
  recognition_id uuid NOT NULL REFERENCES recognitions(id) ON DELETE RESTRICT,
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  PRIMARY KEY (recognition_id, player_id)
);
CREATE TABLE recognition_audit (
  id uuid PRIMARY KEY,
  recognition_id uuid NOT NULL REFERENCES recognitions(id) ON DELETE RESTRICT,
  operation varchar(12) NOT NULL CHECK (operation IN ('created', 'published', 'corrected', 'revoked')),
  before_state jsonb,
  after_state jsonb NOT NULL,
  actor_subject text NOT NULL,
  reason varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recognition_audit_order_idx ON recognition_audit (recognition_id, created_at, id);
