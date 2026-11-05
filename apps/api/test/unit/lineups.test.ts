import assert from "node:assert/strict";
import { test } from "node:test";
import type { LineupEligibilityDto } from "@myteam/contracts";
import { DomainError } from "../../src/platform/errors.js";
import {
  assertLineupCoverageComplete,
  normalizeLineupPlayerIds,
  validateLineupPeriod,
  validateManualCandidateSelection,
} from "../../src/platform/lineups.js";

const playerA = "11111111-1111-4111-8111-111111111111";
const playerB = "22222222-2222-4222-8222-222222222222";
const playerC = "33333333-3333-4333-8333-333333333333";

function eligibility(overrides: Partial<LineupEligibilityDto> = {}): LineupEligibilityDto {
  return {
    eligiblePlayers: [
      { id: playerA, displayName: "Alice" },
      { id: playerB, displayName: "Bruno" },
    ],
    consideredMatchIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    matchesWithLineup: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    missingLineupMatchIds: [],
    complete: true,
    ...overrides,
  };
}

function domainCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof DomainError);
    return error.code;
  }
  assert.fail("expected a DomainError");
}

test("lineup normalization preserves manual order and rejects empty or duplicate sets", () => {
  assert.deepEqual(normalizeLineupPlayerIds([playerB, playerA]), [playerB, playerA]);
  assert.equal(domainCode(() => normalizeLineupPlayerIds([])), "lineup_players_required");
  assert.equal(domainCode(() => normalizeLineupPlayerIds([playerA, playerA])), "lineup_player_duplicated");
});

test("manual candidate selection never adds or reorders candidates", () => {
  const selected = validateManualCandidateSelection(eligibility(), [playerB]);
  assert.deepEqual(selected, [playerB]);
  assert.equal(domainCode(() => validateManualCandidateSelection(eligibility(), [playerC])), "poll_candidate_not_eligible");
  assert.equal(
    domainCode(() => validateManualCandidateSelection(eligibility(), [playerA, playerA])),
    "lineup_player_duplicated",
  );
});

test("opening guard fails closed while lineup coverage is incomplete", () => {
  assert.doesNotThrow(() => assertLineupCoverageComplete(eligibility()));
  assert.equal(
    domainCode(() => assertLineupCoverageComplete(eligibility({ complete: false }))),
    "poll_eligibility_incomplete",
  );
});

test("manual candidate selection fails closed without persisted lineup players", () => {
  const empty = eligibility({ eligiblePlayers: [], matchesWithLineup: [], missingLineupMatchIds: [] });
  assert.equal(domainCode(() => validateManualCandidateSelection(empty, [playerA])), "poll_eligibility_unavailable");
});

test("period validation uses inclusive calendar dates and rejects impossible or reversed periods", () => {
  validateLineupPeriod("2026-10-01", "2026-10-31");
  validateLineupPeriod("2026-10-01", "2026-10-01");
  assert.equal(domainCode(() => validateLineupPeriod("2026-10-31", "2026-10-01")), "poll_period_invalid");
  assert.equal(domainCode(() => validateLineupPeriod("2026-02-31", "2026-03-01")), "poll_period_start_invalid");
  assert.equal(domainCode(() => validateLineupPeriod("2026-10-01", "2026-13-01")), "poll_period_end_invalid");
});
