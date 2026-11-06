import assert from "node:assert/strict";
import { test } from "node:test";
import type { StandingSnapshotInput } from "@myteam/contracts";
import { DomainError } from "../../src/platform/errors.js";
import { validateStandingRows } from "../../src/platform/standings.js";

const base: StandingSnapshotInput = {
  expectedRevision: 0, sourceReference: "https://league.example/standings", observedAt: "2026-10-31T12:00:00Z",
  classification: "official",
  rows: [
    { isOurTeam: true, opponentId: null, rank: 1, points: 3, played: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0 },
    { isOurTeam: false, opponentId: "11111111-1111-4111-8111-111111111111", rank: 2, points: 0, played: 1, wins: 0, draws: 0, losses: 1, goalsFor: 0, goalsAgainst: 2 },
  ],
};
test("standing table requires exactly one distinct our-team row and ordered ranks", () => {
  validateStandingRows(base);
  assert.throws(() => validateStandingRows({ ...base, rows: [base.rows[0]!, base.rows[0]!] }),
    (error) => error instanceof DomainError && error.code === "standing_requires_one_our_team");
  assert.throws(() => validateStandingRows({ ...base, rows: [base.rows[0]!, { ...base.rows[1]!, played: 4 }] }),
    (error) => error instanceof DomainError && error.code === "standing_results_inconsistent");
  assert.throws(() => validateStandingRows({ ...base, rows: [...base.rows].reverse() }),
    (error) => error instanceof DomainError && error.code === "standing_rows_must_be_rank_ordered");
  assert.throws(() => validateStandingRows({ ...base, rows: [base.rows[0]!, { ...base.rows[1]!, opponentId: null }] }),
    (error) => error instanceof DomainError && error.code === "standing_opponents_must_be_unique");
});
