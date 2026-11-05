import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../src/platform/errors.js";
import {
  assertAnnouncementPolicy,
  assertAnnounceRequest,
  effectivePollStatus,
  assertUniqueCandidateIds,
  computeShares,
  hashVoterKey,
  isVoteWindowOpen,
  publicPollDto,
  validateOpenRequest,
  validatePollCreateRequest,
  validateVoterName,
} from "../../src/platform/polls.js";

const playerA = "11111111-1111-4111-8111-111111111111";
const playerB = "22222222-2222-4222-8222-222222222222";
const matchId = "33333333-3333-4333-8333-333333333333";

function invalid(fn: () => unknown, status: number, code: string): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof DomainError && error.statusCode === status && error.code === code,
  );
}

test("POTM polls require a match and forbid a month period", () => {
  invalid(
    () => validatePollCreateRequest({ kind: "potm", title: "POTM" }),
    400,
    "poll_potm_requires_match",
  );
  invalid(
    () =>
      validatePollCreateRequest({
        kind: "potm",
        title: "POTM",
        matchId,
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
      }),
    400,
    "poll_potm_forbids_period",
  );
});

test("player of the month requires an explicit period and forbids a match", () => {
  invalid(
    () => validatePollCreateRequest({ kind: "player_of_month", title: "POM" }),
    400,
    "poll_month_requires_period",
  );
  invalid(
    () =>
      validatePollCreateRequest({
        kind: "player_of_month",
        title: "POM",
        matchId,
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
      }),
    400,
    "poll_month_forbids_match",
  );
  invalid(
    () =>
      validatePollCreateRequest({
        kind: "player_of_month",
        title: "POM",
        periodStart: "2026-10-31",
        periodEnd: "2026-10-01",
      }),
    400,
    "poll_period_invalid",
  );
});

test("generic polls cannot smuggle a match or month context", () => {
  invalid(
    () => validatePollCreateRequest({ kind: "generic", title: "Best chant", matchId }),
    400,
    "poll_generic_forbids_context",
  );
  invalid(
    () => validatePollCreateRequest({ kind: "generic", title: "   " }),
    400,
    "poll_title_required",
  );
  assert.deepEqual(validatePollCreateRequest({ kind: "generic", title: "  Best chant  " }), {
    kind: "generic",
    title: "Best chant",
    description: null,
    voteMode: "anonymous",
    matchId: null,
    periodStart: null,
    periodEnd: null,
    coverImageUrl: null,
  });
});

test("named polls require a voter name and anonymous polls forbid one", () => {
  assert.equal(validateVoterName("named", "  Mario  "), "Mario");
  assert.equal(validateVoterName("anonymous", null), null);
  invalid(() => validateVoterName("named", "   "), 400, "poll_voter_name_required");
  invalid(() => validateVoterName("anonymous", "Mario"), 400, "poll_voter_name_not_allowed");
  invalid(() => validateVoterName("named", "x".repeat(81)), 400, "poll_voter_name_too_long");
});

test("voter keys are stored only as a deterministic SHA-256 digest", () => {
  const key = "6f1c5b0e-4a2f-4d1c-9a55-2e5f9b7c8d10";
  const hash = hashVoterKey(key);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, key);
  assert.equal(hashVoterKey(key), hash);
  assert.notEqual(hashVoterKey(`${key} `), hash);
});

test("candidate lists are bounded and free of duplicates", () => {
  assert.deepEqual(assertUniqueCandidateIds([playerA, playerB]), [playerA, playerB]);
  invalid(() => assertUniqueCandidateIds([playerA]), 400, "poll_candidates_count_invalid");
  invalid(() => assertUniqueCandidateIds([playerA, playerA]), 400, "poll_candidates_duplicated");
  const many = Array.from({ length: 61 }, (_value, index) =>
    `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`,
  );
  invalid(() => assertUniqueCandidateIds(many), 400, "poll_candidates_count_invalid");
});

