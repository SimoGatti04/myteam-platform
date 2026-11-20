-- A2.4: durable participation intervals and explicit participation facts.
-- Intervals use the single persisted sport-time axis from migration 0027.
-- Cross-interval overlap is serialized by the match write service; no extension
-- or client-derived wall-clock values are required.

CREATE TABLE match_participation_intervals (
  id uuid PRIMARY KEY,
  match_id uuid NOT NULL,
  lineup_subject_id uuid NOT NULL,
  entered_at_total_ms bigint NOT NULL,
  exited_at_total_ms bigint,
  start_clock_revision bigint NOT NULL,
  end_clock_revision bigint,
  source_kind varchar(24) NOT NULL,
  source_command_id uuid NOT NULL,
  session_id uuid REFERENCES live_sessions(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT match_participation_interval_subject_fk
    FOREIGN KEY (match_id,lineup_subject_id)
    REFERENCES match_lineup_subjects(match_id,id) ON DELETE RESTRICT,
  CONSTRAINT match_participation_interval_time_valid CHECK (
    entered_at_total_ms >= 0
    AND (exited_at_total_ms IS NULL OR exited_at_total_ms >= entered_at_total_ms)
  ),
  CONSTRAINT match_participation_interval_revision_valid CHECK (
    start_clock_revision > 0
    AND (end_clock_revision IS NULL OR end_clock_revision >= start_clock_revision)
  ),
  CONSTRAINT match_participation_interval_source_valid CHECK (
    source_kind IN ('ios','live_command','admin_entry','admin_correction','external_official')
  ),
  CONSTRAINT match_participation_interval_command_unique
    UNIQUE (match_id,lineup_subject_id,source_kind,source_command_id)
);

CREATE UNIQUE INDEX match_participation_intervals_one_open_subject_idx
  ON match_participation_intervals(match_id,lineup_subject_id)
  WHERE exited_at_total_ms IS NULL;
CREATE INDEX match_participation_intervals_subject_time_idx
  ON match_participation_intervals(match_id,lineup_subject_id,entered_at_total_ms,id);
CREATE INDEX match_participation_intervals_match_time_idx
  ON match_participation_intervals(match_id,entered_at_total_ms,id);

CREATE TABLE match_participation_facts (
  match_id uuid NOT NULL,
  lineup_subject_id uuid NOT NULL,
  status varchar(16) NOT NULL,
  minutes_override_ms bigint,
  reason text NOT NULL,
  actor_subject text NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (match_id,lineup_subject_id),
  CONSTRAINT match_participation_fact_subject_fk
    FOREIGN KEY (match_id,lineup_subject_id)
    REFERENCES match_lineup_subjects(match_id,id) ON DELETE RESTRICT,
  CONSTRAINT match_participation_fact_status_valid
    CHECK (status IN ('confirmed','excluded','unknown')),
  CONSTRAINT match_participation_fact_minutes_valid
    CHECK (minutes_override_ms IS NULL OR minutes_override_ms >= 0),
  CONSTRAINT match_participation_fact_reason_valid
    CHECK (length(btrim(reason)) > 0),
  CONSTRAINT match_participation_fact_actor_valid
    CHECK (length(btrim(actor_subject)) BETWEEN 1 AND 200),
  CONSTRAINT match_participation_fact_revision_valid CHECK (revision > 0)
);
