-- A2.5a: configurable administrative LIVE session deadline. Existing sessions
-- remain without an inferred deadline; the policy applies only on new acquire.
ALTER TABLE live_sessions
  ADD COLUMN auto_close_at timestamptz;

ALTER TABLE live_sessions
  DROP CONSTRAINT live_sessions_termination_valid,
  ADD CONSTRAINT live_sessions_termination_valid
    CHECK (termination IS NULL OR termination IN ('owner', 'emergency', 'timeout'));

CREATE TABLE live_timeout_policy (
  id smallint PRIMARY KEY CHECK (id = 1),
  max_session_duration_seconds integer,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by text NOT NULL CHECK (length(btrim(updated_by)) > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT live_timeout_policy_duration_valid
    CHECK (max_session_duration_seconds IS NULL OR max_session_duration_seconds BETWEEN 60 AND 86400)
);

INSERT INTO live_timeout_policy (id, max_session_duration_seconds, revision, updated_by)
VALUES (1, NULL, 1, 'system:migration');
