import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../src/platform/errors.js";
import { validateMatchEventIdentity } from "../../src/domain/match-event-identity.js";
import { validateMatchEventCreateInput } from "../../src/platform/service.js";

const scorer = "11111111-1111-4111-8111-111111111111";
const assist = "22222222-2222-4222-8222-222222222222";

function invalid(input: Parameters<typeof validateMatchEventCreateInput>[0], code: string): void {
  assert.throws(
    () => validateMatchEventCreateInput(input),
    (error: unknown) => error instanceof DomainError && error.statusCode === 400 && error.code === code,
  );
}

function emptyIdentities() {
  return {
    subjectId: null, scorerSubjectId: null, assistSubjectId: null,
    outSubjectId: null, inSubjectId: null, clientEventId: null,
  };
}

test("a goal without a scorer stays valid and credits the declared side", () => {
  assert.deepEqual(
    validateMatchEventCreateInput({ kind: "goal", side: "team", period: 1, minute: 5 }),
    {
      kind: "goal", teamSide: "team", creditedSide: "team", subtype: null,
      period: 1, minute: 5, playerId: null, assistPlayerId: null,
      ...emptyIdentities(),
    },
  );
});

test("opponent goals cannot carry one of our player identities", () => {
  invalid(
    { kind: "goal", side: "opponent", period: 1, minute: 5, playerId: scorer },
    "match_event_opponent_scorer_not_allowed",
  );
});

test("an own goal is credited to the beneficiary side and has no player identities", () => {
  assert.deepEqual(
    validateMatchEventCreateInput({
      kind: "goal", side: "team", creditedSide: "opponent", subtype: "own_goal", period: 1, minute: 5,
    }),
    {
      kind: "goal", teamSide: "team", creditedSide: "opponent", subtype: "own_goal",
      period: 1, minute: 5, playerId: null, assistPlayerId: null,
      ...emptyIdentities(),
    },
  );
  assert.deepEqual(
    validateMatchEventCreateInput({
      kind: "goal", side: "opponent", creditedSide: "team", subtype: "own_goal", period: 1, minute: 5,
    }),
    {
      kind: "goal", teamSide: "opponent", creditedSide: "team", subtype: "own_goal",
      period: 1, minute: 5, playerId: null, assistPlayerId: null,
      ...emptyIdentities(),
    },
  );
  invalid(
    { kind: "goal", side: "team", creditedSide: "opponent", subtype: "own_goal", period: 1, minute: 5, scorerSubjectId: scorer },
    "match_event_own_goal_identity_not_allowed",
  );
  invalid(
    { kind: "goal", side: "team", creditedSide: "team", subtype: "own_goal", period: 1, minute: 5 },
    "own_goal_requires_opposite_credit",
  );
});

test("assists are limited to team goals", () => {
  invalid(
    { kind: "yellow_card", side: "team", period: 1, minute: 5, playerId: scorer, assistPlayerId: assist },
    "match_event_assist_requires_goal",
  );
  invalid(
    { kind: "goal", side: "opponent", period: 1, minute: 5, assistPlayerId: assist },
    "match_event_assist_requires_team_goal",
  );
  invalid(
    { kind: "goal", side: "team", period: 1, minute: 5, subtype: "penalty", assistPlayerId: assist },
    "match_event_assist_requires_team_goal",
  );
});

test("an assist cannot be the same player as the scorer", () => {
  invalid(
    { kind: "goal", side: "team", period: 1, minute: 5, playerId: scorer, assistPlayerId: scorer },
    "match_event_assist_must_differ",
  );
});

test("valid team goal and opponent card inputs are normalized", () => {
  assert.deepEqual(
    validateMatchEventCreateInput({
      kind: "goal",
      side: "team",
      period: 2,
      minute: 1,
      playerId: scorer,
      assistPlayerId: assist,
    }),
    {
      kind: "goal", teamSide: "team", creditedSide: "team", subtype: null,
      period: 2, minute: 1, playerId: scorer, assistPlayerId: assist,
      ...emptyIdentities(),
    },
  );
  assert.deepEqual(
    validateMatchEventCreateInput({ kind: "red_card", side: "opponent", period: 2, minute: 19 }),
    {
      kind: "red_card", teamSide: "opponent", creditedSide: "opponent", subtype: null,
      period: 2, minute: 19, playerId: null, assistPlayerId: null,
      ...emptyIdentities(),
    },
  );
});


test("pure match-event identity validation returns normalized identities and error codes", () => {
  assert.deepEqual(
    validateMatchEventIdentity({ kind: "goal", side: "team", playerId: scorer, assistPlayerId: assist }),
    { valid: true, playerId: scorer, assistPlayerId: assist },
  );
  assert.deepEqual(
    validateMatchEventIdentity({ kind: "yellow_card", side: "team", assistPlayerId: assist }),
    { valid: false, code: "match_event_player_required" },
  );
  assert.deepEqual(
    validateMatchEventIdentity({ kind: "yellow_card", side: "opponent", playerId: scorer }),
    { valid: false, code: "match_event_player_not_allowed" },
  );
});
