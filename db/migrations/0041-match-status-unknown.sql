-- A4.5a: a provider snapshot may omit a match status without inventing one.
-- `unknown` is a technical read-side value, never a status attested by CSI.
-- Request creation/correction contracts keep their explicit status enum.

ALTER TABLE matches
  DROP CONSTRAINT matches_status_valid,
  ADD CONSTRAINT matches_status_valid CHECK (
    status IN ('scheduled', 'to_be_scheduled', 'postponed', 'cancelled', 'completed', 'unknown')
  );

ALTER TABLE match_schedule_history
  DROP CONSTRAINT match_schedule_history_status_valid,
  ADD CONSTRAINT match_schedule_history_status_valid CHECK (
    status IN ('scheduled', 'to_be_scheduled', 'postponed', 'cancelled', 'completed', 'unknown')
  );
