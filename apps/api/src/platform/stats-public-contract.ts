import type { PlayerStatsRecord } from "@myteam/stats";
import type {
  PublicStatsResult,
  StatsReadModelWarning,
} from "./stats-read-model.js";

/**
 * Local, read-only response contract for the public stats slice.
 *
 * It deliberately does not reuse or change `packages/contracts`: Core retains
 * ownership of shared contracts. This adapter names partial/event-derived data
 * explicitly and never returns raw match/event rows, assists or minutes.
 */

export interface PublicStatsQuery {
  readonly seasonId?: string;
  readonly competitionId?: string;
  readonly includeFriendlies?: boolean;
}

export const publicStatsQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    seasonId: { type: "string", format: "uuid" },
    competitionId: { type: "string", format: "uuid" },
    includeFriendlies: { type: "boolean" },
  },
} as const;

export const publicStatsResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["scope", "team", "players", "leaderboards", "coverage"],
  properties: {
    scope: {
      type: "object",
      additionalProperties: false,
      required: ["status", "officialOnly", "publishedOnly", "includeFriendlies", "seasonId", "competitionId"],
      properties: {
        status: { type: "string", enum: ["completed"] },
        officialOnly: { type: "boolean", enum: [true] },
        publishedOnly: { type: "boolean", enum: [true] },
        includeFriendlies: { type: "boolean" },
        seasonId: { type: ["string", "null"] },
        competitionId: { type: ["string", "null"] },
      },
    },
    team: {
      type: "object",
      additionalProperties: false,
      required: [
        "recordedMatches",
        "wins",
        "draws",
        "losses",
        "goalsFor",
        "goalsAgainst",
        "goalDifference",
        "winRatePercentage",
        "streak",
      ],
      properties: {
        recordedMatches: { type: "integer", minimum: 0 },
        wins: { type: "integer", minimum: 0 },
        draws: { type: "integer", minimum: 0 },
        losses: { type: "integer", minimum: 0 },
        goalsFor: { type: "integer", minimum: 0 },
        goalsAgainst: { type: "integer", minimum: 0 },
        goalDifference: { type: "integer" },
        winRatePercentage: { type: "number", minimum: 0, maximum: 100 },
        streak: { type: "array", items: { type: "string", enum: ["W", "D", "L"] } },
      },
    },
    players: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["playerId", "recordedAppearances", "goals", "yellowCards", "redCards", "awards"],
        properties: {
          playerId: { type: "string" },
          playerName: { type: "string" },
          recordedAppearances: { type: "integer", minimum: 0 },
          goals: { type: "integer", minimum: 0 },
          yellowCards: { type: "integer", minimum: 0 },
          redCards: { type: "integer", minimum: 0 },
          awards: {
            type: "object",
            additionalProperties: false,
            required: ["potm", "playerOfMonth", "total"],
            properties: {
              potm: { type: "integer", minimum: 0 },
              playerOfMonth: { type: "integer", minimum: 0 },
              total: { type: "integer", minimum: 0 },
            },
          },
        },
      },
    },
    leaderboards: {
      type: "object",
      additionalProperties: false,
      required: ["topScorers", "topRecordedAppearances", "topAwards"],
      properties: {
        topScorers: { type: "array", items: { type: "object", additionalProperties: true } },
        topRecordedAppearances: { type: "array", items: { type: "object", additionalProperties: true } },
        topAwards: { type: "array", items: { type: "object", additionalProperties: true } },
      },
    },
    coverage: {
      type: "object",
      additionalProperties: false,
      required: [
        "matchesRead",
        "matchesWithResult",
        "matchesMissingResult",
        "resultCoverage",
        "appearancesSemantics",
        "appearancesAreComplete",
        "rosterCoverage",
        "awardsSource",
        "historicalAwardsCoverage",
        "warnings",
      ],
      properties: {
        matchesRead: { type: "integer", minimum: 0 },
        matchesWithResult: { type: "integer", minimum: 0 },
        matchesMissingResult: { type: "integer", minimum: 0 },
        resultCoverage: { type: "string", enum: ["complete", "partial", "none"] },
        appearancesSemantics: { type: "string", enum: ["confirmed_entry_only"] },
        appearancesAreComplete: { type: "boolean", enum: [false] },
        rosterCoverage: { type: "string", enum: ["not_modeled"] },
        awardsSource: { type: "string", enum: ["announced_polls", "not_available"] },
        historicalAwardsCoverage: { type: "string", enum: ["not_modeled"] },
        warnings: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "lineups_not_modeled",
              "appearances_event_derived_only",
              "completed_matches_missing_result",
              "poll_awards_tables_not_available",
              "historical_awards_not_modeled",
            ],
          },
        },
      },
    },
  },
} as const;

