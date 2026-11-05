import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  aggregateAllStats,
  aggregatePlayerStats,
  aggregateTeamStats,
  computeCoverageReport,
  computeLeaderboards,
} from "../src/aggregators.js";
import type { StatAward, StatMatch } from "../src/types.js";

describe("Edge Cases e Robustezza Statistiche", () => {
  it("gestisce zero partite senza errori o divisioni per zero", () => {
    const stats = aggregateAllStats([]);
    assert.equal(stats.team.matchesPlayed, 0);
    assert.equal(stats.team.wins, 0);
    assert.equal(stats.team.draws, 0);
    assert.equal(stats.team.losses, 0);
    assert.equal(stats.team.goalsFor, 0);
    assert.equal(stats.team.goalsAgainst, 0);
    assert.equal(stats.team.goalDifference, 0);
    assert.equal(stats.team.winRatePercentage, 0);
    assert.deepEqual(stats.team.streak, []);
    assert.equal(stats.players.length, 0);
    assert.equal(stats.coverage.totalCompletedMatches, 0);
    assert.equal(stats.coverage.hasCompleteRosterCoverage, false);
  });

  it("gestisce partite con punteggio nullo o non valido ignorandole dall'outcome W/D/L", () => {
    const matchWithNullScore: StatMatch = {
      id: "m-null",
      seasonId: "s-1",
      isOfficial: true,
      status: "completed",
      teamScore: null,
      opponentScore: null,
    };
    const teamStats = aggregateTeamStats([matchWithNullScore]);
    assert.equal(teamStats.matchesPlayed, 0);
    assert.deepEqual(teamStats.streak, []);
  });

  it("gestisce partite senza data o con date uguali mantenendo stabilità dell'ordinamento", () => {
    const matches: StatMatch[] = [
      {
        id: "m-1",
        seasonId: "s-1",
        isOfficial: true,
        status: "completed",
        teamScore: 1,
        opponentScore: 0,
        scheduledAt: null,
      },
      {
        id: "m-2",
        seasonId: "s-1",
        isOfficial: true,
        status: "completed",
        teamScore: 0,
        opponentScore: 2,
        scheduledAt: "2026-10-10T10:00:00Z",
      },
    ];
    const teamStats = aggregateTeamStats(matches);
    assert.equal(teamStats.matchesPlayed, 2);
    assert.equal(teamStats.wins, 1);
    assert.equal(teamStats.losses, 1);
  });

  it("mantiene le statistiche di un giocatore che ha lasciato la squadra (ex giocatore)", () => {
    const match: StatMatch = {
      id: "m-ex",
      seasonId: "s-1",
      isOfficial: true,
      status: "completed",
      teamScore: 2,
      opponentScore: 1,
      rosterCoverage: "full",
      rosterEntries: [
        { playerId: "p-ex-player", playerName: "Ex Player", wasStarter: true },
      ],
      events: [
        {
          id: "ev-ex-1",
          kind: "goal",
          side: "team",
          player: { id: "p-ex-player", displayName: "Ex Player" },
          minute: 10,
        },
      ],
    };

    const players = aggregatePlayerStats([match]);
    const exPlayer = players.find((p) => p.playerId === "p-ex-player");
    assert.ok(exPlayer);
    assert.equal(exPlayer?.goals, 1);
    assert.equal(exPlayer?.appearances, 1);
    assert.equal(exPlayer?.goalsPerAppearance, 1.0);
  });

  it("gestisce un giocatore con sole presenze (es. Portiere) senza gol con media gol 0", () => {
    const match: StatMatch = {
      id: "m-gk",
      seasonId: "s-1",
      isOfficial: true,
      status: "completed",
      teamScore: 1,
      opponentScore: 0,
      rosterCoverage: "full",
      rosterEntries: [
        { playerId: "p-gk", playerName: "Portiere", wasStarter: true },
      ],
    };
    const players = aggregatePlayerStats([match]);
    const gk = players.find((p) => p.playerId === "p-gk");
    assert.equal(gk?.appearances, 1);
    assert.equal(gk?.goals, 0);
    assert.equal(gk?.goalsPerAppearance, 0);
  });

  it("non duplica il riconoscimento se lo stesso ID premio viene processato più volte", () => {
    const award: StatAward = {
      id: "potm-unique-id",
      kind: "potm",
      playerId: "p-1",
      playerName: "Player 1",
      isOfficialMatch: true,
    };
    const players = aggregatePlayerStats([], [award, award]);
    const p1 = players.find((p) => p.playerId === "p-1");
    assert.equal(p1?.potmCount, 1);
    assert.equal(p1?.totalAwards, 1);
  });

  it("filtra i premi per stagione quando specificato", () => {
    const awards: StatAward[] = [
      {
        id: "award-s1",
        kind: "player_of_the_month",
        playerId: "p-1",
        seasonId: "s-1",
        isOfficialMatch: true,
      },
      {
        id: "award-s2",
        kind: "player_of_the_month",
        playerId: "p-1",
        seasonId: "s-2",
        isOfficialMatch: true,
      },
    ];
    const players = aggregatePlayerStats([], awards, { seasonId: "s-1" });
    const p1 = players.find((p) => p.playerId === "p-1");
    assert.equal(p1?.playerOfTheMonthCount, 1);
  });

  it("risolve parità di gol premiando chi ha meno presenze (miglior media gol)", () => {
    const playerA = {
      playerId: "p-a",
      playerName: "A",
      appearances: 5,
      goals: 5,
      yellowCards: 0,
      redCards: 0,
      potmCount: 0,
      playerOfTheMonthCount: 0,
      totalAwards: 0,
      goalsPerAppearance: 1.0,
      recordedAppearancesCount: 0,
    };
    const playerB = {
      playerId: "p-b",
      playerName: "B",
      appearances: 10,
      goals: 5,
      yellowCards: 0,
      redCards: 0,
      potmCount: 0,
      playerOfTheMonthCount: 0,
      totalAwards: 0,
      goalsPerAppearance: 0.5,
      recordedAppearancesCount: 0,
    };

    const leaderboards = computeLeaderboards([playerB, playerA]);
    // playerA ha fatto 5 gol in 5 presenze, playerB in 10 presenze -> playerA deve essere primo
    assert.equal(leaderboards.topScorers[0].playerId, "p-a");
    assert.equal(leaderboards.topScorers[1].playerId, "p-b");
  });
});
