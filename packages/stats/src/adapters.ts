import type {
  MatchRosterCoverage,
  StatAward,
  StatMatch,
  StatMatchEvent,
  StatRosterEntry,
} from "./types.js";

/**
 * Interfaccia adattiva per un record generico di partita o match proveniente da un DB o API.
 */
export interface GenericMatchInput {
  id: string;
  seasonId?: string;
  season_id?: string;
  competitionId?: string | null;
  competition_id?: string | null;
  isOfficial?: boolean;
  is_official?: boolean;
  status: string;
  teamScore?: number | null;
  team_score?: number | null;
  opponentScore?: number | null;
  opponent_score?: number | null;
  scheduledAt?: string | null;
  scheduled_at?: string | null;
  events?: Array<GenericEventInput>;
  rosterEntries?: Array<GenericRosterInput>;
  roster_entries?: Array<GenericRosterInput>;
  rosterCoverage?: string;
  roster_coverage?: string;
}

export interface GenericEventInput {
  id: string;
  kind: string;
  side?: string;
  teamSide?: string;
  team_side?: string;
  player?: { id: string; displayName?: string } | null;
  playerId?: string | null;
  player_id?: string | null;
  assist?: { id: string; displayName?: string } | null;
  assistPlayerId?: string | null;
  assist_player_id?: string | null;
  minute?: number | null;
  period?: number | null;
}

export interface GenericRosterInput {
  playerId?: string;
  player_id?: string;
  playerName?: string;
  player_name?: string;
  wasStarter?: boolean;
  was_starter?: boolean;
  substitutedInMinute?: number | null;
  substituted_in_minute?: number | null;
  playedInMatch?: boolean;
  played_in_match?: boolean;
}

export interface GenericAwardInput {
  id: string;
  kind: string;
  playerId?: string;
  player_id?: string;
  playerName?: string;
  player_name?: string;
  matchId?: string | null;
  match_id?: string | null;
  seasonId?: string | null;
  season_id?: string | null;
  isHistorical?: boolean;
  is_historical?: boolean;
  isSharedWinner?: boolean;
  is_shared_winner?: boolean;
  isOfficialMatch?: boolean;
  is_official_match?: boolean;
}

export function adaptMatchEvent(input: GenericEventInput): StatMatchEvent {
  const side =
    input.side === "team" || input.teamSide === "team" || input.team_side === "team"
      ? "team"
      : "opponent";

  let player: { id: string; displayName?: string } | null = null;
  if (input.player && input.player.id) {
    player = { id: input.player.id, displayName: input.player.displayName };
  } else if (input.playerId || input.player_id) {
    player = { id: (input.playerId || input.player_id)! };
  }

  let assist: { id: string; displayName?: string } | null = null;
  if (input.assist && input.assist.id) {
    assist = { id: input.assist.id, displayName: input.assist.displayName };
  } else if (input.assistPlayerId || input.assist_player_id) {
    assist = { id: (input.assistPlayerId || input.assist_player_id)! };
  }

  return {
    id: input.id,
    kind: input.kind as any,
    side,
    player,
    assist,
    minute: input.minute,
    period: input.period,
  };
}

export function adaptRosterEntry(input: GenericRosterInput): StatRosterEntry {
  return {
    playerId: (input.playerId || input.player_id)!,
    playerName: input.playerName || input.player_name,
    wasStarter: input.wasStarter ?? input.was_starter,
    substitutedInMinute: input.substitutedInMinute ?? input.substituted_in_minute,
    playedInMatch: input.playedInMatch ?? input.played_in_match,
  };
}

export function adaptMatch(input: GenericMatchInput): StatMatch {
  const seasonId = (input.seasonId || input.season_id)!;
  const competitionId = input.competitionId ?? input.competition_id ?? null;
  // Missing officiality is unknown, not official. Fail closed so a friendly
  // cannot leak into default totals when a source omits the flag.
  const isOfficial = input.isOfficial ?? input.is_official ?? false;
  const teamScore = input.teamScore ?? input.team_score ?? null;
  const opponentScore = input.opponentScore ?? input.opponent_score ?? null;
  const scheduledAt = input.scheduledAt ?? input.scheduled_at ?? null;

  const rawCoverage = input.rosterCoverage || input.roster_coverage;
  let rosterCoverage: MatchRosterCoverage | undefined;
  if (rawCoverage === "full" || rawCoverage === "result_only" || rawCoverage === "partial_roster") {
    rosterCoverage = rawCoverage;
  }

  const events = input.events ? input.events.map(adaptMatchEvent) : undefined;
  const rosterRaw = input.rosterEntries || input.roster_entries;
  const rosterEntries = rosterRaw ? rosterRaw.map(adaptRosterEntry) : undefined;

  return {
    id: input.id,
    seasonId,
    competitionId,
    isOfficial,
    status: input.status as any,
    teamScore,
    opponentScore,
    scheduledAt,
    events,
    rosterEntries,
    rosterCoverage,
  };
}

export function adaptAward(input: GenericAwardInput): StatAward {
  return {
    id: input.id,
    kind: input.kind as any,
    playerId: (input.playerId || input.player_id)!,
    playerName: input.playerName || input.player_name,
    matchId: input.matchId ?? input.match_id ?? null,
    seasonId: input.seasonId ?? input.season_id ?? null,
    isHistorical: input.isHistorical ?? input.is_historical ?? false,
    isSharedWinner: input.isSharedWinner ?? input.is_shared_winner ?? false,
    isOfficialMatch: input.isOfficialMatch ?? input.is_official_match,
  };
}

/**
 * Adapter per convertire i vincitori di un sondaggio annunciato (Core @3be200a) in StatAward.
 * In conformità a docs/VOTING-ENGINE-FOUNDATION.md:
 * - Solo sondaggi con status === 'announced'.
 * - Solo kind 'potm' e 'player_of_month' (i sondaggi generici non sono premi ufficiali).
 * - Una vittoria condivisa produce N riconoscimenti (+1 a ciascun vincitore).
 * - I sondaggi non producono presenze o minuti.
 */
export function adaptPollWinnersToAwards(poll: {
  id: string;
  kind: string;
  status: string;
  matchId?: string | null;
  seasonId?: string | null;
  isOfficialMatch?: boolean;
  winners?: Array<{ playerId: string; displayName?: string }>;
}): StatAward[] {
  if (poll.status !== "announced" || !poll.winners || poll.winners.length === 0) {
    return [];
  }
  if (poll.kind !== "potm" && poll.kind !== "player_of_month" && poll.kind !== "player_of_the_month") {
    return [];
  }

  const isSharedWinner = poll.winners.length > 1;

  return poll.winners.map((w) => ({
    id: `${poll.id}-winner-${w.playerId}`,
    kind: (poll.kind === "player_of_month" ? "player_of_the_month" : poll.kind) as any,
    playerId: w.playerId,
    playerName: w.displayName,
    matchId: poll.matchId ?? null,
    seasonId: poll.seasonId ?? null,
    isHistorical: false,
    isSharedWinner,
    isOfficialMatch: poll.isOfficialMatch ?? true,
  }));
}
