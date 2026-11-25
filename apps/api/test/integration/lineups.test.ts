import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { DomainError } from "../../src/platform/errors.js";
import {
  getMatchLineup,
  initializeMatchLineup,
  patchMatchLineup,
  getPlayerOfMonthLineupEligibility,
  getPotmLineupEligibility,
  replaceMatchLineup,
  validateManualCandidateSelection,
} from "../../src/platform/lineups.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (!testDatabaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required; run `pnpm db:up` and copy .env.example to .env");
}

interface PgContext {
  pool: Pool;
  cleanup: () => Promise<void>;
}

async function withPg(run: (context: PgContext) => Promise<void>): Promise<void> {
  const databaseUrl = new URL(testDatabaseUrl!);
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
  assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());
    await run({ pool, cleanup: async () => {} });
  } finally {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
}

async function insertPlayer(pool: Pool, displayName: string): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO players (id, display_name) VALUES ($1, $2)", [id, displayName]);
  return id;
}

async function insertSeason(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1, $2, '2026-08-01', '2027-06-30')",
    [id, `Season ${id.slice(0, 8)}`],
  );
  return id;
}

async function insertOpponent(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO opponents (id, name) VALUES ($1, $2)", [id, `Opponent ${id.slice(0, 8)}`]);
  return id;
}

async function insertCompetition(
  pool: Pool,
  category: "league" | "cup" | "friendly",
  isOfficial: boolean,
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO competitions (id, name, category, is_official) VALUES ($1, $2, $3, $4)",
    [id, `Competition ${id.slice(0, 8)}`, category, isOfficial],
  );
  return id;
}

async function insertMatch(
  pool: Pool,
  input: {
    seasonId: string;
    opponentId: string;
    competitionId: string | null;
    isOfficial: boolean;
    scheduledAt: string | null;
    status: "scheduled" | "to_be_scheduled" | "postponed" | "cancelled" | "completed";
  },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO matches
      (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.seasonId,
      input.opponentId,
      input.competitionId,
      input.isOfficial,
      input.scheduledAt,
      input.status,
    ],
  );
  return id;
}

function domainCode(error: unknown): string {
  assert.ok(error instanceof DomainError);
  return error.code;
}

const actor = { subject: "admin-user-1" };

