-- A2.3/A2.7 server-authoritative match clock and competition timing settings.
-- Existing client-measured paused checkpoints remain in 0014 and are not
-- converted: they do not contain enough information to infer total elapsed.
ALTER TABLE competitions
  ADD COLUMN number_of_periods integer,
  ADD COLUMN period_duration_seconds integer,
  ADD CONSTRAINT competitions_number_of_periods_positive
    CHECK (number_of_periods IS NULL OR number_of_periods > 0),
  ADD CONSTRAINT competitions_period_duration_positive
    CHECK (period_duration_seconds IS NULL OR period_duration_seconds > 0),
  ADD CONSTRAINT competitions_clock_settings_pair
    CHECK ((number_of_periods IS NULL) = (period_duration_seconds IS NULL));

CREATE TABLE live_match_sport_clock_commands (
  command_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL UNIQUE,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  client_id text NOT NULL,
  owner_subject text NOT NULL,
  expected_revision bigint NOT NULL,
  kind varchar(16) NOT NULL,
  period_index integer NOT NULL,
  elapsed_period_ms bigint NOT NULL,
  elapsed_total_ms bigint NOT NULL,
  running boolean NOT NULL,
  running_since_utc timestamptz,
  reason text,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT live_match_sport_clock_command_kind CHECK (kind IN ('start', 'pause', 'resume', 'next_period', 'adjust', 'session_freeze')),
  CONSTRAINT live_match_sport_clock_command_revision CHECK (expected_revision >= 0),
  CONSTRAINT live_match_sport_clock_command_period CHECK (period_index > 0),
  CONSTRAINT live_match_sport_clock_command_elapsed CHECK (elapsed_period_ms >= 0 AND elapsed_total_ms >= 0),
  CONSTRAINT live_match_sport_clock_command_running_since CHECK ((running AND running_since_utc IS NOT NULL) OR (NOT running AND running_since_utc IS NULL)),
  CONSTRAINT live_match_sport_clock_command_adjust_reason CHECK (kind <> 'adjust' OR length(btrim(reason)) > 0),
  CONSTRAINT live_match_sport_clock_command_client CHECK (length(client_id) BETWEEN 1 AND 200),
  CONSTRAINT live_match_sport_clock_command_owner CHECK (length(owner_subject) BETWEEN 1 AND 200)
);
CREATE INDEX live_match_sport_clock_commands_match_idx
  ON live_match_sport_clock_commands (match_id, applied_at DESC, command_id);

CREATE TABLE match_sport_clock (
  match_id uuid PRIMARY KEY REFERENCES matches(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  client_id text NOT NULL,
  owner_subject text NOT NULL,
  period_index integer NOT NULL,
  elapsed_period_ms bigint NOT NULL,
  elapsed_total_ms bigint NOT NULL,
  running_since_utc timestamptz,
  running boolean NOT NULL,
  revision bigint NOT NULL,
  last_command_id uuid NOT NULL UNIQUE REFERENCES live_match_sport_clock_commands(command_id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT match_sport_clock_period CHECK (period_index > 0),
  CONSTRAINT match_sport_clock_elapsed CHECK (elapsed_period_ms >= 0 AND elapsed_total_ms >= 0),
  CONSTRAINT match_sport_clock_revision CHECK (revision > 0),
  CONSTRAINT match_sport_clock_running_since CHECK ((running AND running_since_utc IS NOT NULL) OR (NOT running AND running_since_utc IS NULL)),
  CONSTRAINT match_sport_clock_client CHECK (length(client_id) BETWEEN 1 AND 200),
  CONSTRAINT match_sport_clock_owner CHECK (length(owner_subject) BETWEEN 1 AND 200)
);

CREATE TABLE match_periods (
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  period_index integer NOT NULL,
  elapsed_final_ms bigint,
  started_at_utc timestamptz,
  ended_at_utc timestamptz,
  PRIMARY KEY (match_id, period_index),
  CONSTRAINT match_period_index_positive CHECK (period_index > 0),
  CONSTRAINT match_period_elapsed_nonnegative CHECK (elapsed_final_ms IS NULL OR elapsed_final_ms >= 0),
  CONSTRAINT match_period_end_after_start CHECK (ended_at_utc IS NULL OR started_at_utc IS NULL OR ended_at_utc >= started_at_utc)
);
