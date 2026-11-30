import type {
  AggregatedStatsResult,
  AwardKind,
  CoverageReport,
  PlayerStatsRecord,
  StatAward,
  StatMatch,
  StatsFilter,
  TeamStandingPosition,
  TeamStatsSummary,
} from "./types.js";

/**
 * Verifica se una gara rientra nel perimetro del filtro specificato.
 * Regole approvate:
 * - Solo gare con status === 'completed'.
 * - Per default, solo gare ufficiali (isOfficial === true). Le amichevoli sono incluse solo se includeFriendlies === true.
 * - Filtro opzionale per seasonId.
 * - Filtro opzionale per competitionId.
 */
export function isMatchInFilter(match: StatMatch, filter: StatsFilter = {}): boolean {
  if (match.status !== "completed") {
    return false;
  }

  // Official per default; amichevoli solo con flag esplicito
  if (!filter.includeFriendlies && !match.isOfficial) {
    return false;
  }

  if (filter.seasonId && match.seasonId !== filter.seasonId) {
    return false;
  }

  if (filter.competitionId && match.competitionId !== filter.competitionId) {
    return false;
  }

  return true;
}

/**
 * Calcola l'andamento W/D/L per una singola gara completata.
 */
export function getMatchOutcome(
  teamScore: number | null | undefined,
  opponentScore: number | null | undefined,
): "W" | "D" | "L" | null {
  if (teamScore == null || opponentScore == null) {
    return null;
  }
  if (teamScore > opponentScore) return "W";
  if (teamScore === opponentScore) return "D";
  return "L";
}

/**
 * Calcola le statistiche di squadra (W/D/L, GF/GS, Win Rate, Serie cronologica, Posizione).
 */
export function aggregateTeamStats(
  matches: readonly StatMatch[],
  filter: StatsFilter = {},
  standing?: TeamStandingPosition | null,
): TeamStatsSummary {
  const eligibleMatches = matches
    .filter((m) => isMatchInFilter(m, filter))
    .slice()
    .sort((a, b) => {
      const dateA = a.scheduledAt ? new Date(a.scheduledAt).getTime() : 0;
      const dateB = b.scheduledAt ? new Date(b.scheduledAt).getTime() : 0;
      return dateA - dateB;
    });

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let goalsFor = 0;
  let goalsAgainst = 0;
  const streak: ("W" | "D" | "L")[] = [];
  const recentForm: Array<{ outcome: "W" | "D" | "L"; opponentName: string | null }> = [];

  for (const match of eligibleMatches) {
    const outcome = getMatchOutcome(match.teamScore, match.opponentScore);
    if (outcome === null) {
      continue;
    }

    if (outcome === "W") wins++;
    else if (outcome === "D") draws++;
    else if (outcome === "L") losses++;

    streak.push(outcome);
    recentForm.push({ outcome, opponentName: match.opponentName ?? null });

    goalsFor += Math.max(0, match.teamScore ?? 0);
    goalsAgainst += Math.max(0, match.opponentScore ?? 0);
  }

  const matchesPlayed = wins + draws + losses;
  const goalDifference = goalsFor - goalsAgainst;
  const winRatePercentage =
    matchesPlayed > 0 ? Math.round((wins / matchesPlayed) * 10000) / 100 : 0;

  // Posizione in classifica: solo se attendibile
  const standingPosition =
    standing && standing.isReliable ? standing.position : null;
  const totalTeamsInStanding =
    standing && standing.isReliable ? standing.totalTeams ?? null : null;

  return {
    matchesPlayed,
    wins,
    draws,
    losses,
    goalsFor,
    goalsAgainst,
    goalDifference,
    winRatePercentage,
    streak,
    recentForm: recentForm.slice(-5),
    standingPosition,
    totalTeamsInStanding,
  };
}

/**
 * Determina se un giocatore in distinta è effettivamente sceso in campo nella gara.
 * Regola di dominio approvata:
 * - Titolare (wasStarter === true)
 * - Subentrato (substitutedInMinute !== null && substitutedInMinute !== undefined)
 * - Attestazione manuale esplicita dell'admin (playedInMatch === true)
 * La sola presenza in panchina (wasStarter === false senza subentro o playedInMatch) NON conta come presenza.
 */
