-- W9: administrative season lifecycle and a calendar that keeps date, time and
-- venue independent. Existing `scheduled_at` values stay authoritative for
-- legacy writers; the trigger derives the calendar parts in Europe/Rome, and a
-- date without a time deliberately leaves `scheduled_at` NULL instead of
-- inventing midnight.

ALTER TABLE seasons
  ADD COLUMN status varchar(16) NOT NULL DEFAULT 'active',
  ADD COLUMN archived_at timestamptz;
ALTER TABLE seasons
  ADD CONSTRAINT seasons_status_valid CHECK (status IN ('active', 'archived')),
  ADD CONSTRAINT seasons_archived_at_valid CHECK (
    (status = 'archived' AND archived_at IS NOT NULL)
    OR (status = 'active' AND archived_at IS NULL)
  );

ALTER TABLE matches
  ADD COLUMN scheduled_date date,
  ADD COLUMN scheduled_time varchar(5),
  ADD COLUMN schedule_revision integer NOT NULL DEFAULT 0;
ALTER TABLE matches
  ADD CONSTRAINT matches_scheduled_time_valid CHECK (
    scheduled_time IS NULL OR scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  ),
  ADD CONSTRAINT matches_schedule_revision_valid CHECK (schedule_revision >= 0);

-- Legacy history stored only the absolute timestamp. Keep the new parts so a
-- postponed slot remains readable after the current calendar is cleared.
ALTER TABLE match_schedule_history
  ADD COLUMN scheduled_date date,
  ADD COLUMN scheduled_time varchar(5),
  ADD COLUMN venue varchar(240),
  ADD COLUMN schedule_revision integer;
ALTER TABLE match_schedule_history
  ADD CONSTRAINT match_schedule_history_time_valid CHECK (
    scheduled_time IS NULL OR scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  );

UPDATE matches
SET scheduled_date = (scheduled_at AT TIME ZONE 'Europe/Rome')::date,
    scheduled_time = to_char(scheduled_at AT TIME ZONE 'Europe/Rome', 'HH24:MI')
WHERE scheduled_at IS NOT NULL;

UPDATE match_schedule_history
SET scheduled_date = (scheduled_at AT TIME ZONE 'Europe/Rome')::date,
    scheduled_time = to_char(scheduled_at AT TIME ZONE 'Europe/Rome', 'HH24:MI')
WHERE scheduled_at IS NOT NULL;

CREATE FUNCTION matches_sync_calendar_fields() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.scheduled_at IS NOT NULL THEN
      NEW.scheduled_date := (NEW.scheduled_at AT TIME ZONE 'Europe/Rome')::date;
      NEW.scheduled_time := to_char(NEW.scheduled_at AT TIME ZONE 'Europe/Rome', 'HH24:MI');
    ELSIF NEW.scheduled_date IS NOT NULL AND NEW.scheduled_time IS NOT NULL THEN
      NEW.scheduled_at := ((NEW.scheduled_date::text || ' ' || NEW.scheduled_time)::timestamp)
        AT TIME ZONE 'Europe/Rome';
    END IF;
  ELSIF NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at THEN
    -- Legacy and provider writers still send an absolute timestamp: it wins.
    IF NEW.scheduled_at IS NOT NULL THEN
      NEW.scheduled_date := (NEW.scheduled_at AT TIME ZONE 'Europe/Rome')::date;
      NEW.scheduled_time := to_char(NEW.scheduled_at AT TIME ZONE 'Europe/Rome', 'HH24:MI');
    ELSE
      NEW.scheduled_date := NULL;
      NEW.scheduled_time := NULL;
    END IF;
  ELSIF NEW.scheduled_date IS DISTINCT FROM OLD.scheduled_date
     OR NEW.scheduled_time IS DISTINCT FROM OLD.scheduled_time THEN
    IF NEW.scheduled_date IS NOT NULL AND NEW.scheduled_time IS NOT NULL THEN
      NEW.scheduled_at := ((NEW.scheduled_date::text || ' ' || NEW.scheduled_time)::timestamp)
        AT TIME ZONE 'Europe/Rome';
    ELSE
      NEW.scheduled_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER matches_sync_calendar_fields
BEFORE INSERT OR UPDATE OF scheduled_at, scheduled_date, scheduled_time ON matches
FOR EACH ROW EXECUTE FUNCTION matches_sync_calendar_fields();

CREATE TRIGGER match_schedule_history_sync_calendar_fields
BEFORE INSERT OR UPDATE OF scheduled_at, scheduled_date, scheduled_time ON match_schedule_history
FOR EACH ROW EXECUTE FUNCTION matches_sync_calendar_fields();

ALTER TABLE matches DROP CONSTRAINT scheduled_match_requires_date;
ALTER TABLE matches DROP CONSTRAINT tbd_match_has_no_date;
ALTER TABLE matches
  ADD CONSTRAINT scheduled_match_requires_date CHECK (
    status <> 'scheduled' OR scheduled_date IS NOT NULL
  ),
  ADD CONSTRAINT tbd_match_has_no_date CHECK (
    status <> 'to_be_scheduled' OR (scheduled_date IS NULL AND scheduled_time IS NULL)
  ),
  ADD CONSTRAINT match_time_requires_date CHECK (
    scheduled_time IS NULL OR scheduled_date IS NOT NULL
  );

CREATE INDEX matches_public_calendar_idx
  ON matches (published_at, scheduled_date, scheduled_time, id);
