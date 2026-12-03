BEGIN;

-- Visibility is now explicit hiding only; missing facts stay NULL or absent.
DELETE FROM visibility_overrides WHERE mode = 'missing';

ALTER TABLE visibility_overrides
  DROP CONSTRAINT visibility_overrides_mode_check;

ALTER TABLE visibility_overrides
  ADD CONSTRAINT visibility_overrides_mode_check CHECK (mode = 'hidden');

COMMIT;