export function didPlayerEnterPitch(entry: {
  wasStarter?: boolean;
  substitutedInMinute?: number | null;
  playedInMatch?: boolean;
}): boolean {
  if (entry.playedInMatch === true) return true;
  if (entry.wasStarter === true) return true;
  if (entry.substitutedInMinute != null) return true;
  return false;
}

/**
 * Calcola il report di copertura per le distinte delle partite nel perimetro.
 */
export function computeCoverageReport(
  matches: readonly StatMatch[],
  filter: StatsFilter = {},
): CoverageReport {
  const eligibleMatches = matches.filter((m) => isMatchInFilter(m, filter));

  let matchesWithFullRoster = 0;
  let matchesWithPartialRoster = 0;
  let matchesWithoutRoster = 0;

  for (const m of eligibleMatches) {
    const coverage = m.rosterCoverage;
    if (coverage === "full") {
      matchesWithFullRoster++;
    } else if (coverage === "partial_roster") {
      matchesWithPartialRoster++;
    } else if (coverage === "result_only") {
      matchesWithoutRoster++;
    } else {
      // Una distinta presente non prova che la copertura sia completa:
      // senza dichiarazione esplicita la trattiamo come parziale, mai come totale.
      if (m.rosterEntries && m.rosterEntries.length > 0) {
        matchesWithPartialRoster++;
      } else {
        matchesWithoutRoster++;
      }
    }
  }

  const totalCompletedMatches = eligibleMatches.length;
  const hasCompleteRosterCoverage =
    totalCompletedMatches > 0 &&
    matchesWithFullRoster === totalCompletedMatches;

  return {
    totalCompletedMatches,
    matchesWithFullRoster,
    matchesWithPartialRoster,
    matchesWithoutRoster,
    hasCompleteRosterCoverage,
  };
}

/**
 * Valuta l'ammissibilità di un premio ufficiale secondo le regole di dominio approvate:
 * - POTM e Player of the Month riguardano ESCLUSIVAMENTE gare/competizioni ufficiali.
 * - Le amichevoli non generano mai POTM né contribuiscono a Player of the Month,
 *   anche quando le statistiche generali includono le amichevoli.
 */
export function isAwardEligible(
  award: StatAward,
  matchesById: ReadonlyMap<string, StatMatch>,
): boolean {
  if (award.matchId) {
    const match = matchesById.get(award.matchId);
    if (match) {
      if (!match.isOfficial) return false;
      if (match.status !== "completed") return false;
      return true;
    }
    // If the linked match is not in the loaded perimeter, require an explicit
    // official attestation. Missing context must not silently become official.
    return award.isOfficialMatch === true;
  }

  if (award.isOfficialMatch === false) return false;
  // POTM is tied to a specific official match, so an unlinked POTM without an
  // explicit official attestation is not reliable. Player of the Month is an
  // official award by kind (including admin-recorded historical awards).
  return award.kind === "potm" ? award.isOfficialMatch === true : true;
}

/**
 * Aggrega le statistiche per ogni giocatore (presenze, gol, cartellini, premi).
 */
