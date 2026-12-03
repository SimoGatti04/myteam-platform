-- Provider matches can be archived with their history intact. Manually created
-- matches can be deleted; every row owned by a match cascades with that match.
-- The generic audit_events ledger intentionally has no match FK and survives.

ALTER TABLE matches
  ADD COLUMN archived_at timestamptz;

CREATE INDEX matches_active_season_schedule_idx
  ON matches (season_id, scheduled_date, scheduled_time, id)
  WHERE archived_at IS NULL;

-- Turn only the FK edges in the match-owned data graph into cascades. This
-- includes nested poll ballots/recognitions and LIVE receipts while leaving
-- shared players, seasons, competitions and opponents protected by RESTRICT.
DO $$
DECLARE
  constraint_row record;
  rewritten_definition text;
BEGIN
  FOR constraint_row IN
    WITH RECURSIVE match_owned_relations(relation_oid, path) AS (
      SELECT 'matches'::regclass::oid, ARRAY['matches'::regclass::oid]
      UNION ALL
      SELECT child.conrelid, owned.path || child.conrelid
      FROM match_owned_relations owned
      JOIN pg_constraint child
        ON child.confrelid = owned.relation_oid
       AND child.contype = 'f'
      WHERE NOT child.conrelid = ANY(owned.path)
    ), owned AS (
      SELECT DISTINCT relation_oid FROM match_owned_relations
    )
    SELECT constraint_ns.nspname AS schema_name,
           child_rel.relname AS table_name,
           fk.conname AS constraint_name,
           pg_get_constraintdef(fk.oid) AS definition
    FROM pg_constraint fk
    JOIN owned child_owned ON child_owned.relation_oid = fk.conrelid
    JOIN owned parent_owned ON parent_owned.relation_oid = fk.confrelid
    JOIN pg_class child_rel ON child_rel.oid = fk.conrelid
    JOIN pg_namespace constraint_ns ON constraint_ns.oid = child_rel.relnamespace
    WHERE fk.contype = 'f'
  LOOP
    -- pg_get_constraintdef omits the default `ON DELETE NO ACTION` on some
    -- PostgreSQL versions. Remove any declared action, then insert CASCADE
    -- before DEFERRABLE/NOT VALID (where present), or append it otherwise.
    rewritten_definition := regexp_replace(
      constraint_row.definition,
      ' ON DELETE (NO ACTION|RESTRICT|CASCADE|SET NULL( \([^)]*\))?|SET DEFAULT)',
      ''
    );
    IF rewritten_definition ~ ' (NOT )?DEFERRABLE' THEN
      rewritten_definition := regexp_replace(
        rewritten_definition,
        ' (NOT )?DEFERRABLE',
        ' ON DELETE CASCADE \1DEFERRABLE'
      );
    ELSIF rewritten_definition ~ ' NOT VALID$' THEN
      rewritten_definition := regexp_replace(
        rewritten_definition,
        ' NOT VALID$',
        ' ON DELETE CASCADE NOT VALID'
      );
    ELSE
      rewritten_definition := rewritten_definition || ' ON DELETE CASCADE';
    END IF;

    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I',
      constraint_row.schema_name, constraint_row.table_name, constraint_row.constraint_name);
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s',
      constraint_row.schema_name,
      constraint_row.table_name,
      constraint_row.constraint_name,
      rewritten_definition);
  END LOOP;
END $$;
