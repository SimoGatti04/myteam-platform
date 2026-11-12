import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient, QueryResult } from "pg";
import { DomainError } from "../../src/platform/errors.js";
import { eligiblePollCandidateIds, type PollEligibilityContext } from "../../src/platform/poll-eligibility.js";

const p1 = "11111111-1111-4111-8111-111111111111";
const p2 = "22222222-2222-4222-8222-222222222222";
const matchId = "33333333-3333-4333-8333-333333333333";

interface Fixture {
  matchEligible?: boolean;
  potmLatestLineup?: string[];
  monthLineups?: string[];
  monthMatchStatuses?: Array<"scheduled" | "postponed" | "cancelled">;
}

function fakeClient(fixture: Fixture): PoolClient {
  return {
    query: async (sql: string): Promise<QueryResult<any>> => {
      // Match the most specific query shapes first. This fake routes SQL only;
      // it does not execute or validate PostgreSQL semantics.
      if (sql.includes("SELECT DISTINCT e.player_id")) {
        assert.match(sql, /m\.is_official = true AND m\.status NOT IN \('cancelled', 'postponed'\)/);
        assert.match(sql, /m\.scheduled_at IS NOT NULL/);
        assert.match(sql, /scheduled_at AT TIME ZONE 'UTC'/);
        assert.match(sql, /ORDER BY l\.revision DESC/);
        // The fake supplies the rows the SQL would return for these seeded
        // statuses; it does not parse or execute the SQL.
        const eligibleStatuses = (fixture.monthMatchStatuses ?? ["scheduled"])
          .filter((status) => status !== "cancelled" && status !== "postponed");
        const rows = eligibleStatuses.length > 0
          ? (fixture.monthLineups ?? []).map((player_id) => ({ player_id }))
          : [];
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("WHERE id = $1 AND is_official = true")) {
        assert.match(sql, /status <> 'cancelled'/);
        return { rows: fixture.matchEligible ? [{ id: matchId }] : [], rowCount: fixture.matchEligible ? 1 : 0 } as QueryResult<any>;
      }
      if (sql.includes("FROM matches") && sql.includes("ORDER BY id") && sql.includes("FOR SHARE")) {
        assert.match(sql, /is_official = true/);
        assert.match(sql, /status NOT IN \('cancelled', 'postponed'\)/);
        assert.match(sql, /scheduled_at IS NOT NULL/);
        return { command: "", oid: 0, fields: [], rows: [], rowCount: 0 } as QueryResult<any>;
      }
      if (sql.includes("FROM match_lineups l") && sql.includes("MAX(latest.revision)")) {
        assert.match(sql, /LEFT JOIN match_lineup_entries/);
        const rows = (fixture.potmLatestLineup ?? []).map((player_id) => ({ player_id }));
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
}

const potm: PollEligibilityContext = { kind: "potm", match_id: matchId, period_start: null, period_end: null };
const pom: PollEligibilityContext = { kind: "player_of_month", match_id: null, period_start: "2026-10-01", period_end: "2026-10-31" };

test("POTM eligibility uses only the latest match lineup, including substitutes", async () => {
  const result = await eligiblePollCandidateIds(fakeClient({ matchEligible: true, potmLatestLineup: [p1, p2] }), potm);
  assert.deepEqual(result, new Set([p1, p2]));
});

test("POTM fails closed for an ineligible match, missing lineup, and players outside the lineup", async () => {
  await assert.rejects(eligiblePollCandidateIds(fakeClient({ matchEligible: false }), potm),
    (error: unknown) => error instanceof DomainError && error.code === "poll_potm_match_not_eligible");
  await assert.rejects(eligiblePollCandidateIds(fakeClient({ matchEligible: true }), potm),
    (error: unknown) => error instanceof DomainError && error.code === "poll_potm_lineup_required");
  const allowed = await eligiblePollCandidateIds(fakeClient({ matchEligible: true, potmLatestLineup: [p1] }), potm);
  assert.equal(allowed.has(p2), false);
});

test("Player of the Month deduplicates eligible lineups across official competitions", async () => {
  const result = await eligiblePollCandidateIds(fakeClient({ monthLineups: [p1, p2, p1] }), pom);
  assert.deepEqual(result, new Set([p1, p2]));
});

test("Player of the Month accepts a scheduled official match with a lineup", async () => {
  const result = await eligiblePollCandidateIds(fakeClient({
    monthLineups: [p1], monthMatchStatuses: ["scheduled"],
  }), pom);
  assert.deepEqual(result, new Set([p1]));
});

test("Player of the Month excludes cancelled and still-postponed matches", async () => {
  for (const status of ["cancelled", "postponed"] as const) {
    await assert.rejects(eligiblePollCandidateIds(fakeClient({
      monthLineups: [p1], monthMatchStatuses: [status],
    }), pom), (error: unknown) => error instanceof DomainError && error.code === "poll_month_lineups_required");
  }
});

test("Player of the Month fails closed when the period has no eligible official lineups", async () => {
  await assert.rejects(eligiblePollCandidateIds(fakeClient({ monthLineups: [] }), pom),
    (error: unknown) => error instanceof DomainError && error.code === "poll_month_lineups_required");
});

test("generic poll eligibility stays unrestricted by lineups", async () => {
  assert.deepEqual(await eligiblePollCandidateIds(fakeClient({}), {
    kind: "generic", match_id: null, period_start: null, period_end: null,
  }), new Set());
});
