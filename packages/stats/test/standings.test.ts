import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateCompetitionStandings, type StandingsMatch, type StandingsParticipant } from "../src/standings.js";

const participants: StandingsParticipant[] = [
  { participantId: "a", teamName: "A", isOurTeam: true },
  { participantId: "b", teamName: "B", isOurTeam: false },
  { participantId: "c", teamName: "C", isOurTeam: false },
];
const match = (homeParticipantId: string, awayParticipantId: string, homeScore: number | null, awayScore: number | null,
  status: StandingsMatch["status"] = "completed", isLive = false): StandingsMatch => ({
  homeParticipantId, awayParticipantId, homeScore, awayScore, status, isLive,
});

test("standings include valid third-party and live results, ignore unplayed/cancelled and mark unknown played scores", () => {
  const result = calculateCompetitionStandings(participants, [
    match("b", "c", 2, 0),
    match("a", "b", 1, 2, "scheduled", true),
    match("a", "c", null, null, "completed"),
    match("c", "a", 99, 0, "cancelled"),
    match("a", "c", null, null, "scheduled"),
  ]);
  assert.equal(result.hasMissingResults, true);
  assert.deepEqual(result.rows.map(({ participantId, played, points, rank }) => [participantId, played, points, rank]), [
    ["b", 2, 6, 1], ["a", 1, 0, 2], ["c", 1, 0, 3],
  ]);
});

test("configured head-to-head only resolves a tie when every pair has an available result", () => {
  const complete = calculateCompetitionStandings(participants, [
    match("a", "b", 1, 0), match("b", "c", 1, 0), match("c", "a", 1, 0),
  ]);
  assert.deepEqual(complete.rows.map(({ participantId, rank }) => [participantId, rank]), [["a", 1], ["b", 1], ["c", 1]]);

  const incomplete = calculateCompetitionStandings(participants, [
    match("a", "b", 1, 1), match("b", "c", 1, 1),
  ]);
  assert.deepEqual(incomplete.rows.map(({ participantId, rank }) => [participantId, rank]), [["b", 1], ["a", 2], ["c", 2]]);
});

test("equal places retain sports rank while point adjustments and custom rules apply exactly once", () => {
  const result = calculateCompetitionStandings([
    ...participants,
    { participantId: "d", teamName: "D", isOurTeam: false, pointsAdjustment: -2 },
  ], [match("a", "b", 1, 0)], {
    pointsWin: 5, pointsDraw: 2, pointsLoss: -1,
    tiebreakPriority: ["wins"],
  });
  assert.deepEqual(result.rows.map(({ participantId, basePoints, pointsAdjustment, points, rank }) =>
    [participantId, basePoints, pointsAdjustment, points, rank]), [
    ["a", 5, 0, 5, 1], ["c", 0, 0, 0, 2], ["b", -1, 0, -1, 3], ["d", 0, -2, -2, 4],
  ]);
});

test("head-to-head resolves only a fully compared group after configured overall criteria", () => {
  const four = [
    ...participants,
    { participantId: "d", teamName: "D", isOurTeam: false },
  ];
  const result = calculateCompetitionStandings(four, [
    match("a", "b", 1, 0), match("a", "c", 1, 0), match("b", "c", 1, 0),
    match("b", "d", 1, 0), match("b", "d", 0, 1),
    match("a", "d", 0, 1), match("a", "d", 0, 1),
    match("c", "d", 1, 0), match("c", "d", 1, 0),
  ]);
  assert.deepEqual(result.rows.filter(({ participantId }) => ["a", "b", "c"].includes(participantId))
    .map(({ participantId, points, goalDifference, goalsFor, wins, rank }) =>
      [participantId, points, goalDifference, goalsFor, wins, rank]), [
      ["a", 6, 0, 2, 2, 2], ["b", 6, 0, 2, 2, 3], ["c", 6, 0, 2, 2, 4],
    ]);
});

test("invalid standings criteria fail closed", () => {
  assert.throws(() => calculateCompetitionStandings(participants, [], {
    tiebreakPriority: ["wins", "wins"],
  }), /standings_tiebreak_priority_invalid/);
  assert.throws(() => calculateCompetitionStandings(participants, [], {
    tiebreakPriority: ["unknown"] as never,
  }), /standings_tiebreak_priority_invalid/);
});

test("invalid participant mappings fail closed", () => {
  assert.throws(() => calculateCompetitionStandings(participants, [match("a", "missing", 1, 0)]),
    /standings_match_participant_not_found/);
});
