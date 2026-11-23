import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool, type QueryResult } from "pg";
import { PlatformService } from "../../src/platform/service.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; use a dedicated local *_test database");
}

test(
  "PostgreSQL poll retention archives anonymous totals and deletes only expired ballots",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const databaseUrl = new URL(testDatabaseUrl!);
    const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
    const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
    assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

    const adminPool = new Pool({ connectionString: testDatabaseUrl });
    const schema = `retention_${randomUUID().replaceAll("-", "")}`;
    let pool: Pool | undefined;
    try {
      await adminPool.query(`CREATE SCHEMA "${schema}"`);
      pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

      const expiredPollId = randomUUID();
      const expiredOptionA = randomUUID();
      const expiredOptionB = randomUUID();
      const recentPollId = randomUUID();
      const recentOptionId = randomUUID();
      const emptyPollId = randomUUID();
      const announcedPollId = randomUUID();
      const announcedOptionId = randomUUID();
      const cancelledPollId = randomUUID();
      const cancelledOptionId = randomUUID();
      const now = new Date();
      const expiredClosedAt = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000);
      const recentClosedAt = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const insertPoll = async (
        id: string,
        title: string,
        status: "closed" | "announced" | "cancelled",
        closedAt: Date,
        announcedAt: Date | null = null,
      ) => pool!.query(
        `INSERT INTO polls (id, kind, title, status, vote_mode, closed_at, announced_at, created_by)
         VALUES ($1, 'generic', $2, $3, 'anonymous', $4, $5, 'integration-test')`,
        [id, title, status, closedAt.toISOString(), announcedAt?.toISOString() ?? null],
      );
      await insertPoll(expiredPollId, "Expired poll", "closed", expiredClosedAt);
      await insertPoll(recentPollId, "Recent poll", "closed", recentClosedAt);
      await insertPoll(emptyPollId, "Expired empty poll", "closed", expiredClosedAt);
      await insertPoll(announcedPollId, "Expired announced poll", "announced", expiredClosedAt, expiredClosedAt);
      await insertPoll(cancelledPollId, "Expired cancelled poll", "cancelled", expiredClosedAt);

      const options = [
        [expiredOptionA, expiredPollId, 0, "Option A"],
        [expiredOptionB, expiredPollId, 1, "Option B"],
        [recentOptionId, recentPollId, 0, "Recent option"],
        [announcedOptionId, announcedPollId, 0, "Announced option"],
        [cancelledOptionId, cancelledPollId, 0, "Cancelled option"],
      ] as const;
      for (const [candidateId, pollId, sortOrder, label] of options) {
        await pool.query(
          "INSERT INTO poll_candidates (id, poll_id, player_id, sort_order, option_label) VALUES ($1, $2, NULL, $3, $4)",
          [candidateId, pollId, sortOrder, label],
        );
      }
      const ballots = [
        [expiredPollId, expiredOptionA, "a".repeat(64)],
        [expiredPollId, expiredOptionA, "b".repeat(64)],
        [expiredPollId, expiredOptionB, "c".repeat(64)],
        [recentPollId, recentOptionId, "d".repeat(64)],
        [announcedPollId, announcedOptionId, "e".repeat(64)],
        [cancelledPollId, cancelledOptionId, "f".repeat(64)],
      ] as const;
      for (const [pollId, candidateId, voterKeyHash] of ballots) {
        await pool.query(
          "INSERT INTO poll_votes (id, poll_id, candidate_id, voter_key_hash) VALUES ($1, $2, $3, $4)",
          [randomUUID(), pollId, candidateId, voterKeyHash],
        );
      }
      await pool.query(
        "INSERT INTO poll_vote_aggregates (poll_id, candidate_id, vote_count) VALUES ($1, $2, 2)",
        [expiredPollId, expiredOptionA],
      );

      const service = new PlatformService(pool);
      await service.processScheduledPolls();

      const expiredBallots = await pool.query(
        "SELECT count(*)::int AS count FROM poll_votes WHERE poll_id = $1",
        [expiredPollId],
      );
      assert.equal(expiredBallots.rows[0]?.count, 0);

      const aggregateRows = await pool.query<{ candidate_id: string; vote_count: number }>(
        `SELECT candidate_id, vote_count::int AS vote_count
         FROM poll_vote_aggregates WHERE poll_id = $1 ORDER BY candidate_id`,
        [expiredPollId],
      );
      assert.deepEqual(
        Object.fromEntries(aggregateRows.rows.map(({ candidate_id, vote_count }) => [candidate_id, vote_count])),
        { [expiredOptionA]: 4, [expiredOptionB]: 1 },
      );

      for (const [pollId, candidateId] of [
        [announcedPollId, announcedOptionId],
        [cancelledPollId, cancelledOptionId],
      ] as const) {
        const retentionStateResult: QueryResult<{ ballots: number; aggregate: number | null }> = await pool.query(
          `SELECT (SELECT count(*)::int FROM poll_votes WHERE poll_id = $1) AS ballots,
                  (SELECT vote_count::int FROM poll_vote_aggregates WHERE poll_id = $1 AND candidate_id = $2) AS aggregate`,
          [pollId, candidateId],
        );
        assert.deepEqual(retentionStateResult.rows[0], { ballots: 0, aggregate: 1 });
      }

      const recentBallots = await pool.query(
        "SELECT count(*)::int AS count FROM poll_votes WHERE poll_id = $1",
        [recentPollId],
      );
      assert.equal(recentBallots.rows[0]?.count, 1, "ballots inside the three-month window must remain live");
      const emptyPollState = await pool.query(
        `SELECT (SELECT count(*)::int FROM poll_votes WHERE poll_id = $1) AS ballots,
                (SELECT count(*)::int FROM poll_vote_aggregates WHERE poll_id = $1) AS aggregates`,
        [emptyPollId],
      );
      assert.deepEqual(emptyPollState.rows[0], { ballots: 0, aggregates: 0 });

      await service.processScheduledPolls();
      const repeatedAggregateRows = await pool.query<{ candidate_id: string; vote_count: number }>(
        `SELECT candidate_id, vote_count::int AS vote_count
         FROM poll_vote_aggregates WHERE poll_id = $1 ORDER BY candidate_id`,
        [expiredPollId],
      );
      assert.deepEqual(repeatedAggregateRows.rows, aggregateRows.rows, "a repeated retention pass must not duplicate archived totals");

      // A new pool and service instance model an API restart. Archived totals
      // must remain the authoritative vote count after the ballot rows vanish.
      const restartedPool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
      try {
        const restartedService = new PlatformService(restartedPool);
        const pollAfterRestart = await restartedService.getAdminPoll(expiredPollId);
        assert.equal(pollAfterRestart.totalVotes, 5);
        assert.deepEqual(
          Object.fromEntries(pollAfterRestart.candidates.map(({ id, voteCount }) => [id, voteCount])),
          { [expiredOptionA]: 4, [expiredOptionB]: 1 },
          "admin aggregates after restart must combine archived totals without ballot-level records",
        );
        assert.equal(pollAfterRestart.candidates.some((candidate) => "voterKeyHash" in candidate), false);
      } finally {
        await restartedPool.end();
      }
    } finally {
      await pool?.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  },
);
