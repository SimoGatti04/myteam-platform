import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  aggregateAllStats,
  aggregatePlayerStats,
  aggregateTeamStats,
  computeCoverageReport,
  computeLeaderboards,
  isAwardEligible,
} from "../src/aggregators.js";
import { adaptMatch, adaptPollWinnersToAwards } from "../src/adapters.js";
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
      lineupAppearances: 0,
      minutesPlayedMs: null,
      minutesAreComplete: false,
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
      lineupAppearances: 0,
      minutesPlayedMs: null,
      minutesAreComplete: false,
    };

    const leaderboards = computeLeaderboards([playerB, playerA]);
    assert.equal(leaderboards.topScorers[0].playerId, "p-a");
    assert.equal(leaderboards.topScorers[1].playerId, "p-b");
  });

  it("garantisce esclusione totale di minutaggi e assist da totali pubblici (PUBLIC-WEB.md)", () => {
    const matchWithAssist: StatMatch = {
      id: "m-assist",
      seasonId: "s-1",
      isOfficial: true,
      status: "completed",
      teamScore: 1,
      opponentScore: 0,
      rosterCoverage: "full",
      rosterEntries: [
        { playerId: "p-scorer", playerName: "Scorer", wasStarter: true },
        { playerId: "p-assister", playerName: "Assister", wasStarter: true },
      ],
      events: [
        {
          id: "ev-1",
          kind: "goal",
          side: "team",
          player: { id: "p-scorer", displayName: "Scorer" },
          assist: { id: "p-assister", displayName: "Assister" },
          minute: 20,
        },
      ],
    };

    const stats = aggregateAllStats([matchWithAssist]);
    const assister = stats.players.find((p) => p.playerId === "p-assister")!;
    assert.equal(assister.appearances, 1);
    assert.equal(assister.goals, 0);

    const recordKeys = Object.keys(assister);
    assert.equal(recordKeys.includes("assists"), false);
    assert.equal(recordKeys.includes("totalMinutes"), false);
    assert.equal(recordKeys.includes("minutesPlayed"), false);
    assert.equal(recordKeys.includes("assistsPerMatch"), false);
  });

  it("è compatibile con i sondaggi annunciati dal motore votazioni Core @3be200a", () => {
    const coreAnnouncedPoll = {
      id: "poll-uuid-1",
      kind: "player_of_month", // Formato Core @3be200a
      title: "Player of the Month Ottobre",
      status: "announced",
      matchId: null,
      seasonId: "s-1",
      isOfficialMatch: true,
      winners: [
        { playerId: "p-1", displayName: "Vincitore 1" },
        { playerId: "p-2", displayName: "Vincitore 2" },
      ],
    };

    const awards = adaptPollWinnersToAwards(coreAnnouncedPoll);
    assert.equal(awards.length, 2);
    assert.equal(awards[0].isSharedWinner, true);
    assert.equal(awards[1].isSharedWinner, true);

    const players = aggregatePlayerStats([], awards);
    const p1 = players.find((p) => p.playerId === "p-1");
    const p2 = players.find((p) => p.playerId === "p-2");
    assert.equal(p1?.playerOfTheMonthCount, 1);
    assert.equal(p2?.playerOfTheMonthCount, 1);

    const unannounced = adaptPollWinnersToAwards({
      ...coreAnnouncedPoll,
      status: "open",
    });
    assert.equal(unannounced.length, 0);

    const generic = adaptPollWinnersToAwards({
      ...coreAnnouncedPoll,
      kind: "generic",
    });
    assert.equal(generic.length, 0);
  });
  it("tratta l'ufficialità mancante come non ufficiale, non come default ufficiale", () => {
    const adapted = adaptMatch({
      id: "m-missing-officiality",
      season_id: "s-1",
      status: "completed",
      team_score: 1,
      opponent_score: 0,
    });
    assert.equal(adapted.isOfficial, false);
    assert.equal(aggregateTeamStats([adapted]).matchesPlayed, 0);

    const explicitFriendly = adaptMatch({
      id: "m-explicit-friendly",
      season_id: "s-1",
      is_official: false,
      status: "completed",
      team_score: 1,
      opponent_score: 0,
    });
    assert.equal(aggregateTeamStats([explicitFriendly]).matchesPlayed, 0);
  });

  it("non considera completa una distinta presente senza dichiarazione di copertura", () => {
    const match: StatMatch = {
      id: "m-roster-no-coverage",
      seasonId: "s-1",
      isOfficial: true,
      status: "completed",
      teamScore: 1,
      opponentScore: 0,
      rosterEntries: [{ playerId: "p-1", wasStarter: true }],
    };

    const coverage = computeCoverageReport([match]);
    assert.equal(coverage.matchesWithFullRoster, 0);
    assert.equal(coverage.matchesWithPartialRoster, 1);
    assert.equal(coverage.hasCompleteRosterCoverage, false);
  });

  it("non rende ufficiale un POTM privo di gara o attestazione esplicita", () => {
    const unlinkedPotm: StatAward = {
      id: "potm-unlinked",
      kind: "potm",
      playerId: "p-1",
    };
    assert.equal(isAwardEligible(unlinkedPotm, new Map()), false);

    const attestedPotm: StatAward = {
      id: "potm-attested",
      kind: "potm",
      playerId: "p-1",
      isOfficialMatch: true,
    };
    assert.equal(isAwardEligible(attestedPotm, new Map()), true);
  });

  it("applica il filtro competizione ai premi e non attribuisce il POM a una singola competizione", () => {
    const leagueMatch: StatMatch = {
      id: "m-league",
      seasonId: "s-1",
      competitionId: "league",
      isOfficial: true,
      status: "completed",
      teamScore: 1,
      opponentScore: 0,
    };
    const cupMatch: StatMatch = {
      id: "m-cup",
      seasonId: "s-1",
      competitionId: "cup",
      isOfficial: true,
      status: "completed",
      teamScore: 2,
      opponentScore: 0,
    };
    const awards: StatAward[] = [
      {
        id: "potm-league",
        kind: "potm",
        playerId: "p-1",
        matchId: "m-league",
        seasonId: "s-1",
      },
      {
        id: "potm-cup",
        kind: "potm",
        playerId: "p-2",
        matchId: "m-cup",
        seasonId: "s-1",
      },
      {
        id: "pom-s1",
        kind: "player_of_month",
        playerId: "p-3",
        seasonId: "s-1",
      },
    ];

    const players = aggregatePlayerStats([leagueMatch, cupMatch], awards, {
      competitionId: "league",
    });
    assert.equal(players.find((p) => p.playerId === "p-1")?.potmCount, 1);
    assert.equal(players.find((p) => p.playerId === "p-2")?.potmCount ?? 0, 0);
    assert.equal(players.find((p) => p.playerId === "p-3")?.playerOfTheMonthCount ?? 0, 0);
  });

});
