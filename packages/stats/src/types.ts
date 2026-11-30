/**
 * Tipi di dominio neutri e adattivi per l'aggregazione statistica pura.
 * Non presuppongono una specifica persistenza a database né mutano i contratti condivisi.
 */

export type MatchStatus =
  | "scheduled"
  | "to_be_scheduled"
  | "postponed"
  | "cancelled"
  | "completed"
  /** Read-side technical value: the provider did not attest a status. */
  | "unknown";

export type EventKind = "goal" | "yellow_card" | "red_card";
export type TeamSide = "team" | "opponent";

export interface StatEventPerson {
  readonly id: string;
  readonly displayName?: string;
}

export interface StatMatchEvent {
  readonly id: string;
  readonly kind: EventKind;
  readonly side: TeamSide;
  /** Giocatore della nostra squadra (obbligatorio se side === 'team', facoltativo o nullo se opponent) */
  readonly player?: StatEventPerson | null;
  /** Assist dell'evento singolo: consentito nel dettaglio della gara, ma ESCLUSO da totali/classifiche pubbliche */
  readonly assist?: StatEventPerson | null;
  readonly minute?: number | null;
  readonly period?: number | null;
  /**
   * Un override D6 participation/lineup ha nascosto la presenza del soggetto:
   * l'evento resta valido (gol/cartellino) ma non prova una presenza pubblica.
   */
  readonly presenceHidden?: boolean;
}

/**
 * Partecipazione di un giocatore in distinta.
 * Regola di dominio: una presenza scatta SOLO se il giocatore è effettivamente
 * sceso in campo (titolare con minuti/presenza confermata o subentrato).
 * La sola presenza in panchina (benched_unused / wasStarter: false senza subentro) NON conta.
 */
export interface StatRosterEntry {
  readonly playerId: string;
  readonly playerName?: string;
  /**
   * Indica se il giocatore è partito titolare ed è sceso in campo all'avvio.
   * Se true, started === true implica presenza effettiva.
   */
  readonly wasStarter?: boolean;
  /**
   * Minuto di ingresso in campo se subentrato, oppure flag booleano di subentro avvenuto.
   */
  readonly substitutedInMinute?: number | null;
  /**
   * Attestazione esplicita manuale dell'admin o del referto: il giocatore ha effettivamente giocato.
   * Utile per referti storici o semplificati dove non sono tracciati i minuti.
   */
  readonly playedInMatch?: boolean;
  /**
   * Minuti effettivi ricavati dagli intervalli di partecipazione affidabili.
   * `null`/assente quando la durata non è attendibile: non viene mai convertito in 0.
   */
  readonly minutesPlayedMs?: number | null;
}

/**
 * Grado di copertura dei dati di una partita:
 * - 'full': distinta e presenze complete e attendibili.
 * - 'result_only': noto solo il risultato e marcatori/eventi, distinta presenze non disponibile.
 * - 'partial_roster': distinta o partecipazioni registrate solo per alcuni giocatori.
 */
export type MatchRosterCoverage = "full" | "result_only" | "partial_roster";

export interface StatMatch {
  readonly id: string;
  readonly seasonId: string;
  readonly competitionId?: string | null;
  /** Public display name of the opposing team, when the match has one. */
  readonly opponentName?: string | null;
  readonly isOfficial: boolean;
  readonly status: MatchStatus;
  readonly teamScore?: number | null;
  readonly opponentScore?: number | null;
  readonly scheduledAt?: string | null;
  /**
   * Eventi della partita (gol, cartellini).
   */
  readonly events?: readonly StatMatchEvent[];
  /**
   * Distinta / presenze della partita (se registrate).
   */
  readonly rosterEntries?: readonly StatRosterEntry[];
  /** Current, publicly visible lineup entries marked present; independent of D5 participation. */
  readonly listedPlayers?: readonly StatEventPerson[];
  /**
   * Copertura delle presenze per questa gara.
   * Se omesso e rosterEntries è presente con almeno un giocatore, viene considerato parziale o pieno.
   * Se rosterEntries è vuoto o omesso, la copertura è 'result_only'.
   */
  readonly rosterCoverage?: MatchRosterCoverage;
}

/**
 * Supporta sia 'player_of_month' (convenzione TypeBox Core @3be200a)
 * sia 'player_of_the_month' (estensione compatibile).
 */
export type AwardKind = "potm" | "player_of_month" | "player_of_the_month";

