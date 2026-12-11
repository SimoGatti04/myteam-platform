import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  PublicMatchSchema,
  PublicMatchesSchema,
  PublicMatchScoreboardSchema,
  PublicRosterQuerySchema,
  PublicRosterSchema,
  PublicTeamSchema,
  type PublicRosterQuery,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminTokenVerifier } from "./auth.js";
import { PlatformService } from "./service.js";
import { errorResponses } from "./routes-shared.js";
import { registerAdminTeamRosterRoutes } from "./team-roster-routes.js";
import { registerAdminMatchesCompetitionsRoutes } from "./matches-competitions-routes.js";
import { registerAdminPollsRoutes, registerPublicPollsRoutes } from "./polls-routes.js";

export function registerPlatformRoutes(
  app: FastifyInstance,
  pool: Pool,
  verifyAdminToken?: AdminTokenVerifier,
): void {
  const service = new PlatformService(pool);
  app.decorateRequest("adminActor", null);

  app.register(
    async (admin) => {
      admin.addHook("preHandler", async (request: FastifyRequest) => {
        if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
        request.adminActor = await verifyAdminToken(request.headers.authorization);
      });

      registerAdminTeamRosterRoutes(admin, service);
      registerAdminMatchesCompetitionsRoutes(admin, service);
      registerAdminPollsRoutes(admin, service);
    },
    { prefix: "/api/v1/admin" },
  );

  app.get(
    "/api/v1/public/team",
    { schema: { response: { 200: PublicTeamSchema, ...errorResponses } } },
    async () => service.getPublicTeam(),
  );

  app.get<{ Querystring: PublicRosterQuery }>(
    "/api/v1/public/roster",
    { schema: { querystring: PublicRosterQuerySchema, response: { 200: PublicRosterSchema, ...errorResponses } } },
    async (request) => service.getPublicRoster(request.query.seasonId),
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/public/matches/:id/scoreboard",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
          additionalProperties: false,
        },
        response: { 200: PublicMatchScoreboardSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return service.getPublicMatchScoreboard(request.params.id);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/public/matches/:id",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", format: "uuid" } },
          additionalProperties: false,
        },
        response: { 200: PublicMatchSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return service.getPublicMatch(request.params.id);
    },
  );

  app.get(
    "/api/v1/public/matches",
    { schema: { response: { 200: PublicMatchesSchema, ...errorResponses } } },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return service.getPublicMatches();
    },
  );

  registerPublicPollsRoutes(app, service);
}
