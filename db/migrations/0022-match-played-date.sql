ALTER TABLE matches ADD COLUMN played_on date;
CREATE INDEX matches_played_on_idx ON matches (played_on) WHERE played_on IS NOT NULL;
