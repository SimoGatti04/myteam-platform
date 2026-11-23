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
  eventPlayers?: Array<string | null>;
  queries?: string[];
}

function fakeClient(fixture: Fixture): PoolClient {
  return {
    query: async (sql: string): Promise<QueryResult<any>> => {
      fixture.queries?.push(sql);
      if (sql.includes("WHERE m.id = $1")) {
        return {
          rows: fixture.matchEligible ? [{ id: matchId, started: false }] : [],
          rowCount: fixture.matchEligible ? 1 : 0,
        } as QueryResult<any>;
      }
      if (sql.includes("m.status = 'completed'") && sql.includes("m.played_on BETWEEN")) {
        return { rows: [{ id: matchId, started: false }], rowCount: 1 } as QueryResult<any>;
      }
      if (sql.includes("FROM match_events")) {
        assert.match(sql, /team_side = 'team'/);
        assert.match(sql, /player_id IS NOT NULL/);
        assert.match(sql, /SELECT DISTINCT (?:e\.|evidence\.)?player_id/);
        const players = [...new Set(fixture.eventPlayers ?? [])].map((player_id) => ({ player_id }));
        return { rows: players, rowCount: players.length } as QueryResult<any>;
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PoolClient;
}

const potm: PollEligibilityContext = { kind: "potm", match_id: matchId, period_start: null, period_end: null };
const pom: PollEligibilityContext = { kind: "player_of_month", match_id: null, period_start: "2026-10-01", period_end: "2026-10-31" };

test("POTM suggestions require an eligible match and use only recorded team-side event participants", async () => {
  const result = await eligiblePollCandidateIds(fakeClient({ matchEligible: true, eventPlayers: [p1, p2, p1] }), potm);
  assert.deepEqual(result.playerIds, new Set([p1, p2]));
  assert.equal(result.warning, "participation_data_incomplete");
});

test("POTM with no participation evidence returns an empty suggestion and warning", async () => {
  const result = await eligiblePollCandidateIds(fakeClient({ matchEligible: true }), potm);
  assert.deepEqual(result.playerIds, new Set());
  assert.equal(result.warning, "participation_data_incomplete");
});

test("POTM rejects an ineligible match", async () => {
  await assert.rejects(eligiblePollCandidateIds(fakeClient({ matchEligible: false }), potm),
    (error: unknown) => error instanceof DomainError && error.code === "poll_potm_match_not_eligible");
});

test("Player of the Month suggestions use actual play dates and flag incomplete evidence", async () => {
  const queries: string[] = [];
  const result = await eligiblePollCandidateIds(fakeClient({ eventPlayers: [p1], queries }), pom);
  assert.deepEqual(result.playerIds, new Set([p1]));
  assert.equal(result.warning, "participation_data_incomplete");
  assert.ok(queries.some((sql) => sql.includes("m.played_on BETWEEN")));
  assert.ok(queries.every((sql) => !sql.includes("scheduled_at")));
});

test("Player of the Month rejects an invalid period", async () => {
  await assert.rejects(eligiblePollCandidateIds(fakeClient({}), {
    kind: "player_of_month", match_id: null, period_start: null, period_end: null,
  }), (error: unknown) => error instanceof DomainError && error.code === "poll_month_period_invalid");
});

test("generic polls remain unrestricted and need no participation warning", async () => {
  assert.deepEqual(await eligiblePollCandidateIds(fakeClient({}), {
    kind: "generic", match_id: null, period_start: null, period_end: null,
  }), { playerIds: new Set(), warning: null });
});
