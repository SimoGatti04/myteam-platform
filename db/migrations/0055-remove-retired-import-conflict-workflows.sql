BEGIN;

DROP TABLE IF EXISTS provider_conflicts;

ALTER TABLE provider_sync_runs
  DROP CONSTRAINT IF EXISTS provider_sync_runs_counts_valid,
  DROP COLUMN IF EXISTS conflict_count,
  ADD CONSTRAINT provider_sync_runs_applied_count_valid CHECK (applied_count >= 0);

DROP TABLE IF EXISTS csi_import_runs;
DROP TABLE IF EXISTS csi_import_previews;
DROP TABLE IF EXISTS csi_external_ids;
DROP TABLE IF EXISTS csi_source_bindings;

COMMIT;
