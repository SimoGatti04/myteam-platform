ALTER TABLE polls ADD COLUMN voter_cookie_key bytea NOT NULL
  DEFAULT (uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));

UPDATE polls SET vote_mode = 'anonymous' WHERE vote_mode <> 'anonymous';
ALTER TABLE polls ADD CONSTRAINT polls_anonymous_vote_only CHECK (vote_mode = 'anonymous');

UPDATE poll_votes SET voter_name = NULL WHERE voter_name IS NOT NULL;
ALTER TABLE poll_votes ADD CONSTRAINT poll_votes_no_voter_name CHECK (voter_name IS NULL);