test(
  "PostgreSQL lineups: immutable revisions, current lineup and audit trail",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    await withPg(async ({ pool }) => {
      const seasonId = await insertSeason(pool);
      const opponentId = await insertOpponent(pool);
      const leagueId = await insertCompetition(pool, "league", true);
      const matchId = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-05T15:00:00Z",
        status: "completed",
      });
      const playerA = await insertPlayer(pool, "Alice");
      const playerB = await insertPlayer(pool, "Bruno");
      const playerC = await insertPlayer(pool, "Carla");

      const concurrentCreateMatch = await insertMatch(pool, {
        seasonId, opponentId, competitionId: leagueId, isOfficial: true,
        scheduledAt: "2026-10-06T15:00:00Z", status: "scheduled",
      });
      const concurrentCreates = await Promise.allSettled([
        replaceMatchLineup(pool, { matchId: concurrentCreateMatch, expectedRevision: 0, playerIds: [playerA], actor }),
        replaceMatchLineup(pool, { matchId: concurrentCreateMatch, expectedRevision: 0, playerIds: [playerB], actor }),
      ]);
      assert.equal(concurrentCreates.filter((result) => result.status === "fulfilled").length, 1);
      const createConflict = concurrentCreates.find((result) => result.status === "rejected");
      assert.ok(createConflict && createConflict.status === "rejected");
      assert.equal(domainCode(createConflict.reason), "lineup_revision_conflict");
      assert.deepEqual((await getMatchLineup(pool, concurrentCreateMatch))?.revision, 1);

      const concurrentAudit = await pool.query<{ operation: string; event_count: string }>(
        `SELECT ae.operation, count(*)::text AS event_count
         FROM audit_events ae
         JOIN match_lineups ml ON ml.id::text = ae.entity_id
         WHERE ae.entity_type = 'match_lineup' AND ml.match_id = $1
         GROUP BY ae.operation`,
        [concurrentCreateMatch],
      );
      assert.deepEqual(concurrentAudit.rows, [{ operation: "match_lineup_create", event_count: "1" }]);

      const first = await replaceMatchLineup(pool, {
        matchId,
        expectedRevision: 0,
        playerIds: [playerA, playerB],
        actor,
        reason: "Initial lineup",
      });
      assert.equal(first.revision, 1);
      assert.deepEqual(first.players.map((player) => player.id), [playerA, playerB]);
      assert.equal(first.sourceKind, "admin_entry");
      assert.equal(first.recordedBy, actor.subject);

      const second = await replaceMatchLineup(pool, {
        matchId,
        expectedRevision: 1,
        playerIds: [playerB, playerC],
        actor: { subject: "admin-user-2" },
        sourceKind: "admin_correction",
        reason: "Late correction",
      });
      assert.equal(second.revision, 2);
      assert.deepEqual(second.players.map((player) => player.id), [playerB, playerC]);

      const current = await getMatchLineup(pool, matchId);
      assert.equal(current?.revision, 2);
      assert.deepEqual(current?.players.map((player) => player.id), [playerB, playerC]);

      const revisions = await pool.query<{ revision: number; entry_count: string }>(
        `SELECT ml.revision, count(e.player_id)::text AS entry_count
         FROM match_lineups ml
         LEFT JOIN match_lineup_entries e ON e.lineup_id = ml.id
         WHERE ml.match_id = $1
         GROUP BY ml.revision
         ORDER BY ml.revision`,
        [matchId],
      );
      assert.deepEqual(revisions.rows, [
        { revision: 1, entry_count: "2" },
        { revision: 2, entry_count: "2" },
      ]);

      const audit = await pool.query<{
        operation: string;
        source_kind: string;
        actor_subject: string;
        reason: string | null;
        changes: { revision: { before: number | null; after: number }; playerIds: { before: string[]; after: string[] } };
      }>(
        `SELECT ae.operation, ae.source_kind, ae.actor_subject, ae.reason, ae.changes
         FROM audit_events ae
         JOIN match_lineups ml ON ml.id::text = ae.entity_id
         WHERE ae.entity_type = 'match_lineup' AND ml.match_id = $1
         ORDER BY ae.recorded_at, ae.id`,
        [matchId],
      );
      assert.deepEqual(
        audit.rows.map((row) => row.operation),
        ["match_lineup_create", "match_lineup_replace"],
      );
      assert.deepEqual(
        audit.rows.map((row) => row.source_kind),
        ["admin_entry", "admin_correction"],
      );
      assert.deepEqual(audit.rows[1]?.changes.playerIds, { before: [playerA, playerB], after: [playerB, playerC] });
      assert.equal(audit.rows[1]?.changes.revision.after, 2);

      const eligibility = await getPotmLineupEligibility(pool, matchId);
      assert.deepEqual(eligibility.eligiblePlayers.map((player) => player.id), [playerB, playerC]);
      assert.deepEqual(validateManualCandidateSelection(eligibility, [playerC]), [playerC]);
      assert.equal(
        (() => {
          try {
            validateManualCandidateSelection(eligibility, [playerA]);
          } catch (error) {
            return domainCode(error);
          }
          return "no_error";
        })(),
        "poll_candidate_not_eligible",
      );

      // Admin historical lineups accept persistent players regardless of roster chronology.
      const futureJoin = await insertPlayer(pool, "Joined after match");
      const former = await insertPlayer(pool, "Former, no longer rostered");
      await pool.query(
        `INSERT INTO season_roster_memberships
          (id, player_id, season_id, active_from, active_until)
         VALUES ($1, $2, $3, '2026-10-06', NULL), ($4, $5, $3, '2026-08-01', '2026-10-04')`,
        [randomUUID(), futureJoin, seasonId, randomUUID(), former],
      );
      const historical = await replaceMatchLineup(pool, {
        matchId,
        expectedRevision: 2,
        playerIds: [playerC, futureJoin, former],
        actor,
      });
      assert.deepEqual(historical.players.map((player) => player.id), [playerC, futureJoin, former]);
      assert.equal(historical.revision, 3);
      assert.deepEqual((await getMatchLineup(pool, matchId))?.players.map((player) => player.id), [playerC, futureJoin, former]);
      const noParticipation = await pool.query<{ event_count: string; lineup_count: string }>(
        `SELECT
           (SELECT count(*)::text FROM match_events WHERE match_id = $1) AS event_count,
           (SELECT count(*)::text FROM match_lineup_entries
            WHERE lineup_id = (SELECT id FROM match_lineups WHERE match_id = $1 AND revision = $2)) AS lineup_count`,
        [matchId, historical.revision],
      );
      assert.deepEqual(noParticipation.rows[0], { event_count: "0", lineup_count: "3" });
      await assert.rejects(
        replaceMatchLineup(pool, { matchId, expectedRevision: 2, playerIds: [futureJoin], actor }),
        (error: unknown) => domainCode(error) === "lineup_revision_conflict",
      );
    });
  },
);

