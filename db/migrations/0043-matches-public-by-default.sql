-- D6: each match is public by default once it exists. Team publication and
-- explicit visibility overrides continue to control its public projection.
-- Preserve historical publication timestamps and initialize only missing ones.
UPDATE matches
SET published_at = transaction_timestamp()
WHERE published_at IS NULL;
