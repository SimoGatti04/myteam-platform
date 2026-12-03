-- Historical and client-submitted previews are explicitly non-applicable.
-- Only the server acquisition path may opt a newly created preview into
-- server_acquired after fetch and mapping have completed.
ALTER TABLE csi_import_previews
  ADD COLUMN provenance varchar(24) NOT NULL DEFAULT 'client_submitted';

ALTER TABLE csi_import_previews
  ADD CONSTRAINT csi_import_previews_provenance_valid
  CHECK (provenance IN ('client_submitted', 'server_acquired'));
