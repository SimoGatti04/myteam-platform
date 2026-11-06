import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Fastify from "fastify";
import { Pool, type QueryResultRow } from "pg";

import { applyMigrations } from "../../src/persistence/migrate.js";
import {
  PublicTeamVisibilityError,
  loadAdminStatsSource,
  loadPublicStats,
  loadStatsSource,
  type StatsPool,
  type StatsPoolClient,
} from "../../src/platform/stats-read-model.js";
import { registerPublicStatsRoutes } from "../../src/platform/stats-routes.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const coreVotingMigrationPath = process.env.CORE_VOTING_MIGRATION_PATH;

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; run `pnpm db:up` and copy .env.example to .env");
}
if (testDatabaseUrl && !coreVotingMigrationPath) {
  throw new Error(
    "CORE_VOTING_MIGRATION_PATH is required for PostgreSQL integration; point it at Core migration 0003",
  );
}

const SEASON_ID = "11111111-1111-4111-8111-111111111111";
const LEAGUE_ID = "22222222-2222-4222-8222-222222222222";
const FRIENDLY_COMPETITION_ID = "33333333-3333-4333-8333-333333333333";
const OPPONENT_ID = "44444444-4444-4444-8444-444444444444";
const OFFICIAL_MATCH_ID = "55555555-5555-4555-8555-555555555551";
const FRIENDLY_MATCH_ID = "55555555-5555-4555-8555-555555555552";
const UNPUBLISHED_MATCH_ID = "55555555-5555-4555-8555-555555555553";
const MISSING_RESULT_MATCH_ID = "55555555-5555-4555-8555-555555555554";
const SCHEDULED_MATCH_ID = "55555555-5555-4555-8555-555555555555";
const PLAYER_SCORER = "66666666-6666-4666-8666-666666666661";
const PLAYER_ASSIST = "66666666-6666-4666-8666-666666666662";
const PLAYER_CARD = "66666666-6666-4666-8666-666666666663";
const PLAYER_FRIENDLY = "66666666-6666-4666-8666-666666666664";
const PLAYER_UNPUBLISHED = "66666666-6666-4666-8666-666666666665";

class TeamVisibilityHookPool implements StatsPool {
  readonly queries: string[] = [];
  hookFired = false;

  constructor(
    private readonly pool: Pool,
    private readonly onTeamVisibilityRead: () => Promise<void>,
  ) {}

  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }> {
    this.queries.push(text);
    return this.pool.query<R>(text, values as unknown[]);
  }

  async connect(): Promise<StatsPoolClient> {
    const client = await this.pool.connect();
    return {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[],
      ): Promise<{ rows: R[] }> => {
        this.queries.push(text);
        const result = await client.query<R>(text, values as unknown[]);
        if (
          !this.hookFired &&
          text.includes("FROM team_profile") &&
          !text.includes("team_profile tp")
        ) {
          this.hookFired = true;
          await this.onTeamVisibilityRead();
        }
        return { rows: result.rows };
      },
      release: () => client.release(),
    };
  }
}

interface ScopedDatabase {
  adminPool: Pool;
  scopedPool: Pool;
  schema: string;
  cleanup: () => Promise<void>;
}

