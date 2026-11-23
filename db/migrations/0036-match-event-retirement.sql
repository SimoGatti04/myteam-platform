-- A4.5 — safe retirement of LIVE events replaced by an official provider
-- report. A hard DELETE is impossible for goals because match_score_deltas
-- keeps an FK to the scored event, and history must not be destroyed.
--
-- Retired events stay in the table for audit but are excluded from every read
-- model (API, Public, stats, eligibility, visibility).

ALTER TABLE match_events
  ADD COLUMN retired_at timestamptz,
  ADD COLUMN retired_by text,
  ADD COLUMN retired_reason varchar(200);

ALTER TABLE match_events
  ADD CONSTRAINT match_events_retirement_valid CHECK (
    (retired_at IS NULL AND retired_by IS NULL AND retired_reason IS NULL)
    OR (retired_at IS NOT NULL AND retired_by IS NOT NULL AND length(btrim(retired_by)) > 0)
  );

CREATE INDEX match_events_active_match_idx
  ON match_events (match_id, kind)
  WHERE retired_at IS NULL;
