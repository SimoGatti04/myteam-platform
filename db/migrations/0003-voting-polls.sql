-- Voting engine foundation: polls, manually selected candidates, one vote per
-- browser key, and manually announced winners.
-- Additive only: no existing table is altered.

CREATE TABLE polls (
  id uuid PRIMARY KEY,
  kind varchar(24) NOT NULL,
  title varchar(140) NOT NULL,
  description varchar(1000),
  status varchar(16) NOT NULL DEFAULT 'draft',
  vote_mode varchar(12) NOT NULL DEFAULT 'anonymous',
  match_id uuid REFERENCES matches(id) ON DELETE RESTRICT,
  period_start date,
  period_end date,
  opens_at timestamptz,
  closes_at timestamptz,
  candidates_frozen_at timestamptz,
  closed_at timestamptz,
  announced_at timestamptz,
  cover_image_url varchar(500),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT polls_kind_valid CHECK (kind IN ('potm', 'player_of_month', 'generic')),
  CONSTRAINT polls_status_valid CHECK (status IN ('draft', 'open', 'closed', 'announced', 'cancelled')),
  CONSTRAINT polls_vote_mode_valid CHECK (vote_mode IN ('anonymous', 'named')),
  CONSTRAINT polls_kind_context_valid CHECK (
    (kind = 'potm' AND match_id IS NOT NULL AND period_start IS NULL AND period_end IS NULL)
    OR (kind = 'player_of_month' AND match_id IS NULL AND period_start IS NOT NULL AND period_end IS NOT NULL)
    OR (kind = 'generic' AND match_id IS NULL AND period_start IS NULL AND period_end IS NULL)
  ),
  CONSTRAINT polls_period_valid CHECK (
    period_start IS NULL OR period_end IS NULL OR period_start <= period_end
  ),
  CONSTRAINT polls_window_valid CHECK (
    opens_at IS NULL OR closes_at IS NULL OR closes_at > opens_at
  ),
  CONSTRAINT polls_announced_at_required CHECK (status <> 'announced' OR announced_at IS NOT NULL),
  CONSTRAINT polls_frozen_implies_opened CHECK (
    candidates_frozen_at IS NULL OR status IN ('open', 'closed', 'announced', 'cancelled')
  )
);

CREATE INDEX polls_status_idx ON polls (status, created_at DESC);

CREATE TABLE poll_candidates (
  id uuid PRIMARY KEY,
  poll_id uuid NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  sort_order integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT poll_candidates_order_valid CHECK (sort_order >= 0),
  CONSTRAINT poll_candidates_player_unique UNIQUE (poll_id, player_id),
  CONSTRAINT poll_candidates_order_unique UNIQUE (poll_id, sort_order),
  CONSTRAINT poll_candidates_poll_id_unique UNIQUE (id, poll_id)
);

CREATE TABLE poll_votes (
  id uuid PRIMARY KEY,
  poll_id uuid NOT NULL REFERENCES polls(id) ON DELETE RESTRICT,
  candidate_id uuid NOT NULL,
  voter_key_hash char(64) NOT NULL,
  voter_name varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT poll_votes_candidate_in_poll FOREIGN KEY (candidate_id, poll_id)
    REFERENCES poll_candidates (id, poll_id) ON DELETE RESTRICT,
  CONSTRAINT poll_votes_one_per_voter UNIQUE (poll_id, voter_key_hash),
  CONSTRAINT poll_votes_named_requires_name CHECK (voter_name IS NULL OR length(btrim(voter_name)) > 0),
  CONSTRAINT poll_votes_hash_is_sha256 CHECK (voter_key_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX poll_votes_poll_candidate_idx ON poll_votes (poll_id, candidate_id);

-- Winners are candidates of the same poll; shared wins are multiple rows.
CREATE TABLE poll_winners (
  poll_id uuid NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL,
  PRIMARY KEY (poll_id, candidate_id),
  CONSTRAINT poll_winners_candidate_in_poll FOREIGN KEY (candidate_id, poll_id)
    REFERENCES poll_candidates (id, poll_id) ON DELETE RESTRICT
);