test(
  "PostgreSQL POTM eligibility: exact official match lineup, fail-closed and no roster fallback",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    await withPg(async ({ pool }) => {
      const seasonId = await insertSeason(pool);
      const opponentId = await insertOpponent(pool);
      const leagueId = await insertCompetition(pool, "league", true);
      const friendlyCompetitionId = await insertCompetition(pool, "friendly", false);
      const playerA = await insertPlayer(pool, "Alice");
      const playerB = await insertPlayer(pool, "Bruno");
      const playerC = await insertPlayer(pool, "Carla");

      const officialMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-05T15:00:00Z",
        status: "completed",
      });
      await replaceMatchLineup(pool, { matchId: officialMatch, expectedRevision: 0, playerIds: [playerA, playerB], actor });

      const eligibility = await getPotmLineupEligibility(pool, officialMatch);
      assert.deepEqual(eligibility.eligiblePlayers.map((player) => player.id), [playerA, playerB]);
      assert.equal(eligibility.complete, true);

      const friendlyMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: friendlyCompetitionId,
        isOfficial: false,
        scheduledAt: "2026-10-08T15:00:00Z",
        status: "completed",
      });
      await replaceMatchLineup(pool, { matchId: friendlyMatch, expectedRevision: 0, playerIds: [playerC], actor });
      await assert.rejects(
        () => getPotmLineupEligibility(pool, friendlyMatch),
        (error) => domainCode(error) === "poll_match_not_official",
      );

      const cancelledMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-09T15:00:00Z",
        status: "cancelled",
      });
      await replaceMatchLineup(pool, { matchId: cancelledMatch, expectedRevision: 0, playerIds: [playerC], actor });
      await assert.rejects(
        () => getPotmLineupEligibility(pool, cancelledMatch),
        (error) => domainCode(error) === "poll_match_cancelled",
      );

      const inconsistentMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: friendlyCompetitionId,
        isOfficial: true,
        scheduledAt: "2026-10-10T15:00:00Z",
        status: "completed",
      });
      await replaceMatchLineup(pool, { matchId: inconsistentMatch, expectedRevision: 0, playerIds: [playerA], actor });
      await assert.rejects(
        () => getPotmLineupEligibility(pool, inconsistentMatch),
        (error) => domainCode(error) === "poll_match_not_official",
      );

      const missingLineupMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-11T15:00:00Z",
        status: "scheduled",
      });
      const missing = await getPotmLineupEligibility(pool, missingLineupMatch);
      assert.deepEqual(missing.eligiblePlayers, []);
      assert.deepEqual(missing.missingLineupMatchIds, [missingLineupMatch]);
      assert.equal(missing.complete, false);

      const futureScheduledMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-20T15:00:00Z",
        status: "scheduled",
      });
      await replaceMatchLineup(pool, { matchId: futureScheduledMatch, expectedRevision: 0, playerIds: [playerC], actor });
      const future = await getPotmLineupEligibility(pool, futureScheduledMatch);
      assert.deepEqual(future.eligiblePlayers.map((player) => player.id), [playerC]);
    });
  },
);

