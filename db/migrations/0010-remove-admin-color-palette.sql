-- Owner decision 2026-11-12: team identity visuals belong to private per-instance code.
-- Name and crest remain admin-managed; the dynamic admin color palette is retired.
-- Migration is intentionally forward-only: existing color preferences are discarded.
-- Back up the database before applying to an installation with user data.
ALTER TABLE team_profile
  DROP COLUMN primary_color,
  DROP COLUMN secondary_color;
