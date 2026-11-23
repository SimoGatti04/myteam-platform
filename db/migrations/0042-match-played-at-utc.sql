-- A4.5a point 3: the certain effective kickoff instant attested by a provider
-- lives in its own nullable column. It is never derived from `scheduled_at`,
-- the calendar date or a date-only `played_on`.
ALTER TABLE matches
  ADD COLUMN played_at_utc timestamptz;

CREATE INDEX matches_played_at_utc_idx
  ON matches (played_at_utc) WHERE played_at_utc IS NOT NULL;
