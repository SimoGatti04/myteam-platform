-- D4/W9 crash-safe LIVE clock checkpoints.
-- Only explicitly paused checkpoints are accepted in this slice: no server
-- ticking or wall-clock extrapolation is implied. Each immutable command has one
-- stable receipt; the per-match state row points to the latest accepted one.

CREATE TABLE live_match_clock_commands (
  command_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL UNIQUE,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  client_id text NOT NULL,
  owner_subject text NOT NULL,
  expected_previous_command_id uuid REFERENCES live_match_clock_commands(command_id) ON DELETE RESTRICT,
  period smallint NOT NULL,
  elapsed_seconds integer NOT NULL,
  running boolean NOT NULL DEFAULT false,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT live_match_clock_period_valid CHECK (period IN (1, 2)),
  CONSTRAINT live_match_clock_elapsed_valid CHECK (elapsed_seconds BETWEEN 0 AND 86400),
  CONSTRAINT live_match_clock_paused_only CHECK (running = false),
  CONSTRAINT live_match_clock_client_id_valid CHECK (length(client_id) BETWEEN 1 AND 200),
  CONSTRAINT live_match_clock_owner_valid CHECK (length(owner_subject) BETWEEN 1 AND 200)
);

CREATE INDEX live_match_clock_commands_match_idx
  ON live_match_clock_commands (match_id, recorded_at DESC, command_id);

CREATE TABLE live_match_clock_state (
  match_id uuid PRIMARY KEY REFERENCES matches(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  client_id text NOT NULL,
  owner_subject text NOT NULL,
  command_id uuid NOT NULL UNIQUE REFERENCES live_match_clock_commands(command_id) ON DELETE RESTRICT,
  period smallint NOT NULL,
  elapsed_seconds integer NOT NULL,
  running boolean NOT NULL DEFAULT false,
  recorded_at timestamptz NOT NULL,
  CONSTRAINT live_match_clock_state_period_valid CHECK (period IN (1, 2)),
  CONSTRAINT live_match_clock_state_elapsed_valid CHECK (elapsed_seconds BETWEEN 0 AND 86400),
  CONSTRAINT live_match_clock_state_paused_only CHECK (running = false)
);
