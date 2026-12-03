-- D4/W9: one durable LIVE ownership record per installation.
-- Session closure never deletes match data; emergency termination is audited.
CREATE TABLE live_sessions (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  owner_subject text NOT NULL CHECK (length(btrim(owner_subject)) > 0),
  client_id text NOT NULL CHECK (length(btrim(client_id)) > 0),
  possession_proof_hash char(64) NOT NULL
    CHECK (possession_proof_hash ~ '^[0-9a-f]{64}$'),
  state varchar(12) NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  ended_by text,
  termination varchar(12),
  reason varchar(500),
  CONSTRAINT live_sessions_state_valid CHECK (state IN ('active', 'terminated')),
  CONSTRAINT live_sessions_termination_valid CHECK (termination IS NULL OR termination IN ('owner', 'emergency')),
  CONSTRAINT live_sessions_lifecycle_valid CHECK (
    (state = 'active' AND ended_at IS NULL AND ended_by IS NULL AND termination IS NULL AND reason IS NULL)
    OR
    (state = 'terminated' AND ended_at IS NOT NULL AND ended_by IS NOT NULL
      AND length(btrim(ended_by)) > 0 AND termination IS NOT NULL)
  ),
  CONSTRAINT live_sessions_emergency_reason_valid CHECK (
    termination <> 'emergency' OR length(btrim(reason)) > 0
  )
);

-- The partial unique index is the final database-level guard against concurrent
-- acquisitions from distinct API processes, independent of application locks.
CREATE UNIQUE INDEX live_sessions_one_global_active_idx
  ON live_sessions (state)
  WHERE state = 'active';
CREATE INDEX live_sessions_match_history_idx
  ON live_sessions (match_id, started_at, id);
