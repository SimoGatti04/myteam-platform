-- A3: scoped device invitations and retry-safe LIVE ownership handoff metadata.
-- The raw device proof and display code are never stored in PostgreSQL.
ALTER TABLE live_session_transfers
  ADD COLUMN source_request_id uuid,
  ADD COLUMN source_possession_proof_hash char(64),
  ADD COLUMN source_payload_fingerprint char(64),
  ADD COLUMN accepted_possession_proof_hash char(64);

ALTER TABLE live_session_transfers
  ADD CONSTRAINT live_session_transfers_source_proof_hash_valid
    CHECK (source_possession_proof_hash IS NULL OR source_possession_proof_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT live_session_transfers_source_fingerprint_valid
    CHECK (source_payload_fingerprint IS NULL OR source_payload_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT live_session_transfers_accepted_proof_hash_valid
    CHECK (accepted_possession_proof_hash IS NULL OR accepted_possession_proof_hash ~ '^[0-9a-f]{64}$');

CREATE UNIQUE INDEX live_session_transfers_source_request_idx
  ON live_session_transfers (session_id, requested_by, from_client_id, source_request_id)
  WHERE source_request_id IS NOT NULL;

CREATE TABLE live_transfer_invitations (
  id uuid PRIMARY KEY,
  target_client_id text NOT NULL CHECK (length(btrim(target_client_id)) > 0),
  recipient_subject text NOT NULL CHECK (length(btrim(recipient_subject)) > 0),
  recipient_device_proof_hash char(64) NOT NULL
    CHECK (recipient_device_proof_hash ~ '^[0-9a-f]{64}$'),
  code_digest char(64) NOT NULL UNIQUE CHECK (code_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  bound_transfer_id uuid REFERENCES live_session_transfers(id) ON DELETE RESTRICT,
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  create_request_id uuid NOT NULL,
  code_nonce integer NOT NULL DEFAULT 0 CHECK (code_nonce >= 0),
  CONSTRAINT live_transfer_invitations_expiry_valid CHECK (expires_at > created_at),
  CONSTRAINT live_transfer_invitations_lifecycle CHECK (
    (used_at IS NULL AND bound_transfer_id IS NULL AND revoked_at IS NULL)
    OR (used_at IS NOT NULL AND bound_transfer_id IS NOT NULL AND revoked_at IS NULL)
    OR (used_at IS NULL AND bound_transfer_id IS NULL AND revoked_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX live_transfer_invitations_create_request_idx
  ON live_transfer_invitations (recipient_subject, target_client_id, create_request_id);
CREATE UNIQUE INDEX live_transfer_invitations_one_unconsumed_idx
  ON live_transfer_invitations (target_client_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX live_transfer_invitations_expiry_idx
  ON live_transfer_invitations (expires_at, id);
CREATE INDEX live_transfer_invitations_bound_transfer_idx
  ON live_transfer_invitations (bound_transfer_id)
  WHERE bound_transfer_id IS NOT NULL;

CREATE TABLE live_transfer_invite_resolve_counters (
  scope_kind text NOT NULL CHECK (scope_kind IN ('actor', 'source_session', 'global')),
  scope_key text NOT NULL CHECK (length(btrim(scope_key)) > 0),
  window_started_at timestamptz NOT NULL,
  attempt_count integer NOT NULL CHECK (attempt_count > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope_kind, scope_key, window_started_at)
);
CREATE INDEX live_transfer_invite_resolve_counters_expiry_idx
  ON live_transfer_invite_resolve_counters (window_started_at);
