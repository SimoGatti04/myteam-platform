-- A5.1/A5.5: persisted competition scoring rules and auditable point adjustments.
CREATE TABLE competition_rule_sets (
  competition_id uuid PRIMARY KEY REFERENCES competitions(id) ON DELETE RESTRICT,
  points_win integer NOT NULL DEFAULT 3,
  points_draw integer NOT NULL DEFAULT 1,
  points_loss integer NOT NULL DEFAULT 0,
  tiebreak_priority jsonb NOT NULL DEFAULT '["goal_difference","goals_for","wins","head_to_head"]'::jsonb,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT competition_rule_sets_tiebreak_array CHECK (jsonb_typeof(tiebreak_priority) = 'array'),
  CONSTRAINT competition_rule_sets_actor_nonblank CHECK (length(btrim(updated_by)) > 0)
);

INSERT INTO competition_rule_sets (competition_id, updated_by)
SELECT id, 'system:migration-0028' FROM competitions;

CREATE TABLE competition_point_adjustments (
  id uuid PRIMARY KEY,
  competition_id uuid NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  participant_id uuid NOT NULL,
  points_delta integer NOT NULL,
  reason varchar(500) NOT NULL,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT competition_point_adjustments_reason_nonblank CHECK (length(btrim(reason)) > 0),
  CONSTRAINT competition_point_adjustments_actor_nonblank CHECK (length(btrim(actor)) > 0),
  CONSTRAINT competition_point_adjustments_participant_fk
    FOREIGN KEY (competition_id, participant_id)
    REFERENCES competition_participants (competition_id, id) ON DELETE RESTRICT
);
CREATE INDEX competition_point_adjustments_scope_idx
  ON competition_point_adjustments (competition_id, participant_id, created_at, id);
