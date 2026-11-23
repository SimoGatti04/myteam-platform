import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import { DomainError } from "../../src/platform/errors.js";
import { PlatformService } from "../../src/platform/service.js";

const pollId = "33333333-3333-4333-8333-333333333333";
const playerA = "11111111-1111-4111-8111-111111111111";
const playerB = "22222222-2222-4222-8222-222222222222";

type FakePoll = { kind: "generic" | "potm" | "player_of_month"; match_id: string | null; period_start: string | null; period_end: string | null };
interface Fixture {
  poll?: FakePoll;
  matchEligible?: boolean;
  eventPlayers?: string[];
  players: { id: string; display_name: string }[];
  statements: string[];
}

function fakePool(fixture: Fixture): Pool {
  const client = {
    query: async (sql: string, values: unknown[] = []): Promise<QueryResult<any>> => {
      fixture.statements.push(sql);
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { command: "", oid: 0, fields: [], rows: [], rowCount: 0 } as QueryResult<any>;
      if (sql.includes("FROM polls WHERE id = $1")) {
        return { rows: fixture.poll ? [{ id: pollId, ...fixture.poll }] : [], rowCount: fixture.poll ? 1 : 0 } as QueryResult<any>;
      }
      if (sql.includes("WHERE m.id = $1")) {
        const rows = fixture.matchEligible ? [{ id: fixture.poll?.match_id, started: false }] : [];
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("m.played_on BETWEEN")) {
        const rows = fixture.eventPlayers?.length ? [{ id: pollId, started: false }] : [];
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("FROM match_events")) {
        assert.match(sql, /team_side = 'team'/);
        const rows = (fixture.eventPlayers ?? []).map((player_id) => ({ player_id }));
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("FROM matches") && sql.includes("FOR SHARE")) return { command: "", oid: 0, fields: [], rows: [], rowCount: 0 } as QueryResult<any>;
      if (sql.includes("FROM players") && sql.includes("ANY($1::uuid[])")) {
        const ids = values[0] as string[];
        const rows = fixture.players.filter((player) => ids.includes(player.id));
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("FROM players")) return { rows: fixture.players, rowCount: fixture.players.length } as QueryResult<any>;
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  return { connect: async () => client as unknown as PoolClient } as unknown as Pool;
}

function createService(fixture: Fixture): PlatformService {
  return new PlatformService(fakePool(fixture));
}

test("generic eligible-candidates read returns the administrative player list", async () => {
  const fixture: Fixture = {
    poll: { kind: "generic", match_id: null, period_start: null, period_end: null },
    players: [{ id: playerA, display_name: "Alpha" }, { id: playerB, display_name: "Beta" }],
    statements: [],
  };
  const result = await createService(fixture).listEligiblePollCandidates(pollId);
  assert.deepEqual(result, {
    pollId,
    candidates: [{ playerId: playerA, displayName: "Alpha" }, { playerId: playerB, displayName: "Beta" }],
    warning: null,
  });
});

test("POTM eligible-candidates read uses event evidence and exposes an incompleteness warning", async () => {
  const fixture: Fixture = {
    poll: { kind: "potm", match_id: pollId, period_start: null, period_end: null },
    matchEligible: true,
    eventPlayers: [playerA],
    players: [{ id: playerA, display_name: "Alpha" }, { id: playerB, display_name: "Beta" }],
    statements: [],
  };
  const result = await createService(fixture).listEligiblePollCandidates(pollId);
  assert.deepEqual(result, {
    pollId,
    candidates: [{ playerId: playerA, displayName: "Alpha" }],
    warning: "participation_data_incomplete",
  });
  assert.equal(fixture.statements.some((sql) => /INSERT|UPDATE|DELETE/.test(sql)), false);
});

test("missing poll is 404 and no participation evidence gives a non-blocking warning", async () => {
  const missing: Fixture = { players: [], statements: [] };
  await assert.rejects(createService(missing).listEligiblePollCandidates(pollId),
    (error: unknown) => error instanceof DomainError && error.statusCode === 404 && error.code === "poll_not_found");

  const noEvidence: Fixture = {
    poll: { kind: "potm", match_id: pollId, period_start: null, period_end: null },
    matchEligible: true,
    players: [],
    statements: [],
  };
  assert.deepEqual(await createService(noEvidence).listEligiblePollCandidates(pollId), {
    pollId, candidates: [], warning: "participation_data_incomplete",
  });
});

test("Player of the Month suggestions use events for actual play dates", async () => {
  const fixture: Fixture = {
    poll: { kind: "player_of_month", match_id: null, period_start: "2026-10-01", period_end: "2026-10-31" },
    eventPlayers: [playerA],
    players: [{ id: playerA, display_name: "Alpha" }],
    statements: [],
  };
  assert.deepEqual(await createService(fixture).listEligiblePollCandidates(pollId), {
    pollId, candidates: [{ playerId: playerA, displayName: "Alpha" }], warning: "participation_data_incomplete",
  });
  assert.ok(fixture.statements.some((sql) => sql.includes("m.played_on BETWEEN")));
});
