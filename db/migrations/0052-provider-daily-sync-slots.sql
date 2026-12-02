ALTER TABLE provider_bindings
  ADD COLUMN daily_sync_times text[] NOT NULL DEFAULT ARRAY['23:00']::text[],
  ADD CONSTRAINT provider_bindings_daily_sync_times_format
    CHECK (
      cardinality(daily_sync_times) = 0 OR daily_sync_times::text ~
      '^\{([01][0-9]|2[0-3]):[0-5][0-9](,([01][0-9]|2[0-3]):[0-5][0-9])*\}$'
    );

CREATE UNIQUE INDEX provider_sync_runs_scheduled_slot_unique
  ON provider_sync_runs (binding_id, dedup_key)
  WHERE trigger = 'scheduled'
    AND dedup_key ~ '^scheduled:[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{2}:[0-9]{2}$';
