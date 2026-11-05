import type { StatAward, StatMatch, TeamStandingPosition } from "../src/types.js";

export const SEASON_2026_ID = "season-2026-2027";
export const COMPETITION_LEAGUE_ID = "comp-csi-campionato";
export const COMPETITION_CUP_ID = "comp-csi-coppa";

export const PLAYER_ROSSI = { id: "p-rossi", displayName: "Mario Rossi" };
export const PLAYER_BIANCHI = { id: "p-bianchi", displayName: "Luigi Bianchi" };
export const PLAYER_VERDI = { id: "p-verdi", displayName: "Giuseppe Verdi" };
export const PLAYER_NERI = { id: "p-neri", displayName: "Marco Neri" }; // Panchinaro fisso
export const PLAYER_PORTIERE = { id: "p-portiere", displayName: "Gianluigi Portiere" };
export const PLAYER_EX = { id: "p-ex", displayName: "Alex ExGiocatore" }; // Ha lasciato la squadra

/**
 * Fixture: Match 1 - Gara Ufficiale di Campionato (Vinta 3-1)
 * Distinta completa:
 * - Rossi, Bianchi, Portiere titolari (entrati)
 * - Verdi in panchina ma entra al 55' (entrato)
 * - Neri in panchina per 90' senza mai entrare (NON entrato)
 * Eventi:
 * - Rossi gol al 12'
 * - Bianchi gol al 40'
 * - Rossi gol al 60'
 * - Opponent gol al 75'
 * - Bianchi cartellino giallo al 30'
 */
export const MATCH_1_OFFICIAL_WIN: StatMatch = {
  id: "match-01-win",
  seasonId: SEASON_2026_ID,
  competitionId: COMPETITION_LEAGUE_ID,
  isOfficial: true,
  status: "completed",
  teamScore: 3,
  opponentScore: 1,
  scheduledAt: "2026-10-10T15:00:00Z",
  rosterCoverage: "full",
  rosterEntries: [
    { playerId: PLAYER_ROSSI.id, playerName: PLAYER_ROSSI.displayName, wasStarter: true },
    { playerId: PLAYER_BIANCHI.id, playerName: PLAYER_BIANCHI.displayName, wasStarter: true },
    { playerId: PLAYER_PORTIERE.id, playerName: PLAYER_PORTIERE.displayName, wasStarter: true },
    {
      playerId: PLAYER_VERDI.id,
      playerName: PLAYER_VERDI.displayName,
      wasStarter: false,
      substitutedInMinute: 55,
    },
    {
      playerId: PLAYER_NERI.id,
      playerName: PLAYER_NERI.displayName,
      wasStarter: false,
      // Neri resta in panchina: nessun minuto di ingresso e wasStarter = false
    },
  ],
  events: [
    {
      id: "ev-01",
      kind: "goal",
      side: "team",
      player: PLAYER_ROSSI,
      minute: 12,
      period: 1,
    },
    {
      id: "ev-02",
      kind: "yellow_card",
      side: "team",
      player: PLAYER_BIANCHI,
      minute: 30,
      period: 1,
    },
    {
      id: "ev-03",
      kind: "goal",
      side: "team",
      player: PLAYER_BIANCHI,
      minute: 40,
      period: 1,
    },
    {
      id: "ev-04",
      kind: "goal",
      side: "team",
      player: PLAYER_ROSSI,
      minute: 60,
      period: 2,
    },
    {
      id: "ev-05",
      kind: "goal",
      side: "opponent",
      minute: 75,
      period: 2,
    },
  ],
};

/**
 * Fixture: Match 2 - Gara Ufficiale di Coppa (Pareggio 2-2)
 * Distinta completa:
 * - Rossi, Verdi, Portiere titolari
 * - Bianchi subentra al 60'
 * - Neri entra al 70' e poi riese al 85' e rientra al 88' (regola calcetto: uscite/rientri multipli = 1 sola presenza)
 */
