import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../src/platform/errors.js";
import { normalizeRecognitionInput, validateRecognitionReason } from "../../src/platform/recognitions.js";

const player = "11111111-1111-4111-8111-111111111111";
const match = "22222222-2222-4222-8222-222222222222";
test("manual recognition normalizes match and period references distinctly", () => {
  const single = normalizeRecognitionInput({ kind: "  MVP ", matchId: match, playerIds: [player], reason: "Because" });
  assert.equal(single.kind, "MVP");
  assert.equal(single.matchId, match);
  assert.deepEqual(single.matchIds, [match]);
  const period = normalizeRecognitionInput({ kind: "monthly", periodStart: "2026-10-01", periodEnd: "2026-10-31", playerIds: [], reason: "Because" });
  assert.equal(period.matchId, null);
  assert.equal(period.matchScopeStatus, "effective_date_unavailable");
  assert.deepEqual(period.matchIds, []);
});

test("manual recognition rejects invalid references, duplicate winners, and blank reason", () => {
  assert.throws(() => normalizeRecognitionInput({ kind: "MVP", playerIds: [], reason: "x" }), (error) => error instanceof DomainError && error.code === "recognition_reference_invalid");
  assert.throws(() => normalizeRecognitionInput({ kind: "MVP", matchId: match, playerIds: [player, player], reason: "x" }), (error) => error instanceof DomainError && error.code === "recognition_players_duplicated");
  assert.throws(() => validateRecognitionReason("  "), (error) => error instanceof DomainError && error.code === "recognition_reason_required");
});

test("recognition audit reason is trimmed and bounded", () => {
  assert.equal(validateRecognitionReason("  valid reason  "), "valid reason");
  assert.throws(() => validateRecognitionReason("x".repeat(501)), DomainError);
});

test("period snapshot selects actual match dates and reports missing dates", async () => {
  const { capturePeriodMatches } = await import("../../src/platform/recognitions.js");
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("BETWEEN")) return { rows: [{ id: match }], rowCount: 1 };
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    },
  } as unknown as import("pg").PoolClient;
  const scope = await capturePeriodMatches(client, "2026-10-01", "2026-10-31");
  assert.deepEqual(scope, { matchIds: [match], status: "incomplete_dates" });
  assert.match(statements[0]!, /played_on BETWEEN/);
  assert.ok(statements.every((sql) => !sql.includes("scheduled_at")));
  assert.match(statements[0]!, /FOR SHARE/);
});
