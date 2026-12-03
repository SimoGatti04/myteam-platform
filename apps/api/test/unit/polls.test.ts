import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../src/platform/errors.js";
import {
  assertAnnouncementPolicy,
  assertAnnounceRequest,
  adminPollDto,
  effectivePollStatus,
  validatePollOptions,
  computeShares,
  hashVoterKey,
  isVoteWindowOpen,
  publicPollDto,
  validateOpenRequest,
  validatePollCreateRequest,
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

test("creating a new poll only permits anonymous voting", () => {
  invalid(
    () => validatePollCreateRequest({ kind: "generic", title: "Best chant", voteMode: "named" }),
    400,
    "poll_named_voting_not_supported",
  );
});

test("voter keys are stored only as a deterministic SHA-256 digest", () => {
  const key = "6f1c5b0e-4a2f-4d1c-9a55-2e5f9b7c8d10";
  const hash = hashVoterKey(key);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, key);
  assert.equal(hashVoterKey(key), hash);
  assert.notEqual(hashVoterKey(`${key} `), hash);
});

test("mixed options use one limit and reject duplicate or blank options", () => {
  assert.deepEqual(validatePollOptions([]), []);
  assert.deepEqual(validatePollOptions([{ playerId: playerA }]), [{ playerId: playerA, label: null }]);
  assert.deepEqual(validatePollOptions([{ playerId: playerA }, { text: "  Nessuno  " }]), [
    { playerId: playerA, label: null },
    { playerId: null, label: "Nessuno" },
  ]);
  invalid(() => validatePollOptions([{ playerId: playerA }, { playerId: playerA }]), 400, "poll_candidates_duplicated");
  invalid(() => validatePollOptions([{ text: "Sì" }, { text: "  SI\u0300  " }]), 400, "poll_candidates_duplicated");
  invalid(() => validatePollOptions([{ text: "  " }]), 400, "poll_candidate_text_required");
  const limit = Array.from({ length: 59 }, (_value, index) => ({ text: String(index) }));
  assert.equal(validatePollOptions([{ playerId: playerA }, ...limit]).length, 60);
  invalid(() => validatePollOptions([{ playerId: playerA }, ...limit, { text: "extra" }]), 400, "poll_candidates_count_invalid");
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

test("a poll with no votes cannot designate a winner", () => {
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

test("a text option can lead the tally without receiving a player award", () => {
  const text = { candidateId: "text", votes: 6, awardable: false };
  const player = { candidateId: "player", votes: 5, awardable: true };
  invalid(() => assertAnnouncementPolicy([text, player], ["text"]), 409, "poll_winner_not_top");
  invalid(() => assertAnnouncementPolicy([text, player], ["player"]), 409, "poll_winner_not_top");
  assert.deepEqual(assertAnnouncementPolicy([text, { ...player, votes: 6 }], ["player"]), ["player"]);
  assert.deepEqual(assertAnnouncementPolicy([{ ...text, awardable: true }, player], ["text"]), ["text"]);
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

test("published results and admin candidates use competition positions", () => {
  const playerC = "44444444-4444-4444-8444-444444444444";
  const playerD = "55555555-5555-4555-8555-555555555555";
  const candidates = [candidate(playerA, 15), candidate(playerB, 10), candidate(playerC, 10), candidate(playerD, 6)];
  const announced = publicPollDto(row("announced"), candidates, []);
  assert.deepEqual(announced.results.map((entry) => [entry.votes, entry.position]), [
    [15, 1], [10, 2], [10, 2], [6, 4],
  ]);

  const adminCandidates = candidates.map((entry) => ({
    id: entry.id,
    playerId: entry.player_id,
    displayName: entry.display_name,
    sortOrder: entry.sort_order,
    voteCount: entry.vote_count,
  }));
  const admin = adminPollDto(row("open"), adminCandidates, []);
  assert.deepEqual(admin.candidates.map((entry) => [entry.voteCount, entry.position]), [
    [15, 1], [10, 2], [10, 2], [6, 4],
  ]);
  const noVotes = adminPollDto(row("closed"), adminCandidates.map((candidate) => ({ ...candidate, voteCount: 0 })), []);
  assert.deepEqual(noVotes.candidates.map(({ position }) => position), [null, null, null, null]);
});

test("text options are visible and can lead published results without a player identity", () => {
  const option = { id: playerA, player_id: null, display_name: "Nessuno", sort_order: 0, vote_count: 4 };
  const open = publicPollDto(row("open"), [option], []);
  assert.deepEqual(open.candidates, [{ id: playerA, playerId: null, displayName: "Nessuno" }]);
  assert.deepEqual(open.results, []);
  const announced = publicPollDto(row("announced"), [option], [option]);
  assert.equal(announced.winners[0]?.playerId, null);
  assert.equal(announced.results[0]?.position, 1);
  assert.equal(announced.results[0]?.votes, 4);
});

test("draft and cancelled polls are never exposed publicly", () => {
  assert.throws(() => publicPollDto(row("draft"), [], []), /not exposed publicly/);
});

test("result visibility exposes only the selected public projection", () => {
  const candidate = { id: playerA, player_id: playerA, display_name: "A", sort_order: 0, vote_count: 2 };
  const hidden = publicPollDto({ ...row("announced"), result_visibility: "hidden" }, [candidate], [candidate]);
  assert.deepEqual(hidden.results, []);
  assert.deepEqual(hidden.winners, []);
  const winners = publicPollDto({ ...row("announced"), result_visibility: "winners" }, [candidate], [candidate]);
  assert.deepEqual(winners.results, []);
  assert.equal(winners.totalVotes, 0);
  assert.equal(winners.winners.length, 1);
  const full = publicPollDto({ ...row("announced"), result_visibility: "full" }, [candidate], [candidate]);
  assert.equal(full.results[0]?.votes, 2);
});
