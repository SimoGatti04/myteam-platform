ALTER TABLE polls ADD COLUMN recognition_match_ids uuid[];
ALTER TABLE polls ADD COLUMN recognition_scope_status text
  CHECK (recognition_scope_status IN ('captured', 'incomplete_dates'));