async function createScopedDatabase(): Promise<ScopedDatabase> {
  const databaseUrl = new URL(testDatabaseUrl!);
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
  assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  const schema = `stats_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const scopedPool = new Pool({
    connectionString: testDatabaseUrl,
    options: `-c search_path=${schema}`,
  });
  await applyMigrations(scopedPool);
  if (!coreVotingMigrationPath) {
    throw new Error("CORE_VOTING_MIGRATION_PATH is required for the unified test schema");
  }
  await scopedPool.query(await readFile(coreVotingMigrationPath, "utf8"));

  return {
    adminPool,
    scopedPool,
    schema,
    cleanup: async () => {
      await scopedPool.end().catch(() => {});
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await adminPool.end().catch(() => {});
    },
  };
}

async function seedBaseData(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO seasons (id, label, starts_on, ends_on)
     VALUES ($1, '2026/27', '2026-08-01', '2027-06-30')`,
    [SEASON_ID],
  );
  await pool.query(
    `INSERT INTO team_profile (id, name, crest_url, published_at)
     VALUES (1, 'MAPI', 'https://example.invalid/crest.png', now())`,
  );
  await pool.query(
    `INSERT INTO opponents (id, name) VALUES ($1, 'Avversaria')`,
    [OPPONENT_ID],
  );
  await pool.query(
    `INSERT INTO competitions (id, name, category, is_official) VALUES
       ($1, 'Campionato', 'league', true),
       ($2, 'Amichevoli', 'friendly', false)`,
    [LEAGUE_ID, FRIENDLY_COMPETITION_ID],
  );
  await pool.query(
    `INSERT INTO players (id, display_name) VALUES
       ($1, 'Mario Rossi'),
       ($2, 'Luigi Bianchi'),
       ($3, 'Giuseppe Verdi'),
       ($4, 'Marco Neri'),
       ($5, 'Alex Ex')`,
    [PLAYER_SCORER, PLAYER_ASSIST, PLAYER_CARD, PLAYER_FRIENDLY, PLAYER_UNPUBLISHED],
  );

  await pool.query(
    `INSERT INTO matches
       (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at)
     VALUES
       ($1, $6, $7, $8, true,  '2026-10-10T15:00:00Z', 'completed', now()),
       ($2, $6, $7, $9, false, '2026-10-17T15:00:00Z', 'completed', now()),
       ($3, $6, $7, $8, true,  '2026-10-24T15:00:00Z', 'completed', NULL),
       ($4, $6, $7, $8, true,  '2026-11-01T15:00:00Z', 'completed', now()),
       ($5, $6, $7, $8, true,  '2026-12-01T15:00:00Z', 'scheduled', now())`,
    [
      OFFICIAL_MATCH_ID,
      FRIENDLY_MATCH_ID,
      UNPUBLISHED_MATCH_ID,
      MISSING_RESULT_MATCH_ID,
      SCHEDULED_MATCH_ID,
      SEASON_ID,
      OPPONENT_ID,
      LEAGUE_ID,
      FRIENDLY_COMPETITION_ID,
    ],
  );

  await pool.query(
    `INSERT INTO match_results (match_id, team_score, opponent_score, recorded_by)
     VALUES
       ($1, 2, 1, 'test'),
       ($2, 5, 0, 'test'),
       ($3, 3, 0, 'test')`,
    [OFFICIAL_MATCH_ID, FRIENDLY_MATCH_ID, UNPUBLISHED_MATCH_ID],
  );

  await pool.query(
    `INSERT INTO match_events
       (id, match_id, kind, team_side, period, minute, player_id, assist_player_id, recorded_by)
     VALUES
       ('77777777-7777-4777-8777-777777777771', $1, 'goal', 'team', 1, 10, $4, $5, 'test'),
       ('77777777-7777-4777-8777-777777777772', $1, 'yellow_card', 'team', 2, 55, $6, NULL, 'test'),
       ('77777777-7777-4777-8777-777777777773', $2, 'goal', 'team', 1, 20, $7, NULL, 'test'),
       ('77777777-7777-4777-8777-777777777774', $3, 'goal', 'team', 1, 30, $8, NULL, 'test')`,
    [
      OFFICIAL_MATCH_ID,
      FRIENDLY_MATCH_ID,
      UNPUBLISHED_MATCH_ID,
      PLAYER_SCORER,
      PLAYER_ASSIST,
      PLAYER_CARD,
      PLAYER_FRIENDLY,
      PLAYER_UNPUBLISHED,
    ],
  );
}

async function seedAnnouncedAwards(pool: Pool): Promise<void> {
  const potmPollId = "88888888-8888-4888-8888-888888888881";
  const pomPollId = "88888888-8888-4888-8888-888888888882";
  const genericPollId = "88888888-8888-4888-8888-888888888883";
  await pool.query(
    `INSERT INTO polls
       (id, kind, title, status, match_id, period_start, period_end, announced_at, created_by)
     VALUES
       ($1, 'potm', 'POTM test', 'announced', $4, NULL, NULL, now(), 'test'),
       ($2, 'player_of_month', 'POM test', 'announced', NULL, '2026-10-01', '2026-10-31', now(), 'test'),
       ($3, 'generic', 'Generic test', 'announced', NULL, NULL, NULL, now(), 'test')`,
    [potmPollId, pomPollId, genericPollId, OFFICIAL_MATCH_ID],
  );
  await pool.query(
    `INSERT INTO poll_candidates (id, poll_id, player_id, sort_order) VALUES
       ('99999999-9999-4999-8999-999999999991', $1, $4, 0),
       ('99999999-9999-4999-8999-999999999992', $1, $5, 1),
       ('99999999-9999-4999-8999-999999999993', $2, $4, 0),
       ('99999999-9999-4999-8999-999999999994', $3, $4, 0)`,
    [potmPollId, pomPollId, genericPollId, PLAYER_SCORER, PLAYER_ASSIST],
  );
  await pool.query(
    `INSERT INTO poll_winners (poll_id, candidate_id) VALUES
       ($1, '99999999-9999-4999-8999-999999999991'),
       ($1, '99999999-9999-4999-8999-999999999992'),
       ($2, '99999999-9999-4999-8999-999999999993'),
       ($3, '99999999-9999-4999-8999-999999999994')`,
    [potmPollId, pomPollId, genericPollId],
  );
}

