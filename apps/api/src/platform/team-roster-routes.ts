import type { FastifyInstance } from "fastify";
import {
  AdminOpponentsSchema,
  AdminPlayerReferencesSchema,
  AdminPlayersSchema,
  AdminRosterMembershipsQuerySchema,
  AdminRosterMembershipsSchema,
  AdminSeasonsSchema,
  AdminTeamSchema,
  OpponentCorrectionRequestSchema,
  OpponentCreateRequestSchema,
  OpponentDeleteResponseSchema,
  OpponentSchema,
  PlayerCorrectionRequestSchema,
  PlayerCreateRequestSchema,
  PlayerDeleteResponseSchema,
  PlayerSchema,
  RosterMembershipCorrectionRequestSchema,
  RosterMembershipCreateRequestSchema,
  RosterMembershipEndRequestSchema,
  RosterMembershipJerseyUpdateRequestSchema,
  RosterMembershipRestoreRequestSchema,
  RosterMembershipSchema,
  SeasonArchiveRequestSchema,
  SeasonCreateRequestSchema,
  SeasonRenameRequestSchema,
  SeasonReopenRequestSchema,
  SeasonRosterInitializeRequestSchema,
  SeasonRosterInitializeResultSchema,
  SeasonSchema,
  TeamConfigurationRequestSchema,
} from "@myteam/contracts";
import type {
  AdminRosterMembershipsQuery,
  OpponentCorrectionRequest,
  OpponentCreateRequest,
  PlayerCorrectionRequest,
  PlayerCreateRequest,
  RosterMembershipCorrectionRequest,
  RosterMembershipCreateRequest,
  RosterMembershipEndRequest,
  RosterMembershipJerseyUpdateRequest,
  RosterMembershipRestoreRequest,
  SeasonArchiveRequest,
  SeasonCreateRequest,
  SeasonRenameRequest,
  SeasonReopenRequest,
  SeasonRosterInitializeRequest,
  TeamConfigurationRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { PlatformService } from "./service.js";
import { errorResponses, requireActor } from "./routes-shared.js";

export function registerAdminTeamRosterRoutes(admin: FastifyInstance, service: PlatformService): void {
      admin.get(
        "/team",
        {
          schema: {
            response: {
              200: { anyOf: [AdminTeamSchema, { type: "null" }] },
              ...errorResponses,
            },
          },
        },
        async () => service.getAdminTeam(),
      );

      admin.put<{ Body: TeamConfigurationRequest }>(
        "/team",
        {
          preValidation: async (request) => {
            const body = request.body;
            if (
              typeof body === "object" &&
              body !== null &&
              ("primaryColor" in body || "secondaryColor" in body)
            ) {
              throw new DomainError(400, "request_validation_failed");
            }
          },
          schema: {
            body: TeamConfigurationRequestSchema,
            response: { 200: AdminTeamSchema, ...errorResponses },
          },
        },
        async (request) => service.configureTeam(request.body, requireActor(request)),
      );

      admin.post(
        "/team/publish",
        { schema: { response: { 200: AdminTeamSchema, ...errorResponses } } },
        async (request) => service.publishTeam(requireActor(request)),
      );

      admin.get(
        "/seasons",
        { schema: { response: { 200: AdminSeasonsSchema, ...errorResponses } } },
        async () => service.listAdminSeasons(),
      );

      admin.post<{ Body: SeasonCreateRequest }>(
        "/seasons",
        {
          schema: {
            body: SeasonCreateRequestSchema,
            response: { 201: SeasonSchema, ...errorResponses },
          },
        },
        async (request, reply) => reply.code(201).send(await service.createSeason(request.body, requireActor(request))),
      );

      admin.patch<{ Params: { seasonId: string }; Body: SeasonRenameRequest }>(
        "/seasons/:seasonId",
        {
          schema: {
            params: { type: "object", required: ["seasonId"], properties: { seasonId: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: SeasonRenameRequestSchema,
            response: { 200: SeasonSchema, ...errorResponses },
          },
        },
        async (request) => service.renameSeason(request.params.seasonId, request.body, requireActor(request)),
      );

      for (const [action, schema] of [
        ["archive", SeasonArchiveRequestSchema],
        ["reopen", SeasonReopenRequestSchema],
      ] as const) {
        admin.post<{ Params: { seasonId: string }; Body: SeasonArchiveRequest | SeasonReopenRequest }>(
          `/seasons/:seasonId/${action}`,
          {
            schema: {
              params: { type: "object", required: ["seasonId"], properties: { seasonId: { type: "string", format: "uuid" } }, additionalProperties: false },
              body: schema,
              response: { 200: SeasonSchema, ...errorResponses },
            },
          },
          async (request) => {
            const actor = requireActor(request);
            return action === "archive"
              ? service.archiveSeason(request.params.seasonId, request.body as SeasonArchiveRequest, actor)
              : service.reopenSeason(request.params.seasonId, request.body as SeasonReopenRequest, actor);
          },
        );
      }

      admin.post<{ Params: { seasonId: string }; Body: SeasonRosterInitializeRequest }>(
        "/seasons/:seasonId/roster/initialize",
        {
          schema: {
            params: { type: "object", required: ["seasonId"], properties: { seasonId: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: SeasonRosterInitializeRequestSchema,
            response: { 200: SeasonRosterInitializeResultSchema, ...errorResponses },
          },
          preValidation: async (request) => {
            const body = request.body;
            if (typeof body !== "object" || body === null || Array.isArray(body)) {
              throw new DomainError(400, "request_validation_failed");
            }
            const allowed = (body as { mode?: unknown }).mode === "empty"
              ? ["mode"]
              : ["mode", "sourceSeasonId", "playerIds"];
            if (Object.keys(body).some((key) => !allowed.includes(key))) {
              throw new DomainError(400, "request_validation_failed");
            }
          },
        },
        async (request) => service.initializeSeasonRoster(request.params.seasonId, request.body, requireActor(request)),
      );

      admin.get(
        "/players",
        { schema: { response: { 200: AdminPlayersSchema, ...errorResponses } } },
        async () => service.listAdminPlayers(),
      );

      admin.post<{ Body: PlayerCreateRequest }>(
        "/players",
        {
          schema: {
            body: PlayerCreateRequestSchema,
            response: { 201: PlayerSchema, ...errorResponses },
          },
        },
        async (request, reply) => reply.code(201).send(await service.createPlayer(request.body, requireActor(request))),
      );

      admin.get<{ Params: { id: string } }>(
        "/players/:id/references",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            response: { 200: AdminPlayerReferencesSchema, ...errorResponses },
          },
        },
        async (request) => service.getPlayerReferences(request.params.id),
      );

      admin.patch<{ Params: { id: string }; Body: PlayerCorrectionRequest }>(
        "/players/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: PlayerCorrectionRequestSchema,
            response: { 200: PlayerSchema, ...errorResponses },
          },
        },
        async (request) => service.correctPlayer(request.params.id, request.body, requireActor(request)),
      );

      admin.delete<{ Params: { id: string } }>(
        "/players/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            response: { 200: PlayerDeleteResponseSchema, ...errorResponses },
          },
        },
        async (request) => {
          await service.deletePlayer(request.params.id, requireActor(request));
          return { deleted: true as const };
        },
      );

      admin.get<{ Querystring: AdminRosterMembershipsQuery }>(
        "/roster-memberships",
        {
          schema: {
            querystring: AdminRosterMembershipsQuerySchema,
            response: { 200: AdminRosterMembershipsSchema, ...errorResponses },
          },
        },
        async (request) => service.listAdminRosterMemberships(request.query),
      );

      admin.post<{ Body: RosterMembershipCreateRequest }>(
        "/roster-memberships",
        {
          schema: {
            body: RosterMembershipCreateRequestSchema,
            response: { 201: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request, reply) =>
          reply.code(201).send(await service.createRosterMembership(request.body, requireActor(request))),
      );

      admin.delete<{ Params: { id: string }; Body: RosterMembershipCorrectionRequest }>(
        "/roster-memberships/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: RosterMembershipCorrectionRequestSchema,
            response: { 200: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request) => service.correctRosterMembership(request.params.id, request.body, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: RosterMembershipEndRequest }>(
        "/roster-memberships/:id/end",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: RosterMembershipEndRequestSchema,
            response: { 200: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.archiveRosterMembership(request.params.id, request.body, requireActor(request)),
      );

      admin.patch<{ Params: { id: string }; Body: RosterMembershipJerseyUpdateRequest }>(
        "/roster-memberships/:id/jersey",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: RosterMembershipJerseyUpdateRequestSchema,
            response: { 200: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.updateRosterMembershipJersey(request.params.id, request.body, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: RosterMembershipRestoreRequest }>(
        "/roster-memberships/:id/restore",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: RosterMembershipRestoreRequestSchema,
            response: { 200: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.restoreRosterMembership(request.params.id, request.body, requireActor(request)),
      );

      admin.get(
        "/opponents",
        { schema: { response: { 200: AdminOpponentsSchema, ...errorResponses } } },
        async () => service.listAdminOpponents(),
      );

      admin.post<{ Body: OpponentCreateRequest }>(
        "/opponents",
        {
          schema: {
            body: OpponentCreateRequestSchema,
            response: { 201: OpponentSchema, ...errorResponses },
          },
        },
        async (request, reply) => reply.code(201).send(await service.createOpponent(request.body, requireActor(request))),
      );

      admin.patch<{ Params: { id: string }; Body: OpponentCorrectionRequest }>(
        "/opponents/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: OpponentCorrectionRequestSchema,
            response: { 200: OpponentSchema, ...errorResponses },
          },
        },
        async (request) => service.correctOpponent(request.params.id, request.body, requireActor(request)),
      );

      admin.delete<{ Params: { id: string } }>(
        "/opponents/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            response: { 200: OpponentDeleteResponseSchema, ...errorResponses },
          },
        },
        async (request) => {
          await service.deleteOpponent(request.params.id, requireActor(request));
          return { deleted: true as const };
        },
      );
}
