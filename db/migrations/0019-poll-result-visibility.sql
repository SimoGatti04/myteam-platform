ALTER TABLE polls ADD COLUMN result_visibility text NOT NULL DEFAULT 'hidden'
  CHECK (result_visibility IN ('hidden', 'full', 'winners'));
UPDATE polls SET result_visibility = 'full' WHERE status = 'announced';
