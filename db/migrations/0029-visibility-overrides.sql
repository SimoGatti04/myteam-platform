-- D6: persistent, selective visibility overrides. Missing rows remain public.
CREATE TABLE visibility_overrides (
  id uuid PRIMARY KEY,
  scope_type varchar(16) NOT NULL CHECK (scope_type IN ('team', 'season', 'competition', 'match')),
  scope_id text NOT NULL,
  category varchar(24) NOT NULL CHECK (category IN (
    'result', 'clock', 'lineup', 'participation', 'goals', 'cards',
    'substitutions', 'standings', 'recognitions', 'media'
  )),
  subject_id text,
  field_name varchar(32),
  mode varchar(16) NOT NULL CHECK (mode IN ('hidden', 'missing')),
  reason varchar(500),
  actor_subject text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT visibility_overrides_reason_valid CHECK (reason IS NULL OR length(reason) <= 500),
  CONSTRAINT visibility_overrides_actor_valid CHECK (length(actor_subject) BETWEEN 1 AND 200)
);

CREATE UNIQUE INDEX visibility_overrides_key_idx
  ON visibility_overrides (scope_type, scope_id, category, subject_id, field_name) NULLS NOT DISTINCT;
CREATE INDEX visibility_overrides_scope_idx
  ON visibility_overrides (scope_type, scope_id, category);