test(
  "PostgreSQL read model maps real results/events and fails closed on missing lineups",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const db = await createScopedDatabase();
    try {
      await seedBaseData(db.scopedPool);

      const source = await loadStatsSource(db.scopedPool);
      assert.equal(source.matches.length, 2);
      assert.equal(source.matches.every((match) => match.rosterCoverage === "result_only"), true);
      assert.equal(source.diagnostics.matchesRead, 2);
      assert.equal(source.diagnostics.matchesWithResult, 1);
      assert.equal(source.diagnostics.matchesMissingResult, 1);
      assert.equal(source.diagnostics.resultCoverage, "partial");
      assert.equal(source.diagnostics.awardsCoverage, "announced_polls");

      const publicResult = await loadPublicStats(db.scopedPool);
      assert.equal(publicResult.aggregate.team.matchesPlayed, 1);
      assert.equal(publicResult.aggregate.team.goalsFor, 2);
      assert.equal(publicResult.aggregate.team.goalsAgainst, 1);
      assert.equal(publicResult.aggregate.coverage.totalCompletedMatches, 2);
      assert.equal(publicResult.aggregate.coverage.hasCompleteRosterCoverage, false);
      assert.equal(publicResult.quality.resultCoverage, "partial");
      assert.equal(publicResult.quality.appearances, "event_derived_only");
      assert.equal(publicResult.quality.appearancesAreComplete, false);

      const scorer = publicResult.aggregate.players.find((p) => p.playerId === PLAYER_SCORER);
      const card = publicResult.aggregate.players.find((p) => p.playerId === PLAYER_CARD);
      assert.equal(scorer?.goals, 1);
      assert.equal(scorer?.appearances, 1);
      assert.equal(card?.yellowCards, 1);
      assert.equal(card?.appearances, 1);

      // Assist and minute are never selected by the stats read model.
      assert.equal(publicResult.aggregate.players.some((p) => p.playerId === PLAYER_ASSIST), false);
      assert.doesNotMatch(JSON.stringify(publicResult), /assist|minute/i);

      const withFriendlies = await loadStatsSource(db.scopedPool, { includeFriendlies: true });
      assert.equal(withFriendlies.matches.length, 3);
      assert.equal(withFriendlies.matches.some((m) => m.id === FRIENDLY_MATCH_ID), true);
      assert.equal(withFriendlies.matches.some((m) => m.id === UNPUBLISHED_MATCH_ID), false);

      // P1 privacy regression: a hostile extra option cannot switch the public
      // loader to unpublished rows, even though the property exists at runtime.
      const hostilePublic = await loadStatsSource(
        db.scopedPool,
        { publishedOnly: false } as never,
      );
      assert.equal(hostilePublic.matches.some((m) => m.id === UNPUBLISHED_MATCH_ID), false);
      assert.equal(hostilePublic.matches.every((m) => m.rosterCoverage === "result_only"), true);

      const hostilePublicAggregate = await loadPublicStats(
        db.scopedPool,
        { publishedOnly: false } as never,
      );
      assert.equal(
        hostilePublicAggregate.aggregate.players.some((p) => p.playerId === PLAYER_UNPUBLISHED),
        false,
      );
      assert.equal(hostilePublicAggregate.aggregate.team.goalsFor, 2);

      // Separate, intentionally named diagnostics loader for an authenticated
      // admin boundary. It is not mounted by the public route.
      const adminDiagnostics = await loadAdminStatsSource(db.scopedPool);
      assert.equal(adminDiagnostics.matches.some((m) => m.id === UNPUBLISHED_MATCH_ID), true);
      assert.equal(adminDiagnostics.matches.some((m) => m.id === SCHEDULED_MATCH_ID), false);
      assert.equal(adminDiagnostics.matches.some((m) => m.id === FRIENDLY_MATCH_ID), false);

      const statsApp = Fastify({ logger: false });
      registerPublicStatsRoutes(statsApp, db.scopedPool);
      await statsApp.ready();
      try {
        const hostileRoute = await statsApp.inject({
          method: "GET",
          url: "/api/v1/public/stats?publishedOnly=false",
        });
        assert.equal(hostileRoute.statusCode, 400);
        assert.doesNotMatch(hostileRoute.body, /Mario Rossi|recordedMatches/);

        const publicRoute = await statsApp.inject({
          method: "GET",
          url: "/api/v1/public/stats",
        });
        assert.equal(publicRoute.statusCode, 200);
        const publicBody = publicRoute.json();
        assert.equal(publicBody.scope.publishedOnly, true);
        assert.equal(publicBody.scope.officialOnly, true);
        assert.equal(
          publicBody.players.some((player: { playerId: string }) => player.playerId === PLAYER_UNPUBLISHED),
          false,
        );
        assert.doesNotMatch(publicRoute.body, new RegExp(PLAYER_UNPUBLISHED));
        assert.doesNotMatch(publicRoute.body, /assist|minute|match_events/i);
      } finally {
        await statsApp.close();
      }
    } finally {
      await db.cleanup();
    }
  },
);

