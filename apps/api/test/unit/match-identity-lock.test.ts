import assert from "node:assert/strict";
import { test } from "node:test";
import { lockMatchIdentityCandidate, matchIdentityLockKey } from "../../src/platform/match-identity-lock.js";

test("match candidate lock key is stable across equivalent UTC timestamps and scoped identity", () => {
  const utc = matchIdentityLockKey({
    seasonId: "season-1",
    competitionId: "competition-1",
    opponentId: "opponent-1",
    scheduledAt: "2026-11-08T12:00:00.000Z",
  });
  const offset = matchIdentityLockKey({
    seasonId: "season-1",
    competitionId: "competition-1",
    opponentId: "opponent-1",
    scheduledAt: "2026-11-08T13:00:00.000+01:00",
  });
  assert.equal(utc, offset);
  assert.notEqual(utc, matchIdentityLockKey({
    seasonId: "season-2",
    competitionId: "competition-1",
    opponentId: "opponent-1",
    scheduledAt: "2026-11-08T12:00:00.000Z",
  }));
  assert.notEqual(utc, matchIdentityLockKey({
    seasonId: "season-1",
    competitionId: null,
    opponentId: "opponent-1",
    scheduledAt: "2026-11-08T12:00:00.000Z",
  }));
  assert.notEqual(matchIdentityLockKey({ seasonId: "s", competitionId: null, opponentId: "o", scheduledAt: null }),
    matchIdentityLockKey({ seasonId: "s", competitionId: null, opponentId: "o", scheduledAt: "2026-11-08T12:00:00Z" }));
});

test("match candidate lock uses a transaction-scoped PostgreSQL advisory lock", async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(values === undefined ? { sql } : { sql, values });
      return { rows: [], rowCount: 1 };
    },
  };
  const identity = { seasonId: "s", competitionId: null, opponentId: "o", scheduledAt: null };
  await lockMatchIdentityCandidate(client as unknown as Parameters<typeof lockMatchIdentityCandidate>[0], identity);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.deepEqual(calls[0]!.values, [matchIdentityLockKey(identity)]);
});
