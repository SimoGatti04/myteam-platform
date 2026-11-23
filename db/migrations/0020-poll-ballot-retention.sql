-- After ballot retention expires, keep only anonymous per-option totals.
-- This table contains no voter keys, ballot identifiers, or timestamps.
CREATE TABLE poll_vote_aggregates (
  poll_id uuid NOT NULL REFERENCES polls(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL,
  vote_count bigint NOT NULL CHECK (vote_count >= 0),
  PRIMARY KEY (poll_id, candidate_id),
  CONSTRAINT poll_vote_aggregates_candidate_in_poll
    FOREIGN KEY (candidate_id, poll_id)
    REFERENCES poll_candidates (id, poll_id) ON DELETE RESTRICT
);
