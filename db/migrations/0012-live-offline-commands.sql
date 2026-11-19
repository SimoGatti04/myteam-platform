-- D4/W9: durable server custody for offline LIVE commands that can no longer be
-- applied automatically (session terminated or revoked). A row here means only
-- "received and stored for administrator reconciliation": it never mutates
-- matches, results, events, lineups or the live clock, and it never re-acquires
-- or releases LIVE ownership.
CREATE TABLE live_offline_commands (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  client_id text NOT NULL CHECK (length(btrim(client_id)) > 0),
  owner_subject text NOT NULL CHECK (length(btrim(owner_subject)) > 0),
  command_id uuid NOT NULL,
  -- Stable client-chosen command identity: one receipt per session and command.
  kind varchar(80) NOT NULL CHECK (kind ~ '^[A-Za-z0-9._-]{1,80}$'),
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (octet_length(payload::text) <= 16384),
  enqueued_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT live_offline_commands_session_command_unique UNIQUE (session_id, command_id)
);

CREATE INDEX live_offline_commands_match_idx
  ON live_offline_commands (match_id, received_at DESC, id);