test(
  "public stats fail closed when a published match belongs to an unpublished team",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const db = await createScopedDatabase();
    try {
      await seedBaseData(db.scopedPool);
      await db.scopedPool.query("UPDATE team_profile SET published_at = NULL WHERE id = 1");

      await assert.rejects(
        loadStatsSource(db.scopedPool),
        (error: unknown) =>
          error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
      );
      await assert.rejects(
        loadPublicStats(db.scopedPool, { publishedOnly: false } as never),
        (error: unknown) =>
          error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
      );

      // Admin diagnostics remain separately usable and can see unpublished rows.
      const adminDiagnostics = await loadAdminStatsSource(db.scopedPool);
      assert.equal(adminDiagnostics.matches.some((m) => m.id === UNPUBLISHED_MATCH_ID), true);

      const statsApp = Fastify({ logger: false });
      registerPublicStatsRoutes(statsApp, db.scopedPool);
      await statsApp.ready();
      try {
        const response = await statsApp.inject({ method: "GET", url: "/api/v1/public/stats" });
        assert.equal(response.statusCode, 404);
        assert.deepEqual(response.json(), { error: "public_team_not_found" });
        assert.doesNotMatch(response.body, /Mario Rossi|recordedMatches|match-win/i);
      } finally {
        await statsApp.close();
      }

      // Publishing the team enables the same public read model without restart.
      await db.scopedPool.query("UPDATE team_profile SET published_at = now() WHERE id = 1");
      const publishedAgain = await loadPublicStats(db.scopedPool);
      assert.equal(publishedAgain.aggregate.team.goalsFor, 2);
    } finally {
      await db.cleanup();
    }
  },
);

test(
  "public stats distinguishes a missing team profile and returns no data",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const db = await createScopedDatabase();
    try {
      await seedBaseData(db.scopedPool);
      await db.scopedPool.query("DELETE FROM team_profile WHERE id = 1");

      await assert.rejects(
        loadStatsSource(db.scopedPool),
        (error: unknown) =>
          error instanceof PublicTeamVisibilityError && error.reason === "missing",
      );

      const adminDiagnostics = await loadAdminStatsSource(db.scopedPool);
      assert.equal(adminDiagnostics.matches.length, 3);

      const statsApp = Fastify({ logger: false });
      registerPublicStatsRoutes(statsApp, db.scopedPool);
      await statsApp.ready();
      try {
        const response = await statsApp.inject({ method: "GET", url: "/api/v1/public/stats" });
        assert.equal(response.statusCode, 404);
        assert.deepEqual(response.json(), { error: "public_team_not_found" });
      } finally {
        await statsApp.close();
      }
    } finally {
      await db.cleanup();
    }
  },
);