test("announcement winners must be distinct candidates of that poll", () => {
  const candidates = new Set([playerA, playerB]);
  assert.deepEqual(assertAnnounceRequest([playerA], candidates), [playerA]);
  assert.deepEqual(assertAnnounceRequest([playerA, playerB], candidates), [playerA, playerB]);
  invalid(() => assertAnnounceRequest([], candidates), 400, "poll_winner_required");
  invalid(
    () => assertAnnounceRequest(["44444444-4444-4444-8444-444444444444"], candidates),
    400,
    "poll_winner_not_candidate",
  );
  invalid(() => assertAnnounceRequest([playerA, playerA], candidates), 400, "poll_winner_duplicated");
});

test("a poll that received no votes cannot be announced", () => {
  const tally = [
    { candidateId: playerA, votes: 0 },
    { candidateId: playerB, votes: 0 },
  ];
  invalid(() => assertAnnouncementPolicy(tally, [playerA]), 409, "poll_no_votes");
});

test("the announced winner must come from the leading tally", () => {
  const tally = [
    { candidateId: playerA, votes: 5 },
    { candidateId: playerB, votes: 2 },
  ];
  assert.deepEqual(assertAnnouncementPolicy(tally, [playerA]), [playerA]);
  invalid(() => assertAnnouncementPolicy(tally, [playerB]), 409, "poll_winner_not_top");
});

test("a tie allows one of the leaders or every leader, never a partial subset", () => {
  const playerC = "44444444-4444-4444-8444-444444444444";
  const twoWay = [
    { candidateId: playerA, votes: 3 },
    { candidateId: playerB, votes: 3 },
  ];
  // admin confirms one of the tied candidates without rewriting the votes
  assert.deepEqual(assertAnnouncementPolicy(twoWay, [playerB]), [playerB]);
  // or declares a shared victory
  assert.deepEqual(assertAnnouncementPolicy(twoWay, [playerA, playerB]), [playerA, playerB]);

  const threeWay = [...twoWay, { candidateId: playerC, votes: 3 }];
  assert.deepEqual(assertAnnouncementPolicy(threeWay, [playerC]), [playerC]);
  assert.deepEqual(assertAnnouncementPolicy(threeWay, [playerA, playerB, playerC]), [
    playerA,
    playerB,
    playerC,
  ]);
  invalid(
    () => assertAnnouncementPolicy(threeWay, [playerA, playerB]),
    409,
    "poll_winner_selection_invalid",
  );
  invalid(() => assertAnnouncementPolicy(twoWay, [playerA, playerC]), 409, "poll_winner_not_top");
});

test("vote shares are normalized and survive an empty tally", () => {
  assert.deepEqual(computeShares([1, 1, 2]), [0.25, 0.25, 0.5]);
  assert.deepEqual(computeShares([0, 0]), [0, 0]);
  assert.deepEqual(computeShares([]), []);
});

test("the vote window is closed unless the poll is open and not expired", () => {
  const now = new Date("2026-11-05T12:00:00.000Z");
  assert.equal(isVoteWindowOpen("open", null, now), true);
  assert.equal(isVoteWindowOpen("open", "2026-11-05T13:00:00.000Z", now), true);
  assert.equal(isVoteWindowOpen("open", "2026-11-05T11:00:00.000Z", now), false);
  assert.equal(isVoteWindowOpen("closed", "2026-11-05T13:00:00.000Z", now), false);
  assert.equal(isVoteWindowOpen("announced", null, now), false);
});

test("an elapsed window is reported as closed without any write", () => {
  const now = new Date("2026-11-05T12:00:00.000Z");
  assert.equal(effectivePollStatus("open", "2026-11-05T13:00:00.000Z", now), "open");
  assert.equal(effectivePollStatus("open", null, now), "open");
  assert.equal(effectivePollStatus("open", "2026-11-05T11:59:59.000Z", now), "closed");
  assert.equal(effectivePollStatus("open", now.toISOString(), now), "closed");
  assert.equal(effectivePollStatus("closed", "2026-11-05T13:00:00.000Z", now), "closed");
  assert.equal(effectivePollStatus("announced", "2026-11-05T11:00:00.000Z", now), "announced");
});

