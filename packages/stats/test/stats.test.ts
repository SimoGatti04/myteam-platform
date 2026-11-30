import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  aggregateAllStats,
  aggregatePlayerStats,
  aggregateTeamStats,
  computeCoverageReport,
  computeLeaderboards,
  didPlayerEnterPitch,
  isAwardEligible,
  isMatchInFilter,
} from "../src/aggregators.js";
import {
  adaptAward,
  adaptMatch,
  adaptMatchEvent,
  adaptRosterEntry,
} from "../src/adapters.js";
import {
  COMPETITION_CUP_ID,
  COMPETITION_LEAGUE_ID,
  FIXTURE_AWARDS,
  FIXTURE_STANDING_RELIABLE,
  FIXTURE_STANDING_UNRELIABLE,
  MATCH_1_OFFICIAL_WIN,
  MATCH_2_OFFICIAL_DRAW,
  MATCH_3_FRIENDLY_WIN,
  MATCH_4_SCHEDULED,
  MATCH_5_CANCELLED,
  MATCH_6_PARTIAL_COVERAGE,
  PLAYER_BIANCHI,
  PLAYER_EX,
  PLAYER_NERI,
  PLAYER_PORTIERE,
  PLAYER_ROSSI,
  PLAYER_VERDI,
  SEASON_2026_ID,
} from "../fixtures/matches.fixture.js";
import type { StatMatch } from "../src/types.js";

const ALL_MATCHES = [
  MATCH_1_OFFICIAL_WIN,
  MATCH_2_OFFICIAL_DRAW,
  MATCH_3_FRIENDLY_WIN,
  MATCH_4_SCHEDULED,
  MATCH_5_CANCELLED,
  MATCH_6_PARTIAL_COVERAGE,
];