test(
  "PostgreSQL POM eligibility: official union over period, friendlies excluded, dedup and former players",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    await withPg(async ({ pool }) => {
      const seasonId = await insertSeason(pool);
      const opponentId = await insertOpponent(pool);
      const leagueId = await insertCompetition(pool, "league", true);
      const cupId = await insertCompetition(pool, "cup", true);
      const friendlyId = await insertCompetition(pool, "friendly", false);

      const former = await insertPlayer(pool, "Former Player");
      const reentering = await insertPlayer(pool, "Re-entering Player");
      const cupPlayer = await insertPlayer(pool, "Cup Player");
      const scheduledPlayer = await insertPlayer(pool, "Scheduled Player");
      const friendlyPlayer = await insertPlayer(pool, "Friendly Player");
      const outsidePlayer = await insertPlayer(pool, "Outside Player");
      const cancelledPlayer = await insertPlayer(pool, "Cancelled Player");
      const postponedPlayer = await insertPlayer(pool, "Postponed Player");
      const tbdPlayer = await insertPlayer(pool, "TBD Player");

      // Roster membership is only a selection aid. A former player and a
      // re-entering player keep their permanent identity in old/new lineups.
      await pool.query(
        `INSERT INTO season_roster_memberships
          (id, player_id, season_id, jersey_number, active_from, active_until)
         VALUES ($1, $2, $3, 10, '2025-08-01', '2026-09-30')`,
        [randomUUID(), former, seasonId],
      );
      await pool.query(
        `INSERT INTO season_roster_memberships
          (id, player_id, season_id, jersey_number, active_from, active_until)
         VALUES ($1, $2, $3, 11, '2025-08-01', '2026-08-31')`,
        [randomUUID(), reentering, seasonId],
      );
      await pool.query(
        `INSERT INTO season_roster_memberships
          (id, player_id, season_id, jersey_number, active_from, active_until)
         VALUES ($1, $2, $3, 11, '2026-10-01', NULL)`,
        [randomUUID(), reentering, seasonId],
      );

      const leagueMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-05T15:00:00Z",
        status: "completed",
      });
      const cupMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: cupId,
        isOfficial: true,
        scheduledAt: "2026-10-20T18:00:00Z",
        status: "scheduled",
      });
      const scheduledMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-12T15:00:00Z",
        status: "scheduled",
      });
      const missingLineupMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-28T15:00:00Z",
        status: "completed",
      });
      const friendlyMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: friendlyId,
        isOfficial: false,
        scheduledAt: "2026-10-15T15:00:00Z",
        status: "completed",
      });
      const outsideMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-11-02T15:00:00Z",
        status: "completed",
      });
      const cancelledMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-25T15:00:00Z",
        status: "cancelled",
      });
      const postponedMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-10-29T15:00:00Z",
        status: "postponed",
      });
      const tbdMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: null,
        status: "to_be_scheduled",
      });

      await replaceMatchLineup(pool, { matchId: leagueMatch, expectedRevision: 0, playerIds: [former, reentering], actor });
      await replaceMatchLineup(pool, { matchId: cupMatch, expectedRevision: 0, playerIds: [reentering, cupPlayer], actor });
      await replaceMatchLineup(pool, { matchId: scheduledMatch, expectedRevision: 0, playerIds: [former, scheduledPlayer], actor });
      await replaceMatchLineup(pool, { matchId: friendlyMatch, expectedRevision: 0, playerIds: [friendlyPlayer], actor });
      await replaceMatchLineup(pool, { matchId: outsideMatch, expectedRevision: 0, playerIds: [outsidePlayer], actor });
      await replaceMatchLineup(pool, { matchId: cancelledMatch, expectedRevision: 0, playerIds: [cancelledPlayer], actor });
      await replaceMatchLineup(pool, { matchId: postponedMatch, expectedRevision: 0, playerIds: [postponedPlayer], actor });
      await replaceMatchLineup(pool, { matchId: tbdMatch, expectedRevision: 0, playerIds: [tbdPlayer], actor });

      const eligibility = await getPlayerOfMonthLineupEligibility(pool, "2026-10-01", "2026-10-31");
      assert.deepEqual(
        eligibility.eligiblePlayers.map((player) => player.displayName),
        ["Cup Player", "Former Player", "Re-entering Player", "Scheduled Player"],
      );
      assert.deepEqual(new Set(eligibility.eligiblePlayers.map((player) => player.id)), new Set([
        former,
        reentering,
        cupPlayer,
        scheduledPlayer,
      ]));
      assert.deepEqual(
        new Set(eligibility.consideredMatchIds),
        new Set([leagueMatch, cupMatch, scheduledMatch, missingLineupMatch]),
      );
      assert.deepEqual(
        new Set(eligibility.matchesWithLineup),
        new Set([leagueMatch, cupMatch, scheduledMatch]),
      );
      assert.deepEqual(eligibility.missingLineupMatchIds, [missingLineupMatch]);
      assert.equal(eligibility.complete, false);

      assert.deepEqual(
        validateManualCandidateSelection(eligibility, [cupPlayer, former]),
        [cupPlayer, former],
      );
      assert.equal(
        (() => {
          try {
            validateManualCandidateSelection(eligibility, [friendlyPlayer]);
          } catch (error) {
            return domainCode(error);
          }
          return "no_error";
        })(),
        "poll_candidate_not_eligible",
      );

      // Completing the missing lineup closes the coverage gap and preserves
      // the union without inventing candidates.
      await replaceMatchLineup(pool, { matchId: missingLineupMatch, expectedRevision: 0, playerIds: [scheduledPlayer], actor });
      const complete = await getPlayerOfMonthLineupEligibility(pool, "2026-10-01", "2026-10-31");
      assert.equal(complete.complete, true);
      assert.deepEqual(complete.missingLineupMatchIds, []);
      assert.deepEqual(
        new Set(complete.eligiblePlayers.map((player) => player.id)),
        new Set([former, reentering, cupPlayer, scheduledPlayer]),
      );

      const emptyPeriod = await getPlayerOfMonthLineupEligibility(pool, "2026-09-01", "2026-09-30");
      assert.deepEqual(emptyPeriod.eligiblePlayers, []);
      assert.deepEqual(emptyPeriod.consideredMatchIds, []);
      assert.equal(emptyPeriod.complete, false);

      // Official match in the period but no lineup at all: fail closed.
      const noLineupMatch = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId: leagueId,
        isOfficial: true,
        scheduledAt: "2026-12-05T15:00:00Z",
        status: "completed",
      });
      const noLineups = await getPlayerOfMonthLineupEligibility(pool, "2026-12-01", "2026-12-31");
      assert.deepEqual(noLineups.eligiblePlayers, []);
      assert.deepEqual(noLineups.consideredMatchIds, [noLineupMatch]);
      assert.deepEqual(noLineups.missingLineupMatchIds, [noLineupMatch]);
      assert.equal(noLineups.complete, false);

      await assert.rejects(
        () => getPlayerOfMonthLineupEligibility(pool, "2026-10-31", "2026-10-01"),
        (error) => domainCode(error) === "poll_period_invalid",
      );
    });
  },
);