export function aggregatePlayerStats(
  matches: readonly StatMatch[],
  awards: readonly StatAward[] = [],
  filter: StatsFilter = {},
  coverageReport?: CoverageReport,
): PlayerStatsRecord[] {
  const eligibleMatches = matches.filter((m) => isMatchInFilter(m, filter));
  const matchesById = new Map<string, StatMatch>(
    matches.map((m) => [m.id, m]),
  );

  const coverage = coverageReport ?? computeCoverageReport(matches, filter);

  interface MutablePlayerStat {
    playerId: string;
    playerName?: string;
    matchIdsAppeared: Set<string>;
    matchIdsListedInLineup: Set<string>;
    recordedAppearancesCount: number;
    minutesPlayedMs: number;
    minutesUnknown: boolean;
    goals: number;
    yellowCards: number;
    redCards: number;
    potmCount: number;
    playerOfTheMonthCount: number;
    awardedIds: Set<string>;
  }

  const playerMap = new Map<string, MutablePlayerStat>();

  function getOrCreate(id: string, name?: string): MutablePlayerStat {
    let stat = playerMap.get(id);
    if (!stat) {
      stat = {
        playerId: id,
        playerName: name,
        matchIdsAppeared: new Set(),
        matchIdsListedInLineup: new Set(),
        recordedAppearancesCount: 0,
        minutesPlayedMs: 0,
        minutesUnknown: false,
        goals: 0,
        yellowCards: 0,
        redCards: 0,
        potmCount: 0,
        playerOfTheMonthCount: 0,
        awardedIds: new Set(),
      };
      playerMap.set(id, stat);
    } else if (name && !stat.playerName) {
      stat.playerName = name;
    }
    return stat;
  }

  // 1. Processa le presenze da distinta
  for (const match of eligibleMatches) {
    const isPartial = match.rosterCoverage === "partial_roster";
    if (match.rosterEntries) {
      for (const entry of match.rosterEntries) {
        if (didPlayerEnterPitch(entry)) {
          const stat = getOrCreate(entry.playerId, entry.playerName);
          if (!stat.matchIdsAppeared.has(match.id)) {
            stat.matchIdsAppeared.add(match.id);
            if (isPartial) {
              stat.recordedAppearancesCount++;
            }
            if (entry.minutesPlayedMs === null || entry.minutesPlayedMs === undefined) {
              stat.minutesUnknown = true;
            } else {
              stat.minutesPlayedMs += entry.minutesPlayedMs;
            }
          }
        }
      }
    }

    for (const listedPlayer of match.listedPlayers ?? []) {
      getOrCreate(listedPlayer.id, listedPlayer.displayName).matchIdsListedInLineup.add(match.id);
    }

    // 2. Processa gli eventi della gara (gol e cartellini della NOSTRA squadra)
    if (match.events) {
      for (const event of match.events) {
        // Consideriamo solo eventi del nostro team con giocatore identificato
        if (event.side === "team" && event.player && event.player.id) {
          const stat = getOrCreate(event.player.id, event.player.displayName);

          if (event.kind === "goal") {
            stat.goals++;
          } else if (event.kind === "yellow_card") {
            stat.yellowCards++;
          } else if (event.kind === "red_card") {
            stat.redCards++;
          }

          // Se un giocatore segna o prende un cartellino, è certamente sceso in campo.
          // Se la distinta era assente o incompleta (result_only o partial_roster),
          // registriamo la presenza accertata per quella gara senza duplicarla.
          if (!stat.matchIdsAppeared.has(match.id) && event.presenceHidden !== true) {
            stat.matchIdsAppeared.add(match.id);
            if (match.rosterCoverage !== "full") {
              stat.recordedAppearancesCount++;
            }
            // An event proves the appearance but not the time played.
            stat.minutesUnknown = true;
          }
        }
      }
    }
  }

  // 3. Processa i premi (POTM, Player of the Month)
  for (const award of awards) {
    // Regola: solo premi ammissibili (gare/competizioni ufficiali)
    if (!isAwardEligible(award, matchesById)) {
      continue;
    }

    // Applica lo stesso perimetro delle statistiche. Un premio legato a una
    // gara deve ricadere nel filtro stagione/competizione; un Player of the
    // Month non è attribuibile a una singola competizione, quindi non entra
    // nei totali filtrati per competizione.
    const linkedMatch = award.matchId ? matchesById.get(award.matchId) : undefined;
    if (filter.seasonId) {
      const awardSeasonId = linkedMatch?.seasonId ?? award.seasonId;
      if (awardSeasonId !== filter.seasonId) continue;
    }
    if (filter.competitionId) {
      if (!linkedMatch || linkedMatch.competitionId !== filter.competitionId) continue;
    }

    const stat = getOrCreate(award.playerId, award.playerName);

    // Evita moltiplicazione del premio per lo stesso giocatore nello stesso riconoscimento
    if (!stat.awardedIds.has(award.id)) {
      stat.awardedIds.add(award.id);
      if (award.kind === "potm") {
        stat.potmCount++;
      } else if (award.kind === "player_of_the_month" || award.kind === "player_of_month") {
        stat.playerOfTheMonthCount++;
      }
    }
  }

  // 4. Trasforma in record immutabili
  const result: PlayerStatsRecord[] = [];
  for (const stat of playerMap.values()) {
    const appearances = stat.matchIdsAppeared.size;
    const totalAwards = stat.potmCount + stat.playerOfTheMonthCount;

    // Media gol per presenza: calcolata solo se presenze > 0.
    // In caso di copertura incompleta della stagione, se le presenze sono 0 ma ci sono gol,
    // o se la copertura è solo parziale, evitiamo medie fuorvianti:
    let goalsPerAppearance: number | null = null;
    if (appearances > 0) {
      goalsPerAppearance = Math.round((stat.goals / appearances) * 100) / 100;
    }

    const minutesPlayedMs = appearances === 0
      ? null
      : stat.minutesPlayedMs === 0 && stat.minutesUnknown ? null : stat.minutesPlayedMs;

    result.push({
      playerId: stat.playerId,
      playerName: stat.playerName,
      appearances,
      goals: stat.goals,
      yellowCards: stat.yellowCards,
      redCards: stat.redCards,
      potmCount: stat.potmCount,
      playerOfTheMonthCount: stat.playerOfTheMonthCount,
      totalAwards,
      goalsPerAppearance,
      recordedAppearancesCount: stat.recordedAppearancesCount,
      lineupAppearances: stat.matchIdsListedInLineup.size,
      minutesPlayedMs,
      minutesAreComplete: appearances > 0 && !stat.minutesUnknown,
    });
  }

  // Ordina di default per gol decrescenti, poi presenze decrescenti, poi nome
  result.sort((a, b) => {
    if (b.goals !== a.goals) return b.goals - a.goals;
    if (b.appearances !== a.appearances) return b.appearances - a.appearances;
    return (a.playerName || "").localeCompare(b.playerName || "");
  });

  return result;
}

