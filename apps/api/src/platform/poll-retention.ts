import type { PoolClient, QueryResultRow } from "pg";

export interface PollBallotRetentionResult {
  pollsProcessed: number;
  ballotsDeleted: number;
}

interface RetentionCountRow extends QueryResultRow {
  polls_processed: number;
  ballots_deleted: number;
}

/**
 * Archive aggregate totals and remove expired anonymous ballots.
 *
 * Call inside a transaction. The poll row lock serializes this with poll
 * reopen/close operations; `closed_at` is the most recent effective close.
 * The aggregate table intentionally stores only poll/option totals, without
 * any voter identifier or ballot-level data.
 */
export async function retainClosedPollBallots(
  client: Pick<PoolClient, "query">,
  now: Date = new Date(),
): Promise<PollBallotRetentionResult> {
  const result = await client.query<RetentionCountRow>(
    `WITH expired AS MATERIALIZED (
       SELECT id
       FROM polls
       WHERE status IN ('closed', 'announced', 'cancelled')
         AND closed_at IS NOT NULL
         AND closed_at <= $1::timestamptz - interval '3 months'
         AND EXISTS (SELECT 1 FROM poll_votes v WHERE v.poll_id = polls.id)
       ORDER BY closed_at, id
       FOR UPDATE SKIP LOCKED
     ), archived AS (
       INSERT INTO poll_vote_aggregates (poll_id, candidate_id, vote_count)
       SELECT v.poll_id, v.candidate_id, count(*)::bigint
       FROM poll_votes v
       JOIN expired e ON e.id = v.poll_id
       GROUP BY v.poll_id, v.candidate_id
       ON CONFLICT (poll_id, candidate_id) DO UPDATE
         SET vote_count = poll_vote_aggregates.vote_count + EXCLUDED.vote_count
       RETURNING poll_id
     ), deleted AS (
       DELETE FROM poll_votes v
       USING expired e
       WHERE v.poll_id = e.id
       RETURNING v.id
     )
     SELECT (SELECT count(*)::int FROM expired) AS polls_processed,
            (SELECT count(*)::int FROM deleted) AS ballots_deleted`,
    [now.toISOString()],
  );
  const row = result.rows[0];
  return {
    pollsProcessed: row?.polls_processed ?? 0,
    ballotsDeleted: row?.ballots_deleted ?? 0,
  };
}