test(
  "PostgreSQL lineup exposes active roster players and adds missing ones after initialization",
  { skip: !testDatabaseUrl ? "Set TEST_DATABASE_URL to a local *_test database" : false },
  async () => {
    await withPg(async ({ pool }) => {
      const seasonId = await insertSeason(pool);
      const opponentId = await insertOpponent(pool);
      const competitionId = await insertCompetition(pool, "league", true);
      const playerA = await insertPlayer(pool, "Roster One");
      const playerB = await insertPlayer(pool, "Roster Two");
      const playerC = await insertPlayer(pool, "Roster Three");
      const matchId = await insertMatch(pool, {
        seasonId,
        opponentId,
        competitionId,
        isOfficial: true,
        scheduledAt: "2026-10-10T15:00:00Z",
        status: "scheduled",
      });
      await pool.query(
        `INSERT INTO season_roster_memberships (id, player_id, season_id, jersey_number, active_from)
         VALUES ($1, $2, $3, 10, '2026-08-01'), ($4, $5, $3, 7, '2026-08-01')`,
        [randomUUID(), playerA, seasonId, randomUUID(), playerB],
      );

      const initialized = await initializeMatchLineup(pool, { matchId, actor });
      assert.equal(initialized.initialized, true);
      assert.deepEqual(initialized.entries.map((entry) => entry.playerId).sort(), [playerA, playerB].sort());
      assert.deepEqual(initialized.availablePlayers.map((player) => player.playerId).sort(), [playerA, playerB].sort());

      const membershipC = randomUUID();
      await pool.query(
        `INSERT INTO season_roster_memberships (id, player_id, season_id, jersey_number, active_from)
         VALUES ($1, $2, $3, 11, '2026-09-01')`,
        [membershipC, playerC, seasonId],
      );
      const reloaded = await getMatchLineup(pool, matchId);
      assert.deepEqual(reloaded?.availablePlayers.map((player) => player.playerId).sort(), [playerA, playerB, playerC].sort());

      const patched = await patchMatchLineup(pool, {
        matchId,
        expectedRevision: initialized.revision,
        changes: [],
        addPlayers: [{ playerId: playerC, jerseyNumber: 11 }],
        actor,
      });
      assert.equal(patched.revision, initialized.revision + 1);
      assert.deepEqual(patched.entries.map((entry) => entry.playerId).sort(), [playerA, playerB, playerC].sort());

      const nonRosterPlayer = await insertPlayer(pool, "Not In Roster");
      await assert.rejects(
        () => patchMatchLineup(pool, {
          matchId,
          expectedRevision: patched.revision,
          changes: [],
          addPlayers: [{ playerId: nonRosterPlayer }],
          actor,
        }),
        (error: unknown) => domainCode(error) === "lineup_player_not_in_roster",
      );
    });
  },
);
