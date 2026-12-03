-- D4/W9 authoritative in-progress scoreboard.
-- Additive only: `match_results` remains the single persisted score datum for a
-- match. This migration decouples nothing in existing rows; it adds
--   1. a durable idempotency ledger for explicit LIVE score commands, so a
--      retried command returns the same receipt and a conflicting payload is
--      rejected without touching the score; and
--   2. a provenance pointer on `match_results` to the LIVE command that last
--      produced the current values.
-- Score commands never change `matches.status`; declaring the match sportingly
-- concluded remains an explicit, separate administrative action.

CREATE TABLE live_match_score_commands (
  command_id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL,
  match_id uuid NOT NULL REFERENCES matches(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL REFERENCES live_sessions(id) ON DELETE RESTRICT,
  client_id text NOT NULL,
  owner_subject text NOT NULL,
  team_score smallint NOT NULL,
  opponent_score smallint NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_match_score_commands_team_score_valid CHECK (team_score BETWEEN 0 AND 99),
  CONSTRAINT live_match_score_commands_opponent_score_valid CHECK (opponent_score BETWEEN 0 AND 99),
  CONSTRAINT live_match_score_commands_client_id_valid CHECK (length(client_id) BETWEEN 1 AND 200),
  CONSTRAINT live_match_score_commands_owner_valid CHECK (length(owner_subject) BETWEEN 1 AND 200)
);

CREATE INDEX live_match_score_commands_match_idx
  ON live_match_score_commands (match_id, applied_at DESC, command_id);

ALTER TABLE match_results
  ADD COLUMN live_command_id uuid REFERENCES live_match_score_commands(command_id) ON DELETE SET NULL;