test(
  "team visibility and public data stay in one repeatable-read snapshot during a concurrent unpublish",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const db = await createScopedDatabase();
    try {
      await seedBaseData(db.scopedPool);

      let concurrentUnpublishCommitted = false;
      const hookedPool = new TeamVisibilityHookPool(db.scopedPool, async () => {
        // The public loader has already read the published team in its RR
        // snapshot. A separate connection now makes the team private.
        await db.scopedPool.query("UPDATE team_profile SET published_at = NULL WHERE id = 1");
        const visibility = await db.scopedPool.query<{ published_at: Date | null }>(
          "SELECT published_at FROM team_profile WHERE id = 1",
        );
        assert.equal(visibility.rows[0]?.published_at, null);
        concurrentUnpublishCommitted = true;
      });

      const source = await loadStatsSource(hookedPool);
      assert.equal(hookedPool.hookFired, true);
      assert.equal(concurrentUnpublishCommitted, true);
      // The first SELECT establishes the snapshot while the team is published.
      // A READ COMMITTED implementation would let the later EXISTS predicate see
      // the concurrent unpublish and return an empty, mixed projection instead.
      assert.equal(source.matches.length, 2);
      assert.equal(source.matches.some((match) => match.id === OFFICIAL_MATCH_ID), true);
      assert.equal(source.matches.some((match) => match.id === UNPUBLISHED_MATCH_ID), false);
      assert.ok(hookedPool.queries.some((query) => query.includes("FROM matches")));
      assert.ok(hookedPool.queries.some((query) => query.includes("FROM match_events")));

      // A fresh public read must observe the committed unpublish.
      await assert.rejects(
        loadPublicStats(db.scopedPool),
        (error: unknown) =>
          error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
      );

      // Control: show that this concurrent setup is discriminating. Under READ
      // COMMITTED, the later match statement sees the unpublish and returns no
      // rows; the production loader's REPEATABLE READ snapshot must not.
      await db.scopedPool.query("UPDATE team_profile SET published_at = now() WHERE id = 1");
      const control = await db.scopedPool.connect();
      try {
        await control.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
        const beforeUnpublish = await control.query(
          "SELECT published_at FROM team_profile WHERE id = 1",
        );
        assert.notEqual(beforeUnpublish.rows[0]?.published_at, null);
        await db.scopedPool.query("UPDATE team_profile SET published_at = NULL WHERE id = 1");
        const readCommittedMatches = await control.query(
          `SELECT m.id
           FROM matches m
           LEFT JOIN match_results r ON r.match_id = m.id
           WHERE m.status = 'completed'
             AND m.published_at IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM team_profile tp
               WHERE tp.id = 1 AND tp.published_at IS NOT NULL
             )
             AND m.is_official = true`,
        );
        assert.equal(readCommittedMatches.rows.length, 0);
      } finally {
        await control.query("ROLLBACK").catch(() => {});
        control.release();
      }
    } finally {
      await db.cleanup();
    }
  },
);

test(
  "unified migrations 0001-0003 map Core @3be200a announced poll winners",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    const db = await createScopedDatabase();
    try {
      await seedBaseData(db.scopedPool);
      await seedAnnouncedAwards(db.scopedPool);

      const source = await loadStatsSource(db.scopedPool);
      assert.equal(source.diagnostics.awardsCoverage, "announced_polls");
      assert.equal(source.awards.length, 3);
      assert.equal(source.awards.every((award) => award.isOfficialMatch === true), true);
      assert.equal(source.awards.filter((award) => award.kind === "potm").length, 2);
      assert.equal(source.awards.filter((award) => award.kind === "potm").every((award) => award.isSharedWinner), true);
      assert.equal(source.awards.some((award) => award.kind === "player_of_month"), true);

      const competitionScoped = await loadStatsSource(db.scopedPool, { competitionId: LEAGUE_ID });
      assert.equal(competitionScoped.awards.length, 2);
      assert.equal(competitionScoped.awards.every((award) => award.kind === "potm"), true);

      const publicResult = await loadPublicStats(db.scopedPool);
      const scorer = publicResult.aggregate.players.find((p) => p.playerId === PLAYER_SCORER);
      assert.equal(scorer?.potmCount, 1);
      assert.equal(scorer?.playerOfTheMonthCount, 1);
      assert.equal(scorer?.totalAwards, 2);

      // Real poll/award joins are also gated by team visibility. The admin
      // diagnostics path remains separately available.
      await db.scopedPool.query("UPDATE team_profile SET published_at = NULL WHERE id = 1");
      await assert.rejects(
        loadPublicStats(db.scopedPool),
        (error: unknown) =>
          error instanceof PublicTeamVisibilityError && error.reason === "unpublished",
      );
      const adminWithAwards = await loadAdminStatsSource(db.scopedPool);
      assert.equal(adminWithAwards.awards.length, 3);
    } finally {
      await db.cleanup();
    }
  },
);