describe("Pure Stats Aggregations Module", () => {
  describe("Filtri e perimetro gare", () => {
    it("esclude partite non completate (scheduled, cancelled)", () => {
      assert.equal(isMatchInFilter(MATCH_4_SCHEDULED), false);
      assert.equal(isMatchInFilter(MATCH_5_CANCELLED), false);
    });

    it("include solo gare ufficiali per default ed esclude amichevoli", () => {
      assert.equal(isMatchInFilter(MATCH_1_OFFICIAL_WIN), true);
      assert.equal(isMatchInFilter(MATCH_2_OFFICIAL_DRAW), true);
      assert.equal(isMatchInFilter(MATCH_3_FRIENDLY_WIN), false); // amichevole esclusa per default
    });

    it("include amichevoli solo con filtro esplicito includeFriendlies: true", () => {
      assert.equal(
        isMatchInFilter(MATCH_3_FRIENDLY_WIN, { includeFriendlies: true }),
        true,
      );
    });

    it("filtra per competizione specifica quando richiesto", () => {
      assert.equal(
        isMatchInFilter(MATCH_1_OFFICIAL_WIN, {
          competitionId: COMPETITION_LEAGUE_ID,
        }),
        true,
      );
      assert.equal(
        isMatchInFilter(MATCH_2_OFFICIAL_DRAW, {
          competitionId: COMPETITION_LEAGUE_ID,
        }),
        false,
      );
    });
  });

  describe("Statistiche squadra (W/D/L, GF/GS, WinRate, Streak)", () => {
    it("calcola correttamente W/D/L e GF/GS per il perimetro ufficiale predefinito", () => {
      // Nel perimetro ufficiale ci sono Match 1 (W 3-1), Match 2 (D 2-2), Match 6 (L 0-2)
      // Totale gare: 3 (1 W, 1 D, 1 L)
      // GF: 3 + 2 + 0 = 5
      // GS: 1 + 2 + 2 = 5
      // Diff reti: 0
      // Win Rate: 1 / 3 = 33.33%
      const stats = aggregateTeamStats(ALL_MATCHES);
      assert.equal(stats.matchesPlayed, 3);
      assert.equal(stats.wins, 1);
      assert.equal(stats.draws, 1);
      assert.equal(stats.losses, 1);
      assert.equal(stats.goalsFor, 5);
      assert.equal(stats.goalsAgainst, 5);
      assert.equal(stats.goalDifference, 0);
      assert.equal(stats.winRatePercentage, 33.33);
      // Andamento cronologico per data: Match 1 (10 Ott), Match 2 (17 Ott), Match 6 (24 Ott) -> W, D, L
      assert.deepEqual(stats.streak, ["W", "D", "L"]);
      assert.deepEqual(stats.recentForm, [
        { outcome: "W", opponentName: null },
        { outcome: "D", opponentName: null },
        { outcome: "L", opponentName: null },
      ]);
    });

    it("include amichevoli nei totali di squadra quando richiesto esplicitamente", () => {
      // Con amichevoli: Match 3 (25 Set, W 5-0) precede Match 1, 2, 6
      // Totale gare: 4 (2 W, 1 D, 1 L)
      // GF: 5 + 3 + 2 + 0 = 10
      // GS: 0 + 1 + 2 + 2 = 5
      // Diff reti: +5
      // Win Rate: 2 / 4 = 50.00%
      // Streak: Match 3 (W), Match 1 (W), Match 2 (D), Match 6 (L) -> W, W, D, L
      const stats = aggregateTeamStats(ALL_MATCHES, { includeFriendlies: true });
      assert.equal(stats.matchesPlayed, 4);
      assert.equal(stats.wins, 2);
      assert.equal(stats.draws, 1);
      assert.equal(stats.losses, 1);
      assert.equal(stats.goalsFor, 10);
      assert.equal(stats.goalsAgainst, 5);
      assert.equal(stats.goalDifference, 5);
      assert.equal(stats.winRatePercentage, 50.0);
      assert.deepEqual(stats.streak, ["W", "W", "D", "L"]);
    });

    it("mostra posizione squadra solo se attendibile, la omette se inattendibile", () => {
      const statsReliable = aggregateTeamStats(
        ALL_MATCHES,
        {},
        FIXTURE_STANDING_RELIABLE,
      );
      assert.equal(statsReliable.standingPosition, 3);
      assert.equal(statsReliable.totalTeamsInStanding, 12);

      const statsUnreliable = aggregateTeamStats(
        ALL_MATCHES,
        {},
        FIXTURE_STANDING_UNRELIABLE,
      );
      assert.equal(statsUnreliable.standingPosition, null);
      assert.equal(statsUnreliable.totalTeamsInStanding, null);
    });
  });

  describe("Presenze giocatori - SOLO chi è effettivamente entrato in campo", () => {
    it("distingue titolari, subentrati ed esclude panchinari non utilizzati", () => {
      assert.equal(didPlayerEnterPitch({ wasStarter: true }), true);
      assert.equal(didPlayerEnterPitch({ substitutedInMinute: 55 }), true);
      assert.equal(didPlayerEnterPitch({ playedInMatch: true }), true);

      // Panchinaro mai entrato
      assert.equal(
        didPlayerEnterPitch({ wasStarter: false, substitutedInMinute: null }),
        false,
      );
      assert.equal(didPlayerEnterPitch({ wasStarter: false }), false);
      assert.equal(didPlayerEnterPitch({}), false);
    });

    it("in Match 1 Neri era solo in distinta ma non è mai entrato in campo: 0 presenze", () => {
      const players = aggregatePlayerStats([MATCH_1_OFFICIAL_WIN]);
      const neri = players.find((p) => p.playerId === PLAYER_NERI.id);
      // Neri non è entrato e non ha eventi: non deve avere presenze
      assert.equal(neri, undefined);

      const rossi = players.find((p) => p.playerId === PLAYER_ROSSI.id);
      assert.equal(rossi?.appearances, 1);

      const verdi = players.find((p) => p.playerId === PLAYER_VERDI.id);
      assert.equal(verdi?.appearances, 1); // subentrato al 55'
    });

    it("uscite e rientri multipli nella stessa gara producono una sola presenza (Neri in Match 2)", () => {
      const players = aggregatePlayerStats([MATCH_2_OFFICIAL_DRAW]);
      const neri = players.find((p) => p.playerId === PLAYER_NERI.id);
      assert.equal(neri?.appearances, 1);
    });

    it("se un giocatore segna o riceve un cartellino in gara senza distinta, la presenza è accertata", () => {
      // In Match 6 (partial/result_only), PLAYER_EX ha preso un cartellino giallo
      const players = aggregatePlayerStats([MATCH_6_PARTIAL_COVERAGE]);
      const ex = players.find((p) => p.playerId === PLAYER_EX.id);
      assert.equal(ex?.appearances, 1);
      assert.equal(ex?.yellowCards, 1);
    });
  });

  describe("Gol, Cartellini e Classifiche interne", () => {
    it("aggrega gol e cartellini corretti sui match ufficiali", () => {
      const players = aggregatePlayerStats(ALL_MATCHES);

      const rossi = players.find((p) => p.playerId === PLAYER_ROSSI.id);
      // Rossi ha segnato 2 gol in Match 1 e 1 gol in Match 2 -> 3 gol ufficiali
      assert.equal(rossi?.goals, 3);
      assert.equal(rossi?.appearances, 2);
      assert.equal(rossi?.goalsPerAppearance, 1.5);

      const bianchi = players.find((p) => p.playerId === PLAYER_BIANCHI.id);
      // Bianchi: 1 gol in Match 1, 1 cartellino giallo in Match 1
      assert.equal(bianchi?.goals, 1);
      assert.equal(bianchi?.yellowCards, 1);
      assert.equal(bianchi?.redCards, 0);

      const verdi = players.find((p) => p.playerId === PLAYER_VERDI.id);
      // Verdi: 1 gol in Match 2, 1 cartellino rosso in Match 2
      assert.equal(verdi?.goals, 1);
      assert.equal(verdi?.redCards, 1);
    });

    it("i gol in amichevole non alterano la classifica marcatori ufficiale", () => {
      // In amichevole Neri ha fatto 2 gol
      const playersOfficial = aggregatePlayerStats(ALL_MATCHES);
      const neriOfficial = playersOfficial.find((p) => p.playerId === PLAYER_NERI.id);
      assert.equal(neriOfficial?.goals ?? 0, 0);

      const playersWithFriendlies = aggregatePlayerStats(ALL_MATCHES, [], {
        includeFriendlies: true,
      });
      const neriFriendly = playersWithFriendlies.find(
        (p) => p.playerId === PLAYER_NERI.id,
      );
      assert.equal(neriFriendly?.goals, 2);
      assert.equal(neriFriendly?.appearances, 2); // Match 2 (uff) + Match 3 (amich)
    });

    it("genera correttamente le classifiche topScorers, topAppearances, topAwards", () => {
      const { leaderboards } = aggregateAllStats(ALL_MATCHES, FIXTURE_AWARDS);

      // Top Scorer: Rossi (3 gol) deve essere in cima
      assert.equal(leaderboards.topScorers[0].playerId, PLAYER_ROSSI.id);
      assert.equal(leaderboards.topScorers[0].goals, 3);

      // Top Appearances: Portiere, Rossi, Bianchi hanno 2 presenze ufficiali
      assert.ok(leaderboards.topAppearances.length >= 3);
      assert.equal(leaderboards.topAppearances[0].appearances, 2);

      // Top Awards: Rossi ha vinto POTM m1, POTM m2 (pari merito), Player of the Month Ottobre, e 1 storico
      assert.equal(leaderboards.topAwards[0].playerId, PLAYER_ROSSI.id);
      assert.ok(leaderboards.topAwards[0].totalAwards >= 3);
    });

    it("conta le presenze in distinta separatamente dalle presenze D5", () => {
      const listedOnly: StatMatch = {
        id: "listed-only-match",
        seasonId: "season-1",
        isOfficial: true,
        status: "completed",
        rosterCoverage: "full",
        listedPlayers: [{ id: "listed-player", displayName: "Listed Player" }],
      };

      const result = aggregateAllStats([listedOnly]);
      const listedPlayer = result.players.find((player) => player.playerId === "listed-player");

      assert.equal(listedPlayer?.lineupAppearances, 1);
      assert.equal(listedPlayer?.appearances, 0, "listing in the lineup must not satisfy D5 participation");
      assert.equal(result.leaderboards.topLineupAppearances[0]?.playerId, "listed-player");
      assert.equal(result.leaderboards.topAppearances.some((player) => player.playerId === "listed-player"), false);
    });
  });

  describe("Premi ufficiali e storici (POTM, Player of the Month)", () => {
    it("scarta POTM assegnati per gare amichevoli", () => {
      const matchesMap = new Map<string, StatMatch>(
        ALL_MATCHES.map((m) => [m.id, m]),
      );
      const invalidAward = FIXTURE_AWARDS.find(
        (a) => a.id === "award-potm-friendly-invalid",
      )!;
      assert.equal(isAwardEligible(invalidAward, matchesMap), false);
    });

    it("assegna +1 riconoscimento a ciascun vincitore in caso di pari merito", () => {
      const players = aggregatePlayerStats(
        [MATCH_1_OFFICIAL_WIN, MATCH_2_OFFICIAL_DRAW],
        FIXTURE_AWARDS,
      );
      const rossi = players.find((p) => p.playerId === PLAYER_ROSSI.id)!;
      const bianchi = players.find((p) => p.playerId === PLAYER_BIANCHI.id)!;

      // In Match 2 hanno pareggiato: entrambi devono avere il POTM accreditato
      assert.ok(bianchi.potmCount >= 1);
      assert.ok(rossi.potmCount >= 2); // POTM Match 1 + POTM Match 2
    });

    it("conteggia premi storici registrati dall'admin tra i riconoscimenti", () => {
      const players = aggregatePlayerStats(
        [MATCH_1_OFFICIAL_WIN, MATCH_2_OFFICIAL_DRAW],
        FIXTURE_AWARDS,
      );
      const rossi = players.find((p) => p.playerId === PLAYER_ROSSI.id)!;
      assert.equal(rossi.playerOfTheMonthCount, 2); // 1 voto + 1 storico
    });
  });

  describe("Copertura parziale e partite storiche", () => {
    it("rileva correttamente quando la copertura delle distinte è parziale o incompleta", () => {
      const coverage = computeCoverageReport(ALL_MATCHES);
      assert.equal(coverage.totalCompletedMatches, 3); // 3 ufficiali completate
      assert.equal(coverage.matchesWithFullRoster, 2); // Match 1 e Match 2
      assert.equal(coverage.matchesWithoutRoster, 1); // Match 6 (result_only)
      assert.equal(coverage.hasCompleteRosterCoverage, false);
    });

    it("marca le presenze con recordedAppearancesCount per evitare totali fuorvianti", () => {
      const players = aggregatePlayerStats(ALL_MATCHES);
      const ex = players.find((p) => p.playerId === PLAYER_EX.id);
      assert.equal(ex?.appearances, 1);
      assert.equal(ex?.recordedAppearancesCount, 1);
    });
  });

  describe("Adattatori a tipi generici/flessibili", () => {
    it("adatta record con snake_case o camelCase da sorgenti esterne", () => {
      const rawMatch = {
        id: "m-raw-1",
        season_id: "s-1",
        is_official: true,
        status: "completed",
        team_score: 2,
        opponent_score: 1,
        roster_coverage: "full",
        roster_entries: [
          {
            player_id: "p-raw-1",
            player_name: "Raw Player",
            was_starter: true,
          },
        ],
        events: [
          {
            id: "ev-raw-1",
            kind: "goal",
            team_side: "team",
            player_id: "p-raw-1",
            minute: 15,
          },
        ],
      };

      const adapted = adaptMatch(rawMatch);
      assert.equal(adapted.id, "m-raw-1");
      assert.equal(adapted.seasonId, "s-1");
      assert.equal(adapted.teamScore, 2);
      assert.equal(adapted.opponentScore, 1);
      assert.equal(adapted.events?.[0].player?.id, "p-raw-1");
      assert.equal(adapted.rosterEntries?.[0].wasStarter, true);

      const stats = aggregateAllStats([adapted]);
      assert.equal(stats.team.matchesPlayed, 1);
      assert.equal(stats.team.wins, 1);
      assert.equal(stats.players[0].goals, 1);
      assert.equal(stats.players[0].appearances, 1);
    });
  });
});