export interface StatAward {
  readonly id: string;
  readonly kind: AwardKind;
  readonly playerId: string;
  readonly playerName?: string;
  /**
   * Per POTM: ID della partita a cui il premio si riferisce (se applicabile).
   */
  readonly matchId?: string | null;
  /**
   * Stagione del premio.
   */
  readonly seasonId?: string | null;
  /**
   * Se true, indica un premio storico registrato direttamente dall'admin (senza votazione).
   */
  readonly isHistorical?: boolean;
  /**
   * Se true, il premio è stato condiviso con altri giocatori (pari merito).
   * Ciascun vincitore riceve +1 riconoscimento completo con flag sharedWinner.
   */
  readonly isSharedWinner?: boolean;
  /**
   * Se il premio è associato a una specifica partita, specifica se la partita è ufficiale.
   * Se matchId è fornito, il motore valida che si tratti di gara ufficiale.
   */
  readonly isOfficialMatch?: boolean;
}

export interface TeamStandingPosition {
  readonly teamId?: string;
  readonly position: number;
  readonly totalTeams?: number;
  readonly competitionId: string;
  readonly seasonId: string;
  /**
   * Indicatore di attendibilità: compare SOLO se attendibile (da provider o inserimento manuale admin).
   */
  readonly isReliable: boolean;
}

export interface StatsFilter {
  /**
   * Se true, include anche le amichevoli nelle aggregazioni.
   * Default approvato: false (solo gare ufficiali).
   */
  readonly includeFriendlies?: boolean;
  readonly seasonId?: string;
  readonly competitionId?: string;
}

export interface TeamStatsSummary {
  /** Numero di gare disputate e completate nel perimetro */
  readonly matchesPlayed: number;
  readonly wins: number;
  readonly draws: number;
  readonly losses: number;
  readonly goalsFor: number;
  readonly goalsAgainst: number;
  readonly goalDifference: number;
  /** Percentuale di vittorie su gare disputate (0..100) */
  readonly winRatePercentage: number;
  /** Serie/andamento cronologico delle gare (es. ['W', 'D', 'L', ...]) */
  readonly streak: readonly ("W" | "D" | "L")[];
  /** Ultimi cinque esiti in ordine cronologico, con nome avversario se disponibile. */
  readonly recentForm: readonly {
    readonly outcome: "W" | "D" | "L";
    readonly opponentName: string | null;
  }[];
  /** Posizione della NOSTRA squadra (se disponibile e affidabile) */
  readonly standingPosition?: number | null;
  /** Numero totale squadre nel girone/classifica (se disponibile e affidabile) */
  readonly totalTeamsInStanding?: number | null;
}

export interface PlayerStatsRecord {
  readonly playerId: string;
  readonly playerName?: string;
  /**
   * Presenze accertate (giocatore effettivamente entrato in campo).
   */
  readonly appearances: number;
  /** Public count of current lineup entries marked present; separate from D5 appearances. */
  readonly lineupAppearances: number;
  /**
   * Gol totali segnati dal giocatore nel perimetro.
   */
  readonly goals: number;
  /**
   * Cartellini gialli ricevuti.
   */
  readonly yellowCards: number;
  /**
   * Cartellini rossi ricevuti.
   */
  readonly redCards: number;
  /**
   * POTM vinti (Player of the Match, solo gare ufficiali).
   */
  readonly potmCount: number;
  /**
   * Player of the Month vinti (solo competizioni ufficiali).
   */
  readonly playerOfTheMonthCount: number;
  /**
   * Totale riconoscimenti vinti (POTM + Player of the Month).
   */
  readonly totalAwards: number;
  /**
   * Media gol per presenza accertata (null se appearances === 0).
   */
  readonly goalsPerAppearance: number | null;
  /**
   * Numero di presenze del giocatore avvenute in partite con copertura parziale della distinta.
   */
  readonly recordedAppearancesCount: number;
  /**
   * Somma dei minuti effettivi conosciuti (millisecondi) sulle presenze del perimetro.
   * `null` quando nessuna presenza ha una durata attendibile: un dato incerto non diventa 0.
   */
  readonly minutesPlayedMs: number | null;
  /**
   * True solo se ogni presenza del perimetro ha minuti attendibili.
   */
  readonly minutesAreComplete: boolean;
}

export interface CoverageReport {
  readonly totalCompletedMatches: number;
  readonly matchesWithFullRoster: number;
  readonly matchesWithPartialRoster: number;
  readonly matchesWithoutRoster: number;
  /**
   * Se true, tutte le partite completate nel perimetro hanno distinta completa.
   * Se false, le presenze dei giocatori rappresentano "Presenze registrate" e non totali definitivi.
   */
  readonly hasCompleteRosterCoverage: boolean;
}

export interface AggregatedStatsResult {
  readonly filter: StatsFilter;
  readonly team: TeamStatsSummary;
  readonly players: readonly PlayerStatsRecord[];
  readonly leaderboards: {
    readonly topScorers: readonly PlayerStatsRecord[];
    readonly topAppearances: readonly PlayerStatsRecord[];
    readonly topLineupAppearances: readonly PlayerStatsRecord[];
    readonly topAwards: readonly PlayerStatsRecord[];
  };
  readonly coverage: CoverageReport;
}