/**
 * Genera le classifiche interne (marcatori, presenze, premi).
 * In caso di parità, i giocatori condividono la stessa posizione.
 */
export function computeLeaderboards(players: readonly PlayerStatsRecord[]) {
  // Top scorers (almeno 1 gol)
  const topScorers = players
    .filter((p) => p.goals > 0)
    .slice()
    .sort((a, b) => {
      if (b.goals !== a.goals) return b.goals - a.goals;
      if (b.appearances !== a.appearances) return a.appearances - b.appearances; // meno presenze per segnare = miglior media
      return (a.playerName || "").localeCompare(b.playerName || "");
    });

  // Top appearances (almeno 1 presenza)
  const topAppearances = players
    .filter((p) => p.appearances > 0)
    .slice()
    .sort((a, b) => {
      if (b.appearances !== a.appearances) return b.appearances - a.appearances;
      return (a.playerName || "").localeCompare(b.playerName || "");
    });

  // This public display metric is distinct from D5 participation in the pitch.
  const topLineupAppearances = players
    .filter((p) => p.lineupAppearances > 0)
    .slice()
    .sort((a, b) => {
      const difference = b.lineupAppearances - a.lineupAppearances;
      if (difference !== 0) return difference;
      return (a.playerName || "").localeCompare(b.playerName || "");
    });

  // Top awards (almeno 1 premio vinto)
  const topAwards = players
    .filter((p) => p.totalAwards > 0)
    .slice()
    .sort((a, b) => {
      if (b.totalAwards !== a.totalAwards) return b.totalAwards - a.totalAwards;
      if (b.potmCount !== a.potmCount) return b.potmCount - a.potmCount;
      if (b.playerOfTheMonthCount !== a.playerOfTheMonthCount) {
        return b.playerOfTheMonthCount - a.playerOfTheMonthCount;
      }
      return (a.playerName || "").localeCompare(b.playerName || "");
    });

  return {
    topScorers,
    topAppearances,
    topLineupAppearances,
    topAwards,
  };
}

/**
 * Funzione principale pura: aggrega statistiche complete di squadra e giocatori
 * dato un set di partite, premi opzionali, posizione classifica e filtri.
 */
export function aggregateAllStats(
  matches: readonly StatMatch[],
  awards: readonly StatAward[] = [],
  options: {
    filter?: StatsFilter;
    standing?: TeamStandingPosition | null;
  } = {},
): AggregatedStatsResult {
  const filter = options.filter ?? {};
  const coverage = computeCoverageReport(matches, filter);
  const team = aggregateTeamStats(matches, filter, options.standing);
  const players = aggregatePlayerStats(matches, awards, filter, coverage);
  const leaderboards = computeLeaderboards(players);

  return {
    filter,
    team,
    players,
    leaderboards,
    coverage,
  };
}
