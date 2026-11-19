-- One logical CSI provider, two internal surfaces. A binding now stores either
-- the canonical web-html URL (unchanged) or the canonical `mobile-api`
-- calendar reference (`csi-mobile-api:incontro_list:<comitato>/<campionato>/<gruppo>/<girone>`).
-- Configuration only: it still neither fetches from CSI nor attests access rights.
ALTER TABLE csi_source_bindings DROP CONSTRAINT csi_source_bindings_source_url_valid;
ALTER TABLE csi_source_bindings DROP CONSTRAINT csi_source_bindings_team_namespace_valid;

ALTER TABLE csi_source_bindings ADD CONSTRAINT csi_source_bindings_source_url_valid CHECK (
  length(btrim(canonical_source_url)) BETWEEN 1 AND 2048
  AND (canonical_source_url LIKE 'https://%' OR canonical_source_url LIKE 'csi-mobile-api:incontro_list:%')
);

ALTER TABLE csi_source_bindings ADD CONSTRAINT csi_source_bindings_team_namespace_valid CHECK (
  our_team_namespace IN ('team-slug', 'daily-composite', 'crest-file', 'mobile-team-code')
);

-- The surface is decided by the reference format, never by a second column, so
-- the two can never disagree.
ALTER TABLE csi_source_bindings ADD CONSTRAINT csi_source_bindings_surface_consistency CHECK (
  (canonical_source_url LIKE 'https://%' AND our_team_namespace <> 'mobile-team-code')
  OR (canonical_source_url LIKE 'csi-mobile-api:incontro_list:%' AND our_team_namespace = 'mobile-team-code')
);
