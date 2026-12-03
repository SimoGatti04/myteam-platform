-- Reuse a permanent opponent record for each provider/imported participant.
-- The relationship is optional for manually entered participants and preserves
-- provider-specific names/logos on the competition participant itself.
ALTER TABLE competition_participants
  ADD COLUMN opponent_id uuid REFERENCES opponents(id) ON DELETE RESTRICT;

CREATE INDEX competition_participants_opponent_idx
  ON competition_participants (opponent_id)
  WHERE opponent_id IS NOT NULL;
