-- W11 owner revision 25/11/2026: the season roster has two explicit states,
-- active and archived. `archived_at` is the administrative archive marker;
-- `active_until` remains the legacy membership period end and is kept for
-- historical compatibility. Archived players are excluded from the active
-- roster, lineup initialization and the current public roster.

ALTER TABLE season_roster_memberships
  ADD COLUMN archived_at timestamptz;

-- Anything that already had a closed membership period is historical archive.
UPDATE season_roster_memberships
SET archived_at = COALESCE(active_until::timestamptz, created_at)
WHERE active_until IS NOT NULL;

CREATE INDEX season_roster_memberships_archived_idx
  ON season_roster_memberships (season_id, archived_at);