export const MATCH_2_OFFICIAL_DRAW: StatMatch = {
  id: "match-02-draw",
  seasonId: SEASON_2026_ID,
  competitionId: COMPETITION_CUP_ID,
  isOfficial: true,
  status: "completed",
  teamScore: 2,
  opponentScore: 2,
  scheduledAt: "2026-10-17T15:00:00Z",
  rosterCoverage: "full",
  rosterEntries: [
    { playerId: PLAYER_ROSSI.id, playerName: PLAYER_ROSSI.displayName, wasStarter: true },
    { playerId: PLAYER_VERDI.id, playerName: PLAYER_VERDI.displayName, wasStarter: true },
    { playerId: PLAYER_PORTIERE.id, playerName: PLAYER_PORTIERE.displayName, wasStarter: true },
    {
      playerId: PLAYER_BIANCHI.id,
      playerName: PLAYER_BIANCHI.displayName,
      wasStarter: false,
      substitutedInMinute: 60,
    },
    {
      playerId: PLAYER_NERI.id,
      playerName: PLAYER_NERI.displayName,
      wasStarter: false,
      substitutedInMinute: 70, // Entrato!
    },
    {
      // Stesso giocatore registrato nuovamente per rientro volante (es. calcio a 5/7 o cambio volante)
      playerId: PLAYER_NERI.id,
      playerName: PLAYER_NERI.displayName,
      wasStarter: false,
      substitutedInMinute: 88,
    },
  ],
  events: [
    {
      id: "ev-06",
      kind: "goal",
      side: "team",
      player: PLAYER_VERDI,
      minute: 20,
    },
    {
      id: "ev-07",
      kind: "goal",
      side: "opponent",
      minute: 45,
    },
    {
      id: "ev-08",
      kind: "goal",
      side: "opponent",
      minute: 65,
    },
    {
      id: "ev-09",
      kind: "goal",
      side: "team",
      player: PLAYER_ROSSI,
      minute: 89,
    },
    {
      id: "ev-10",
      kind: "red_card",
      side: "team",
      player: PLAYER_VERDI,
      minute: 90,
    },
  ],
};

/**
 * Fixture: Match 3 - Amichevole precampionato (Vinta 5-0)
 * Non deve essere conteggiata per default nelle statistiche ufficiali!
 */
export const MATCH_3_FRIENDLY_WIN: StatMatch = {
  id: "match-03-friendly",
  seasonId: SEASON_2026_ID,
  competitionId: null,
  isOfficial: false,
  status: "completed",
  teamScore: 5,
  opponentScore: 0,
  scheduledAt: "2026-09-25T18:00:00Z",
  rosterCoverage: "full",
  rosterEntries: [
    { playerId: PLAYER_ROSSI.id, playerName: PLAYER_ROSSI.displayName, wasStarter: true },
    { playerId: PLAYER_NERI.id, playerName: PLAYER_NERI.displayName, wasStarter: true },
  ],
  events: [
    { id: "ev-11", kind: "goal", side: "team", player: PLAYER_NERI, minute: 10 },
    { id: "ev-12", kind: "goal", side: "team", player: PLAYER_NERI, minute: 25 },
  ],
};

/**
 * Fixture: Match 4 - Partita programmata / non completata (scheduled)
 * Non deve MAI entrare nelle aggregazioni statistiche.
 */
export const MATCH_4_SCHEDULED: StatMatch = {
  id: "match-04-scheduled",
  seasonId: SEASON_2026_ID,
  competitionId: COMPETITION_LEAGUE_ID,
  isOfficial: true,
  status: "scheduled",
  scheduledAt: "2026-11-20T15:00:00Z",
  rosterEntries: [],
  events: [],
};

/**
 * Fixture: Match 5 - Partita annullata (cancelled)
 * Non deve MAI entrare nelle aggregazioni statistiche.
 */
