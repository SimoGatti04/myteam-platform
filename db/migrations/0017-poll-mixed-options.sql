ALTER TABLE poll_candidates
  ALTER COLUMN player_id DROP NOT NULL,
  ADD COLUMN option_label text,
  ADD CONSTRAINT poll_candidates_option_valid CHECK (
    (player_id IS NOT NULL OR option_label IS NOT NULL)
    AND (option_label IS NULL OR length(btrim(option_label)) > 0)
  );

UPDATE poll_candidates c
SET option_label = p.display_name
FROM players p, polls
WHERE p.id = c.player_id AND polls.id = c.poll_id
  AND (polls.candidates_frozen_at IS NOT NULL OR polls.opens_at IS NOT NULL);
