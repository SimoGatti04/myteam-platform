import type { PlayerStatsRecord } from "@myteam/stats";
import type { PublicStatsResult } from "./stats-read-model.js";

/**
 * Local, read-only response contract for the public stats slice.
 *
 * It deliberately does not reuse or change `packages/contracts`: Core retains
 * ownership of shared contracts. It returns only approved aggregate UX fields;
 * backend coverage diagnostics remain internal to the read model and are never
 * part of the public DTO. Raw match/event rows, assists and minutes are excluded.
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

const publicPlayerStatsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["playerId", "recordedAppearances", "lineupAppearances", "goals", "yellowCards", "redCards", "awards"],
  properties: {
    playerId: { type: "string" },
    playerName: { type: "string" },
    recordedAppearances: { type: "integer", minimum: 0 },
    lineupAppearances: { type: "integer", minimum: 0 },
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
} as const;

export const publicStatsResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["incompleteCategories", "scope", "team", "players", "leaderboards"],
  properties: {
    incompleteCategories: { type: "array", uniqueItems: true, items: { type: "string", enum: ["result", "goals", "cards", "lineup", "participation", "recognitions"] } },
    scope: {
      type: "object",
      additionalProperties: false,
      required: ["status", "officialOnly", "publishedOnly", "includeFriendlies", "seasonId", "competitionId"],
      properties: {
        status: { type: "string", enum: ["completed"] },
        officialOnly: { type: "boolean" },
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
        "recentForm",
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
        recentForm: {
          type: "array",
          maxItems: 5,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["outcome", "opponentName"],
            properties: {
              outcome: { type: "string", enum: ["W", "D", "L"] },
              opponentName: { type: ["string", "null"] },
            },
          },
        },
      },
    },
    players: {
      type: "array",
      items: publicPlayerStatsSchema,
    },
    leaderboards: {
      type: "object",
      additionalProperties: false,
      required: ["topScorers", "topRecordedAppearances", "topLineupAppearances", "topAwards"],
      properties: {
        topScorers: { type: "array", items: publicPlayerStatsSchema },
        topRecordedAppearances: { type: "array", items: publicPlayerStatsSchema },
        topLineupAppearances: { type: "array", items: publicPlayerStatsSchema },
        topAwards: { type: "array", items: publicPlayerStatsSchema },
      },
    },
  },
} as const;

export interface PublicPlayerStats {
  readonly playerId: string;
  readonly playerName?: string;
  readonly recordedAppearances: number;
  readonly lineupAppearances: number;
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
  readonly incompleteCategories: readonly ("result" | "goals" | "cards" | "lineup" | "participation" | "recognitions")[];
  readonly scope: {
    readonly status: "completed";
    readonly officialOnly: boolean;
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
    readonly recentForm: readonly {
      readonly outcome: "W" | "D" | "L";
      readonly opponentName: string | null;
    }[];
  };
  readonly players: readonly PublicPlayerStats[];
  readonly leaderboards: {
    readonly topScorers: readonly PublicPlayerStats[];
    readonly topRecordedAppearances: readonly PublicPlayerStats[];
    readonly topLineupAppearances: readonly PublicPlayerStats[];
    readonly topAwards: readonly PublicPlayerStats[];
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
    lineupAppearances: player.lineupAppearances ?? 0,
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
    incompleteCategories: result.incompleteCategories,
    scope: {
      status: "completed",
      officialOnly: !scope.includeFriendlies,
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
      recentForm: aggregate.team.recentForm,
    },
    players: aggregate.players.map(adaptPlayer),
    leaderboards: {
      topScorers: aggregate.leaderboards.topScorers.map(adaptPlayer),
      topRecordedAppearances: aggregate.leaderboards.topAppearances.map(adaptPlayer),
      topLineupAppearances: (aggregate.leaderboards.topLineupAppearances ?? []).map(adaptPlayer),
      topAwards: aggregate.leaderboards.topAwards.map(adaptPlayer),
    },
  };
}
