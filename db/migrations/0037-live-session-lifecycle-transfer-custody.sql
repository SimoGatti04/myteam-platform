-- A2.5: same-match new session, consented ownership transfer and administrative
-- resolution of offline custody receipts. Additive only: no historical session,
-- match, event, clock or receipt row is rewritten or deleted.

ALTER TABLE live_sessions
  ADD COLUMN previous_session_id uuid REFERENCES live_sessions(id) ON DELETE RESTRICT,
  ADD COLUMN session_reason varchar(500),
  ADD COLUMN request_id uuid,
  ADD COLUMN requested_by text;

ALTER TABLE live_sessions
  ADD CONSTRAINT live_sessions_new_session_provenance CHECK (
    previous_session_id IS NULL
    OR (request_id IS NOT NULL
        AND length(btrim(requested_by)) > 0
        AND length(btrim(session_reason)) > 0)
  );

-- One durable outcome per client request: a retried request never opens a
-- second LIVE and never reissues a possession proof.
CREATE UNIQUE INDEX live_sessions_request_unique_idx
  ON live_sessions (request_id) WHERE request_id IS NOT NULL;

-- A terminated session can be succeeded at most once.
CREATE UNIQUE INDEX live_sessions_previous_unique_idx
  ON live_sessions (previous_session_id) WHERE previous_session_id IS NOT NULL;

/**
 * A2.5 consented handoff. A request only becomes an ownership change when a D2
 * administrator accepts it; the source client freezes its local queue and
 * attests that nothing is pending or in flight. `expected_queue_high_watermark`
 * is the client journal sequence the attestation covers.
 */
CREATE TABLE live_session_transfers (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  from_client_id text NOT NULL CHECK (length(btrim(from_client_id)) > 0),
  target_client_id text NOT NULL CHECK (length(btrim(target_client_id)) > 0),
  expected_queue_high_watermark bigint NOT NULL CHECK (expected_queue_high_watermark >= 0),
  attested_pending_count integer NOT NULL CHECK (attested_pending_count = 0),
  attested_in_flight_count integer NOT NULL CHECK (attested_in_flight_count = 0),
  status varchar(12) NOT NULL CHECK (status IN ('pending', 'accepted', 'cancelled')),
  requested_by text NOT NULL CHECK (length(btrim(requested_by)) > 0),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  accepted_at timestamptz,
  accepted_by text,
  cancelled_at timestamptz,
  cancelled_by text,
  CONSTRAINT live_session_transfers_distinct_clients CHECK (from_client_id <> target_client_id),
  CONSTRAINT live_session_transfers_lifecycle CHECK (
    (status = 'pending' AND accepted_at IS NULL AND accepted_by IS NULL
      AND cancelled_at IS NULL AND cancelled_by IS NULL)
    OR
    (status = 'accepted' AND accepted_at IS NOT NULL AND length(btrim(accepted_by)) > 0
      AND cancelled_at IS NULL AND cancelled_by IS NULL)
    OR
    (status = 'cancelled' AND cancelled_at IS NOT NULL AND length(btrim(cancelled_by)) > 0
      AND accepted_at IS NULL AND accepted_by IS NULL)
  )
);

CREATE UNIQUE INDEX live_session_transfers_one_pending_idx
  ON live_session_transfers (session_id) WHERE status = 'pending';
CREATE INDEX live_session_transfers_match_idx
  ON live_session_transfers (match_id, requested_at DESC, id);

/**
 * One terminal administrative decision per custody receipt. The receipt itself
 * stays immutable: `applied` captures the domain event that materialized it,
 * `archived` records that the administrator chose not to apply it. The unique
 * primary key makes double application impossible.
 */
CREATE TABLE live_offline_command_resolutions (
  receipt_id uuid PRIMARY KEY REFERENCES live_offline_commands(id) ON DELETE RESTRICT,
  resolution varchar(10) NOT NULL CHECK (resolution IN ('applied', 'archived')),
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  actor_subject text NOT NULL CHECK (length(btrim(actor_subject)) > 0),
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  applied_event_id uuid REFERENCES match_events(id) ON DELETE RESTRICT,
  CONSTRAINT live_offline_command_resolutions_applied_event CHECK (
    (resolution = 'applied' AND applied_event_id IS NOT NULL)
    OR (resolution = 'archived' AND applied_event_id IS NULL)
  )
);