test("the public projection presents an expired poll as closed with no tallies", () => {
  const expired = publicPollDto(
    { ...row("open", 4), closes_at: "2026-11-05T11:00:00.000Z" },
    [candidate(playerA, 4), candidate(playerB, 1)],
    [],
    new Date("2026-11-05T12:00:00.000Z"),
  );
  assert.equal(expired.status, "closed");
  assert.deepEqual(expired.results, []);
  assert.deepEqual(expired.winners, []);
  assert.equal(expired.totalVotes, 0);

  const running = publicPollDto(
    { ...row("open", 4), closes_at: "2026-11-05T13:00:00.000Z" },
    [candidate(playerA, 4)],
    [],
    new Date("2026-11-05T12:00:00.000Z"),
  );
  assert.equal(running.status, "open");
});

test("opening rejects a close time in the past and normalizes a future one", () => {
  const now = new Date("2026-11-05T12:00:00.000Z");
  assert.equal(validateOpenRequest({}, now), null);
  assert.equal(validateOpenRequest({ closesAt: null }, now), null);
  assert.equal(validateOpenRequest({ closesAt: "2026-11-06T12:00:00.000Z" }, now), "2026-11-06T12:00:00.000Z");
  invalid(() => validateOpenRequest({ closesAt: "2026-11-05T11:59:59.000Z" }, now), 400, "poll_closes_at_in_past");
  invalid(() => validateOpenRequest({ closesAt: "not-a-date" }, now), 400, "poll_closes_at_invalid");
});

function row(status: "open" | "closed" | "announced" | "draft", voteCount = 0) {
  return {
    id: matchId,
    kind: "generic" as const,
    title: "Best goal",
    description: null,
    status,
    vote_mode: "anonymous" as const,
    match_id: null,
    period_start: null,
    period_end: null,
    opens_at: "2026-11-05T10:00:00.000Z",
    closes_at: null,
    candidates_frozen_at: null,
    closed_at: null,
    announced_at: null,
    cover_image_url: null,
    created_at: "2026-11-05T09:00:00.000Z",
    updated_at: "2026-11-05T09:00:00.000Z",
    voteCount,
  };
}

function candidate(playerId: string, voteCount: number) {
  return { id: playerId, player_id: playerId, display_name: "Player", sort_order: 0, vote_count: voteCount };
}

test("public projections never leak live vote counts before the announcement", () => {
  const open = publicPollDto(row("open"), [candidate(playerA, 9), candidate(playerB, 3)], []);
  assert.deepEqual(open.results, []);
  assert.deepEqual(open.winners, []);
  assert.equal(open.totalVotes, 0);

  const closed = publicPollDto(row("closed"), [candidate(playerA, 9), candidate(playerB, 3)], []);
  assert.deepEqual(closed.results, []);
  assert.equal(closed.totalVotes, 0);

  const announced = publicPollDto(
    row("announced"),
    [candidate(playerA, 9), candidate(playerB, 3)],
    [candidate(playerA, 9)],
  );
  assert.equal(announced.totalVotes, 12);
  assert.deepEqual(
    announced.results.map((entry) => [entry.candidateId, entry.votes, entry.share]),
    [
      [playerA, 9, 0.75],
      [playerB, 3, 0.25],
    ],
  );
  assert.deepEqual(
    announced.winners.map((entry) => entry.id),
    [playerA],
  );
});

test("draft and cancelled polls are never exposed publicly", () => {
  assert.throws(() => publicPollDto(row("draft"), [], []), /not exposed publicly/);
});
