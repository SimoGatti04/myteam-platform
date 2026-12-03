import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { retainClosedPollBallots } from "../../src/platform/poll-retention.js";

function fakeQueryable(result: { polls_processed: number; ballots_deleted: number }) {
  let capturedSql = "";
  let capturedValues: unknown[] = [];
  return {
    client: {
      query: (async (sql: string, values?: unknown[]) => {
        capturedSql = sql;
        capturedValues = values ?? [];
        return { rows: [result], rowCount: 1 };
      }) as unknown as PoolClient["query"],
    } as Pick<PoolClient, "query">,
    inspect: () => ({ sql: capturedSql, values: capturedValues }),
  };
}

test("retention archives only anonymous option totals before deleting expired ballots", async () => {
  const fake = fakeQueryable({ polls_processed: 2, ballots_deleted: 7 });
  const now = new Date("2026-11-19T12:00:00.000Z");

  const result = await retainClosedPollBallots(fake.client, now);

  assert.deepEqual(result, { pollsProcessed: 2, ballotsDeleted: 7 });
  const { sql, values } = fake.inspect();
  assert.deepEqual(values, ["2026-11-19T12:00:00.000Z"]);
  assert.match(sql, /status IN \('closed', 'announced', 'cancelled'\)/);
  assert.match(sql, /closed_at <= \$1::timestamptz - interval '3 months'/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /count\(\*\)::bigint/);
  assert.match(sql, /ON CONFLICT \(poll_id, candidate_id\) DO UPDATE/);
  assert.match(sql, /DELETE FROM poll_votes/);
  assert.doesNotMatch(sql, /voter_key_hash|voter_name/);
});

test("retention reports empty work without inventing ballot totals", async () => {
  const fake = fakeQueryable({ polls_processed: 0, ballots_deleted: 0 });

  assert.deepEqual(await retainClosedPollBallots(fake.client, new Date("2026-11-19T00:00:00.000Z")), {
    pollsProcessed: 0,
    ballotsDeleted: 0,
  });
});
