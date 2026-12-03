-- W4/D4 owner revision 25/11/2026: a confirmed team score is a fact even when
-- scorer details are not yet known. Placeholder goal events keep the team goal
-- count aligned with the result without inventing a player identity.
-- They can later be attributed to a player or reconciled with provider events.

ALTER TABLE match_events
  DROP CONSTRAINT match_events_source_kind_valid,
  ADD CONSTRAINT match_events_source_kind_valid
    CHECK (source_kind IN (
      'admin_entry', 'admin_correction', 'live_command', 'external_official',
      'score_placeholder'
    ));

CREATE INDEX match_events_score_placeholder_idx
  ON match_events (match_id, kind, team_side)
  WHERE source_kind = 'score_placeholder' AND retired_at IS NULL;
