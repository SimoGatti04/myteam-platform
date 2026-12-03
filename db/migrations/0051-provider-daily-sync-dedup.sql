-- Ensure concurrent API replicas cannot execute more than one scheduled
-- provider run per binding and Europe/Rome calendar day.
CREATE UNIQUE INDEX provider_sync_runs_scheduled_day_unique
  ON provider_sync_runs (binding_id, dedup_key)
  WHERE trigger = 'scheduled'
    AND dedup_key ~ '^scheduled:[0-9]{4}-[0-9]{2}-[0-9]{2}$';
