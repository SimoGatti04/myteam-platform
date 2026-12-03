-- Additive fields for the CSI snapshot. Existing assets and schedules are preserved.
ALTER TABLE opponents ADD COLUMN crest_url text;
ALTER TABLE matches ADD COLUMN venue varchar(240);
