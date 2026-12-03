import type { FastifyInstance } from "fastify";
import {
  publicStatsQuerySchema,
  publicStatsResponseSchema,
  adaptPublicStats,
  type PublicStatsQuery,
} from "./stats-public-contract.js";
import {
  PublicTeamVisibilityError,
  loadPublicStats,
  type PublicStatsFilter,
  type StatsPool,
} from "./stats-read-model.js";
import { PublicPlayerStatisticsQuerySchema, PublicPlayerStatisticsResponseSchema, type PublicPlayerStatisticsQuery } from "@myteam/contracts";
import { loadPublicPlayerStatistics, PublicPlayerStatisticsNotFound } from "./public-player-statistics.js";

const publicStatsErrorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: {
    error: { type: "string" },
  },
} as const;

const publicQueryKeys = new Set(["seasonId", "competitionId", "includeFriendlies"]);

function toPublicFilter(query: PublicStatsQuery): PublicStatsFilter {
  return {
    ...(query.includeFriendlies === true ? { includeFriendlies: true } : {}),
    ...(query.seasonId === undefined ? {} : { seasonId: query.seasonId }),
    ...(query.competitionId === undefined ? {} : { competitionId: query.competitionId }),
  };
}

/**
 * Public stats route plugin. Core must call this from `createApp` after the
 * pool is available. The route has no publication flag: `loadPublicStats`
 * always enforces a published team profile and completed + published + official
 * matches (unless friendlies are explicitly requested) and never returns raw
 * events/assists/minutes.
 */
export function registerPublicStatsRoutes(
  app: FastifyInstance,
  pool: StatsPool,
): void {
  app.get<{ Querystring: PublicStatsQuery }>(
    "/api/v1/public/stats",
    {
      // Fastify's default AJV configuration strips additional query properties.
      // Reject them explicitly so a hostile `publishedOnly` cannot even be
      // mistaken for an accepted public option.
      onRequest: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const url = new URL(request.raw.url ?? "/", "http://localhost");
        if ([...url.searchParams.keys()].some((key) => !publicQueryKeys.has(key))) {
          return reply.code(400).send({ error: "request_validation_failed" });
        }
      },
      schema: {
        querystring: publicStatsQuerySchema,
        response: {
          200: publicStatsResponseSchema,
          400: publicStatsErrorSchema,
          404: publicStatsErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const filter = toPublicFilter(request.query);
      try {
        const result = await loadPublicStats(pool, filter);
        return adaptPublicStats(result, {
          includeFriendlies: filter.includeFriendlies === true,
          ...(filter.seasonId === undefined ? {} : { seasonId: filter.seasonId }),
          ...(filter.competitionId === undefined ? {} : { competitionId: filter.competitionId }),
        });
      } catch (error) {
        // Preserve the existing public surface: both a missing and an
        // unpublished team profile are indistinguishable to anonymous callers.
        if (error instanceof PublicTeamVisibilityError) {
          return reply.code(404).send({ error: "public_team_not_found" });
        }
        throw error;
      }
    },
  );

  app.get<{ Querystring: PublicPlayerStatisticsQuery }>(
    "/api/v1/public/player-statistics",
    {
      onRequest: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const params = new URL(request.raw.url ?? "/", "http://localhost").searchParams;
        const keys = [...params.keys()];
        const scopes = keys.filter((key) => key === "matchId" || key === "competitionId" || key === "seasonId");
        if (keys.some((key) => !["matchId", "competitionId", "seasonId", "includeFriendlies"].includes(key))
          || scopes.length !== 1
          || new Set(keys).size !== keys.length) {
          return reply.code(400).send({ error: "request_validation_failed" });
        }
      },
      schema: {
        querystring: PublicPlayerStatisticsQuerySchema,
        response: {
          200: PublicPlayerStatisticsResponseSchema,
          400: publicStatsErrorSchema,
          404: publicStatsErrorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        return await loadPublicPlayerStatistics(pool, request.query);
      } catch (error) {
        if (error instanceof PublicTeamVisibilityError) {
          return reply.code(404).send({ error: "public_team_not_found" });
        }
        if (error instanceof PublicPlayerStatisticsNotFound) {
          return reply.code(404).send({ error: error.kind === "match" ? "public_match_statistics_not_found" : "public_statistics_scope_not_found" });
        }
        throw error;
      }
    },
  );
}
