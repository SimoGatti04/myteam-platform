-- Provider calendars may expose a round identifier, but Core keeps the
-- attested phase and number as separate nullable values. A matchday is either
-- fully known or entirely absent; no scheduler, API or UI may guess it.
ALTER TABLE matches
  ADD COLUMN matchday_phase varchar(8),
  ADD COLUMN matchday_number smallint;

ALTER TABLE matches
  ADD CONSTRAINT matches_matchday_pair_valid CHECK (
    (matchday_phase IS NULL AND matchday_number IS NULL)
    OR (matchday_phase IS NOT NULL AND matchday_number IS NOT NULL)
  ),
  ADD CONSTRAINT matches_matchday_phase_valid CHECK (
    matchday_phase IS NULL OR matchday_phase IN ('andata', 'ritorno')
  ),
  ADD CONSTRAINT matches_matchday_number_valid CHECK (
    matchday_number IS NULL OR matchday_number BETWEEN 1 AND 999
  );

CREATE INDEX matches_public_matchday_idx
  ON matches (competition_id, matchday_phase, matchday_number, scheduled_date)
  WHERE archived_at IS NULL AND published_at IS NOT NULL;
