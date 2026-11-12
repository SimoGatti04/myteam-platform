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
  lineup?: string[];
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
      if (sql.includes("WHERE id = $1 AND is_official = true")) {
        const rows = fixture.matchEligible ? [{ id: fixture.poll?.match_id }] : [];
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("FROM match_lineups l") && sql.includes("MAX(latest.revision)")) {
        const rows = (fixture.lineup ?? []).map((player_id) => ({ player_id }));
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      if (sql.includes("SELECT DISTINCT e.player_id")) {
        const rows = (fixture.lineup ?? []).map((player_id) => ({ player_id }));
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
  });
});

test("POTM eligible-candidates read uses lineup identities and returns names only", async () => {
  const fixture: Fixture = {
    poll: { kind: "potm", match_id: pollId, period_start: null, period_end: null },
    matchEligible: true,
    lineup: [playerA],
    players: [{ id: playerA, display_name: "Alpha" }, { id: playerB, display_name: "Beta" }],
    statements: [],
  };
  const result = await createService(fixture).listEligiblePollCandidates(pollId);
  assert.deepEqual(result, { pollId, candidates: [{ playerId: playerA, displayName: "Alpha" }] });
  assert.equal(fixture.statements.some((sql) => /INSERT|UPDATE|DELETE/.test(sql)), false);
});

test("missing poll is 404 and a missing lineup remains a readable 409", async () => {
  const missing: Fixture = { players: [], statements: [] };
  await assert.rejects(createService(missing).listEligiblePollCandidates(pollId),
    (error: unknown) => error instanceof DomainError && error.statusCode === 404 && error.code === "poll_not_found");

  const noLineup: Fixture = {
    poll: { kind: "potm", match_id: pollId, period_start: null, period_end: null },
    matchEligible: true,
    players: [],
    statements: [],
  };
  await assert.rejects(createService(noLineup).listEligiblePollCandidates(pollId),
    (error: unknown) => error instanceof DomainError && error.statusCode === 409 && error.code === "poll_potm_lineup_required");
});