export interface PublicPlayerStats {
  readonly playerId: string;
  readonly playerName?: string;
  readonly recordedAppearances: number;
  readonly goals: number;
  readonly yellowCards: number;
  readonly redCards: number;
  readonly awards: {
    readonly potm: number;
    readonly playerOfMonth: number;
    readonly total: number;
  };
}

export interface PublicStatsResponse {
  readonly scope: {
    readonly status: "completed";
    readonly officialOnly: true;
    readonly publishedOnly: true;
    readonly includeFriendlies: boolean;
    readonly seasonId: string | null;
    readonly competitionId: string | null;
  };
  readonly team: {
    readonly recordedMatches: number;
    readonly wins: number;
    readonly draws: number;
    readonly losses: number;
    readonly goalsFor: number;
    readonly goalsAgainst: number;
    readonly goalDifference: number;
    readonly winRatePercentage: number;
    readonly streak: readonly ("W" | "D" | "L")[];
  };
  readonly players: readonly PublicPlayerStats[];
  readonly leaderboards: {
    readonly topScorers: readonly PublicPlayerStats[];
    readonly topRecordedAppearances: readonly PublicPlayerStats[];
    readonly topAwards: readonly PublicPlayerStats[];
  };
  readonly coverage: {
    readonly matchesRead: number;
    readonly matchesWithResult: number;
    readonly matchesMissingResult: number;
    readonly resultCoverage: "complete" | "partial" | "none";
    readonly appearancesSemantics: "confirmed_entry_only";
    readonly appearancesAreComplete: false;
    readonly rosterCoverage: "not_modeled";
    readonly awardsSource: "announced_polls" | "not_available";
    readonly historicalAwardsCoverage: "not_modeled";
    readonly warnings: readonly StatsReadModelWarning[];
  };
}

export interface PublicStatsScope {
  readonly includeFriendlies: boolean;
  readonly seasonId?: string;
  readonly competitionId?: string;
}

function adaptPlayer(player: PlayerStatsRecord): PublicPlayerStats {
  return {
    playerId: player.playerId,
    ...(player.playerName === undefined ? {} : { playerName: player.playerName }),
    recordedAppearances: player.appearances,
    goals: player.goals,
    yellowCards: player.yellowCards,
    redCards: player.redCards,
    awards: {
      potm: player.potmCount,
      playerOfMonth: player.playerOfTheMonthCount,
      total: player.totalAwards,
    },
  };
}

export function adaptPublicStats(
  result: PublicStatsResult,
  scope: PublicStatsScope,
): PublicStatsResponse {
  const aggregate = result.aggregate;
  return {
    scope: {
      status: "completed",
      officialOnly: true,
      publishedOnly: true,
      includeFriendlies: scope.includeFriendlies,
      seasonId: scope.seasonId ?? null,
      competitionId: scope.competitionId ?? null,
    },
    team: {
      recordedMatches: aggregate.team.matchesPlayed,
      wins: aggregate.team.wins,
      draws: aggregate.team.draws,
      losses: aggregate.team.losses,
      goalsFor: aggregate.team.goalsFor,
      goalsAgainst: aggregate.team.goalsAgainst,
      goalDifference: aggregate.team.goalDifference,
      winRatePercentage: aggregate.team.winRatePercentage,
      streak: aggregate.team.streak,
    },
    players: aggregate.players.map(adaptPlayer),
    leaderboards: {
      topScorers: aggregate.leaderboards.topScorers.map(adaptPlayer),
      topRecordedAppearances: aggregate.leaderboards.topAppearances.map(adaptPlayer),
      topAwards: aggregate.leaderboards.topAwards.map(adaptPlayer),
    },
    coverage: {
      matchesRead: result.quality.completedMatchesRead,
      matchesWithResult: result.quality.matchesWithResult,
      matchesMissingResult: result.quality.matchesMissingResult,
      resultCoverage: result.quality.resultCoverage,
      appearancesSemantics: "confirmed_entry_only",
      appearancesAreComplete: false,
      rosterCoverage: result.quality.rosterCoverage,
      awardsSource: result.quality.awardsSource,
      historicalAwardsCoverage: result.quality.historicalAwardsCoverage,
      warnings: result.quality.warnings,
    },
  };
}
