import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, QueryResult } from "pg";
import { DomainError } from "../../src/platform/errors.js";
import { PlatformService } from "../../src/platform/service.js";

const seasonId = "22222222-2222-4222-8222-222222222222";
const opponentId = "33333333-3333-4333-8333-333333333333";
const competitionId = "44444444-4444-4444-8444-444444444444";
const publicRows = [
  { id: "55555555-5555-4555-8555-555555555555", season_id: seasonId, opponent_id: opponentId, competition_id: competitionId,
    opponent_name: "Rivali FC", competition_name: "Campionato", is_official: true, scheduled_at: "2026-11-10T15:00:00.000Z", status: "scheduled", published_at: "2026-11-01T00:00:00.000Z" },
  { id: "66666666-6666-4666-8666-666666666666", season_id: seasonId, opponent_id: "77777777-7777-4777-8777-777777777777", competition_id: null,
    opponent_name: "Amichevole FC", competition_name: null, is_official: false, scheduled_at: null, status: "to_be_scheduled", published_at: "2026-11-01T00:00:00.000Z" },
  { id: "88888888-8888-4888-8888-888888888888", season_id: seasonId, opponent_id: "99999999-9999-4999-8999-999999999999", competition_id: null,
    opponent_name: "Bozza FC", competition_name: null, is_official: false, scheduled_at: null, status: "to_be_scheduled", published_at: null },
];

function createService(statements: string[]): PlatformService {
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      statements.push(sql);
      if (sql.includes("FROM team_profile")) return { rows: [{ id: 1 }], rowCount: 1 } as QueryResult<any>;
      if (sql.includes("FROM matches m")) {
        const published = publicRows.filter((row) => row.published_at !== null);
        const rows = sql.includes("WHERE m.id = $1")
          ? published.filter((row) => row.id === values[0])
          : published;
        return { rows, rowCount: rows.length } as QueryResult<any>;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  return new PlatformService(pool as unknown as Pool);
}

test("public match list exposes only published matches with stable cross-reference IDs", async () => {
  const statements: string[] = [];
  const matches = await createService(statements).getPublicMatches();
  assert.deepEqual(matches.scheduled.map(({ id }) => id), [publicRows[0]!.id]);
  assert.deepEqual(matches.toBeScheduled.map(({ id }) => id), [publicRows[1]!.id]);
  assert.equal(matches.scheduled[0]!.opponentId, opponentId);
  assert.equal(matches.scheduled[0]!.competitionId, competitionId);
  assert.equal(matches.toBeScheduled[0]!.opponentId, publicRows[1]!.opponent_id);
  assert.equal(matches.toBeScheduled[0]!.competitionId, null);
  assert.equal("publishedAt" in matches.scheduled[0]!, false);
  assert.equal("provenance" in matches.scheduled[0]!, false);
  assert.ok(statements.some((sql) => sql.includes("m.published_at IS NOT NULL")));
});

test("public match detail returns the same identifiers and hides unpublished matches", async () => {
  const statements: string[] = [];
  const service = createService(statements);
  const match = await service.getPublicMatch(publicRows[0]!.id);
  assert.equal(match.opponentId, opponentId);
  assert.equal(match.competitionId, competitionId);
  assert.ok(statements.some((sql) => sql.includes("m.published_at IS NOT NULL")));
  await assert.rejects(service.getPublicMatch(publicRows[2]!.id), (error: unknown) =>
    error instanceof DomainError && error.statusCode === 404 && error.code === "public_match_not_found");
});