export const MATCH_5_CANCELLED: StatMatch = {
  id: "match-05-cancelled",
  seasonId: SEASON_2026_ID,
  competitionId: COMPETITION_LEAGUE_ID,
  isOfficial: true,
  status: "cancelled",
  scheduledAt: "2026-10-30T15:00:00Z",
};

/**
 * Fixture: Match 6 - Partita storica con distinta non pervenuta / copertura parziale (Persa 0-2)
 * Noto solo il risultato e cartellino, nessuna distinta giocatori.
 */
export const MATCH_6_PARTIAL_COVERAGE: StatMatch = {
  id: "match-06-partial",
  seasonId: SEASON_2026_ID,
  competitionId: COMPETITION_LEAGUE_ID,
  isOfficial: true,
  status: "completed",
  teamScore: 0,
  opponentScore: 2,
  scheduledAt: "2026-10-24T15:00:00Z",
  rosterCoverage: "result_only",
  rosterEntries: [],
  events: [
    {
      id: "ev-13",
      kind: "yellow_card",
      side: "team",
      player: PLAYER_EX,
      minute: 35,
    },
  ],
};

/**
 * Premi associati:
 * - POTM Match 1 (Ufficiale): Rossi
 * - POTM Match 2 (Ufficiale): Pari merito Rossi & Bianchi (sharedWinner = true)
 * - POTM Invalido per Amichevole Match 3 (deve essere scartato dal motore ufficiale)
 * - Player of the Month Ottobre 2026: Rossi
 * - Premio storico registrato da admin per Rossi (senza votazione)
 */
export const FIXTURE_AWARDS: StatAward[] = [
  {
    id: "award-potm-m1",
    kind: "potm",
    playerId: PLAYER_ROSSI.id,
    playerName: PLAYER_ROSSI.displayName,
    matchId: MATCH_1_OFFICIAL_WIN.id,
    seasonId: SEASON_2026_ID,
    isSharedWinner: false,
  },
  {
    id: "award-potm-m2-rossi",
    kind: "potm",
    playerId: PLAYER_ROSSI.id,
    playerName: PLAYER_ROSSI.displayName,
    matchId: MATCH_2_OFFICIAL_DRAW.id,
    seasonId: SEASON_2026_ID,
    isSharedWinner: true,
  },
  {
    id: "award-potm-m2-bianchi",
    kind: "potm",
    playerId: PLAYER_BIANCHI.id,
    playerName: PLAYER_BIANCHI.displayName,
    matchId: MATCH_2_OFFICIAL_DRAW.id,
    seasonId: SEASON_2026_ID,
    isSharedWinner: true,
  },
  {
    id: "award-potm-friendly-invalid",
    kind: "potm",
    playerId: PLAYER_NERI.id,
    playerName: PLAYER_NERI.displayName,
    matchId: MATCH_3_FRIENDLY_WIN.id, // Amichevole: non valido!
    seasonId: SEASON_2026_ID,
  },
  {
    id: "award-potm-month-october",
    kind: "player_of_the_month",
    playerId: PLAYER_ROSSI.id,
    playerName: PLAYER_ROSSI.displayName,
    seasonId: SEASON_2026_ID,
  },
  {
    id: "award-historical-rossi",
    kind: "player_of_the_month",
    playerId: PLAYER_ROSSI.id,
    playerName: PLAYER_ROSSI.displayName,
    seasonId: SEASON_2026_ID,
    isHistorical: true,
  },
];

export const FIXTURE_STANDING_RELIABLE: TeamStandingPosition = {
  position: 3,
  totalTeams: 12,
  competitionId: COMPETITION_LEAGUE_ID,
  seasonId: SEASON_2026_ID,
  isReliable: true,
};

export const FIXTURE_STANDING_UNRELIABLE: TeamStandingPosition = {
  position: 1,
  totalTeams: 12,
  competitionId: COMPETITION_LEAGUE_ID,
  seasonId: SEASON_2026_ID,
  isReliable: false,
};
