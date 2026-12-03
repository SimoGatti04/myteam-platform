-- `effective_date_unavailable` is 26 characters; keep the full domain value.
ALTER TABLE recognitions
  ALTER COLUMN match_scope_status TYPE varchar(32);
