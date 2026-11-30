import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  AdminTeamSchema,
  AdminSeasonsSchema,
  AdminPlayersSchema,
  AdminPlayerReferencesSchema,
  AdminRosterMembershipsSchema,
  AdminRosterMembershipsQuerySchema,
  AdminOpponentsSchema,
  AdminCompetitionsSchema,
  AdminMatchesSchema,
  AdminMatchesQuerySchema,
  MatchDeleteResponseSchema,
  AdminMatchEventsSchema,
  ApiErrorSchema,
  CompetitionCreateRequestSchema,
  CompetitionClockSettingsSchema,
  CompetitionSchema,
  AdminCompetitionParticipantsSchema,
  MatchCreateRequestSchema,
  MatchEventCreateRequestSchema,
  MatchEventCorrectionRequestSchema,
  MatchEventSchema,
  MatchParticipationSchema,
  MatchParticipationFactUpsertRequestSchema,
  MatchParticipationFactClearRequestSchema,
  MatchResultSchema,
  MatchResultUpsertRequestSchema,
  MatchSchedulePatchRequestSchema,
  MatchRescheduleRequestSchema,
  MatchSchema,
  OpponentCreateRequestSchema,
  OpponentCorrectionRequestSchema,
  OpponentDeleteResponseSchema,
  OpponentSchema,
  AdminPollSchema,
  AdminPollsSchema,
  PlayerCreateRequestSchema,
  PlayerCorrectionRequestSchema,
  PlayerDeleteResponseSchema,
  PlayerSchema,
  PollAnnounceRequestSchema,
  PollCancelRequestSchema,
  PollCandidatesReplaceRequestSchema,
  PollOptionCorrectionRequestSchema,
  PollCreateRequestSchema,
  PollOpenRequestSchema,
  PollScheduleRequestSchema,
  PollVoteRequestSchema,
  PollVoteResponseSchema,
  PublicPollSchema,
  PublicPollsSchema,
  PublicMatchSchema,
  PublicMatchesSchema,
  PublicMatchScoreboardSchema,
  PublicRosterSchema,
  PublicRosterQuerySchema,
  PublicTeamSchema,
  RosterMembershipCreateRequestSchema,
  RosterMembershipCorrectionRequestSchema,
  RosterMembershipEndRequestSchema,
  RosterMembershipRestoreRequestSchema,
  RosterMembershipJerseyUpdateRequestSchema,
  RosterMembershipSchema,
  SeasonRosterInitializeRequestSchema,
  SeasonRosterInitializeResultSchema,
  SeasonCreateRequestSchema,
  SeasonRenameRequestSchema,
  SeasonArchiveRequestSchema,
  SeasonReopenRequestSchema,
  SeasonSchema,
  TeamConfigurationRequestSchema,
} from "@myteam/contracts";
import type {
  AdminMatchesQuery,
  AdminRosterMembershipsQuery,
  CompetitionCreateRequest,
  MatchCreateRequest,
  MatchEventCreateRequest,
  MatchEventCorrectionRequest,
  MatchParticipationFactClearRequest,
  MatchParticipationFactUpsertRequest,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
  MatchRescheduleRequest,
  OpponentCreateRequest,
  OpponentCorrectionRequest,
  PlayerCreateRequest,
  PlayerCorrectionRequest,
  PublicRosterQuery,
  PollAnnounceRequest,
  PollCancelRequest,
  PollCandidatesReplaceRequest,
  PollOptionCorrectionRequest,
  PollCreateRequest,
  PollOpenRequest,
  PollScheduleRequest,
  PollVoteRequest,
  RosterMembershipCreateRequest,
  RosterMembershipCorrectionRequest,
  RosterMembershipEndRequest,
  RosterMembershipRestoreRequest,
  RosterMembershipJerseyUpdateRequest,
  SeasonRosterInitializeRequest,
  SeasonCreateRequest,
  SeasonRenameRequest,
  SeasonArchiveRequest,
  SeasonReopenRequest,
  TeamConfigurationRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { PlatformService } from "./service.js";
import { serializeVoterCookie } from "./voter-cookie.js";
import { readLiveWriteProof } from "./live-write-proof.js";

declare module "fastify" {
  interface FastifyRequest {
    adminActor: AdminActor | null;
  }
}

const errorResponses = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  404: ApiErrorSchema,
  409: ApiErrorSchema,
  422: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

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

      admin.get(
        "/competitions",
        { schema: { response: { 200: AdminCompetitionsSchema, ...errorResponses } } },
        async () => service.listAdminCompetitions(),
      );

      admin.put<{ Params: { id: string }; Body: import("@myteam/contracts").CompetitionClockSettings }>(
        "/competitions/:id/clock-settings",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: CompetitionClockSettingsSchema,
            response: { 200: CompetitionSchema, ...errorResponses },
          },
        },
        async (request) => service.updateCompetitionClockSettings(request.params.id, request.body, requireActor(request)),
      );

      admin.get<{ Params: { id: string } }>(
        "/competitions/:id/participants",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: AdminCompetitionParticipantsSchema, ...errorResponses },
          },
        },
        async (request) => service.listAdminCompetitionParticipants(request.params.id),
      );

      admin.post<{ Body: CompetitionCreateRequest }>(
        "/competitions",
        {
          schema: {
            body: CompetitionCreateRequestSchema,
            response: { 201: CompetitionSchema, ...errorResponses },
          },
        },
        async (request, reply) =>
          reply.code(201).send(await service.createCompetition(request.body, requireActor(request))),
      );

      admin.delete<{ Params: { id: string } }>(
        "/competitions/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            response: { 200: OpponentDeleteResponseSchema, ...errorResponses },
          },
        },
        async (request) => {
          await service.deleteCompetition(request.params.id, requireActor(request));
          return { deleted: true as const };
        },
      );

      admin.get<{ Querystring: AdminMatchesQuery }>(
        "/matches",
        {
          schema: {
            querystring: AdminMatchesQuerySchema,
            response: { 200: AdminMatchesSchema, ...errorResponses },
          },
        },
        async (request) => service.listAdminMatches(request.query),
      );

      admin.post<{ Body: MatchCreateRequest }>(
        "/matches",
        {
          schema: {
            body: MatchCreateRequestSchema,
            response: { 201: MatchSchema, ...errorResponses },
          },
        },
        async (request, reply) => reply.code(201).send(await service.createMatch(request.body, requireActor(request))),
      );

      admin.post<{ Params: { id: string }; Body: { reason: string } }>(
        "/matches/:id/archive",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: { type: "object", required: ["reason"], additionalProperties: false,
              properties: { reason: { type: "string", minLength: 1, maxLength: 500 } } },
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => service.archiveMatch(request.params.id, request.body.reason, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: { reason: string } }>(
        "/matches/:id/unarchive",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: { type: "object", required: ["reason"], additionalProperties: false,
              properties: { reason: { type: "string", minLength: 1, maxLength: 500 } } },
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => service.unarchiveMatch(request.params.id, request.body.reason, requireActor(request)),
      );

      admin.delete<{ Params: { id: string }; Body: { reason: string } }>(
        "/matches/:id",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: { type: "object", required: ["reason"], additionalProperties: false,
              properties: { reason: { type: "string", minLength: 1, maxLength: 500 } } },
            response: { 200: MatchDeleteResponseSchema, ...errorResponses },
          },
        },
        async (request) => service.deleteManualMatch(request.params.id, request.body.reason, requireActor(request)),
      );

      admin.patch<{ Params: { id: string }; Body: MatchSchedulePatchRequest }>(
        "/matches/:id/schedule",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: MatchSchedulePatchRequestSchema,
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.updateMatchSchedule(request.params.id, request.body, actor, readLiveWriteProof(request.headers, actor.subject, request.params.id));
        },
      );

      admin.post<{ Params: { id: string }; Body: MatchRescheduleRequest }>(
        "/matches/:id/reschedule",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false },
            body: MatchRescheduleRequestSchema,
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.rescheduleMatch(
            request.params.id,
            request.body,
            actor,
            readLiveWriteProof(request.headers, actor.subject, request.params.id),
          );
        },
      );

      admin.get<{ Params: { id: string } }>(
        "/matches/:id/played-date",
        { schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } } },
        async (request) => service.getMatchPlayedOn(request.params.id),
      );

      admin.put<{ Params: { id: string }; Body: { playedOn: string | null; reason: string } }>(
        "/matches/:id/played-date",
        {
          preValidation: async (request) => {
            if (!request.body || Object.keys(request.body).length !== 2 || !("playedOn" in request.body) || !("reason" in request.body)) {
              throw new DomainError(400, "match_played_date_invalid");
            }
          },
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: {
              type: "object", required: ["playedOn", "reason"], additionalProperties: false,
              properties: {
                playedOn: { anyOf: [{ type: "string", format: "date" }, { type: "null" }] },
                reason: { type: "string", minLength: 1, maxLength: 500 },
              },
            },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.updateMatchPlayedOn(request.params.id, request.body.playedOn, request.body.reason, actor,
            readLiveWriteProof(request.headers, actor.subject, request.params.id));
        },
      );

      admin.post<{ Params: { id: string } }>(
        "/matches/:id/publish",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.publishMatch(request.params.id, actor, readLiveWriteProof(request.headers, actor.subject, request.params.id));
        },
      );

      admin.put<{ Params: { id: string }; Body: MatchResultUpsertRequest }>(
        "/matches/:id/result",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: MatchResultUpsertRequestSchema,
            response: { 200: MatchResultSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.upsertMatchResult(request.params.id, request.body, actor, readLiveWriteProof(request.headers, actor.subject, request.params.id));
        },
      );

      admin.get<{ Params: { id: string } }>(
        "/matches/:id/result",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: MatchResultSchema, ...errorResponses },
          },
        },
        async (request) => service.getAdminMatchResult(request.params.id),
      );

      admin.get<{ Params: { id: string } }>(
        "/matches/:id/events",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: AdminMatchEventsSchema, ...errorResponses },
          },
        },
        async (request) => service.listAdminMatchEvents(request.params.id),
      );

      admin.post<{ Params: { id: string }; Body: MatchEventCreateRequest }>(
        "/matches/:id/events",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: MatchEventCreateRequestSchema,
            response: { 200: MatchEventSchema, 201: MatchEventSchema, ...errorResponses },
          },
        },
        async (request, reply) => {
          const actor = requireActor(request);
          const outcome = await service.createMatchEvent(
            request.params.id,
            request.body,
            actor,
            readLiveWriteProof(request.headers, actor.subject, request.params.id),
          );
          return reply.code(outcome.created ? 201 : 200).send(outcome.event);
        },
      );
      const eventCorrectionOptions = {
        schema: {
          params: {
            type: "object",
            required: ["id", "eventId"],
            properties: {
              id: { type: "string", format: "uuid" },
              eventId: { type: "string", format: "uuid" },
            },
            additionalProperties: false,
          },
          body: MatchEventCorrectionRequestSchema,
          response: { 200: MatchEventSchema, ...errorResponses },
        },
      };
      const correctMatchEvent = async (
        request: FastifyRequest<{ Params: { id: string; eventId: string }; Body: MatchEventCorrectionRequest }>,
      ) => service.correctMatchEvent(
        request.params.id,
        request.params.eventId,
        request.body,
        requireActor(request),
      );
      admin.patch<{ Params: { id: string; eventId: string }; Body: MatchEventCorrectionRequest }>(
        "/matches/:id/events/:eventId",
        eventCorrectionOptions,
        correctMatchEvent,
      );
      // Existing Web clients may still call this path; both routes share the same correction.
      admin.patch<{ Params: { id: string; eventId: string }; Body: MatchEventCorrectionRequest }>(
        "/matches/:id/events/:eventId/attribution",
        eventCorrectionOptions,
        correctMatchEvent,
      );

      admin.get<{ Params: { id: string } }>(
        "/matches/:id/participation",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: MatchParticipationSchema, ...errorResponses },
          },
        },
        async (request) => service.getAdminMatchParticipation(request.params.id),
      );

      admin.put<{ Params: { id: string; subjectId: string }; Body: MatchParticipationFactUpsertRequest }>(
        "/matches/:id/participation/:subjectId",
        {
          schema: {
            params: {
              type: "object", required: ["id", "subjectId"],
              properties: {
                id: { type: "string", format: "uuid" },
                subjectId: { type: "string", format: "uuid" },
              },
            },
            body: MatchParticipationFactUpsertRequestSchema,
            response: { 200: MatchParticipationSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.setAdminMatchParticipationFact(
            request.params.id, request.params.subjectId, request.body, actor,
          );
        },
      );

      admin.post<{ Params: { id: string; subjectId: string }; Body: MatchParticipationFactClearRequest }>(
        "/matches/:id/participation/:subjectId/revoke",
        {
          schema: {
            params: {
              type: "object", required: ["id", "subjectId"],
              properties: {
                id: { type: "string", format: "uuid" },
                subjectId: { type: "string", format: "uuid" },
              },
            },
            body: MatchParticipationFactClearRequestSchema,
            response: { 200: MatchParticipationSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return service.clearAdminMatchParticipationFact(
            request.params.id, request.params.subjectId, request.body, actor,
          );
        },
      );

      const pollIdParams = {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } },
        additionalProperties: false,
      } as const;

      admin.get(
        "/polls",
        { schema: { response: { 200: AdminPollsSchema, ...errorResponses } } },
        async () => service.listAdminPolls(),
      );

      admin.post<{ Body: PollCreateRequest }>(
        "/polls",
        {
          schema: {
            body: PollCreateRequestSchema,
            response: { 200: AdminPollSchema, 201: AdminPollSchema, ...errorResponses },
          },
        },
        async (request, reply) => {
          const poll = await service.createPoll(request.body, requireActor(request));
          return reply.code(201).send({ ...poll, candidates: [], winners: [], totalVotes: 0 });
        },
      );

      admin.get<{ Params: { id: string } }>(
        "/polls/:id",
        { schema: { params: pollIdParams, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.getAdminPoll(request.params.id),
      );

      admin.get<{ Params: { id: string } }>(
        "/polls/:id/eligible-candidates",
        {
          schema: {
            params: pollIdParams,
            response: {
              200: {
                type: "object",
                required: ["pollId", "candidates", "warning"],
                additionalProperties: false,
                properties: {
                  pollId: { type: "string", format: "uuid" },
                  warning: { anyOf: [{ type: "null" }, { const: "participation_data_incomplete" }] },
                  candidates: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["playerId", "displayName"],
                      additionalProperties: false,
                      properties: {
                        playerId: { type: "string", format: "uuid" },
                        displayName: { type: "string" },
                      },
                    },
                  },
                },
              },
              ...errorResponses,
            },
          },
        },
        async (request) => service.listEligiblePollCandidates(request.params.id),
      );

      admin.put<{ Params: { id: string }; Body: PollCandidatesReplaceRequest }>(
        "/polls/:id/candidates",
        {
          preValidation: async (request) => {
            const body = request.body;
            if (typeof body !== "object" || body === null || Object.keys(body).length !== 1) {
              throw new DomainError(400, "poll_candidates_invalid");
            }
            const valid = "options" in body
              ? Array.isArray(body.options) && body.options.every((option) =>
                  typeof option === "object" && option !== null && Object.keys(option).length === 1 &&
                  (("playerId" in option && typeof option.playerId === "string") ||
                    ("text" in option && typeof option.text === "string")))
              : Array.isArray(body.playerIds) && body.playerIds.every((id) => typeof id === "string");
            if (!valid) {
              throw new DomainError(400, "poll_candidates_invalid");
            }
          },
          schema: {
            params: pollIdParams,
            body: PollCandidatesReplaceRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.replacePollCandidates(
            request.params.id,
            "options" in request.body
              ? request.body.options
              : request.body.playerIds.map((playerId) => ({ playerId })),
            requireActor(request),
          ),
      );

      admin.patch<{ Params: { id: string; candidateId: string }; Body: PollOptionCorrectionRequest }>(
        "/polls/:id/candidates/:candidateId",
        {
          preValidation: async (request) => {
            if (!request.body || Object.keys(request.body).length !== 2 ||
                request.body.formalCorrection !== true || typeof request.body.text !== "string") {
              throw new DomainError(400, "poll_correction_invalid");
            }
          },
          schema: {
            params: {
              type: "object", required: ["id", "candidateId"],
              properties: { id: { type: "string", format: "uuid" }, candidateId: { type: "string", format: "uuid" } },
              additionalProperties: false,
            },
            body: PollOptionCorrectionRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) => service.correctPollOptionText(
          request.params.id, request.params.candidateId, request.body.text, requireActor(request),
        ),
      );

      admin.post<{ Params: { id: string }; Body: PollOpenRequest }>(
        "/polls/:id/open",
        {
          schema: {
            params: pollIdParams,
            body: PollOpenRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) => service.openPoll(request.params.id, request.body, requireActor(request)),
      );

      admin.put<{ Params: { id: string }; Body: PollScheduleRequest }>(
        "/polls/:id/schedule",
        { schema: { params: pollIdParams, body: PollScheduleRequestSchema, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.schedulePoll(request.params.id, request.body.opensAt, request.body.closesAt, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: PollOpenRequest }>(
        "/polls/:id/reopen",
        { schema: { params: pollIdParams, body: PollOpenRequestSchema, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.reopenPoll(request.params.id, request.body, requireActor(request)),
      );

      admin.put<{ Params: { id: string }; Body: PollOpenRequest }>(
        "/polls/:id/close-schedule",
        { schema: { params: pollIdParams, body: PollOpenRequestSchema, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.reschedulePollClose(request.params.id, request.body, requireActor(request)),
      );

      admin.post<{ Params: { id: string } }>(
        "/polls/:id/close",
        { schema: { params: pollIdParams, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.closePoll(request.params.id, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: PollAnnounceRequest }>(
        "/polls/:id/announce",
        {
          schema: {
            params: pollIdParams,
            body: PollAnnounceRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.announcePoll(request.params.id, request.body, requireActor(request)),
      );

      admin.put<{ Params: { id: string }; Body: { visibility: "hidden" | "full" | "winners" } }>(
        "/polls/:id/visibility",
        { schema: { params: pollIdParams, body: { type: "object", required: ["visibility"], properties: { visibility: { enum: ["hidden", "full", "winners"] } }, additionalProperties: false }, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.setPollVisibility(request.params.id, request.body.visibility, requireActor(request)),
      );
      admin.put<{ Params: { id: string }; Body: { winnerCandidateIds: string[]; reason: string } }>(
        "/polls/:id/winners",
        { schema: { params: pollIdParams, body: { type: "object", required: ["winnerCandidateIds", "reason"], properties: { winnerCandidateIds: { type: "array", minItems: 1, maxItems: 60, items: { type: "string", format: "uuid" } }, reason: { type: "string", minLength: 1, maxLength: 500 } }, additionalProperties: false }, response: { 200: AdminPollSchema, ...errorResponses } } },
        async (request) => service.correctPollWinners(request.params.id, request.body.winnerCandidateIds, request.body.reason, requireActor(request)),
      );

      admin.post<{ Params: { id: string }; Body: PollCancelRequest }>(
        "/polls/:id/cancel",
        {
          schema: {
            params: pollIdParams,
            body: PollCancelRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.cancelPoll(request.params.id, request.body, requireActor(request)),
      );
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

  const publicPollIdParams = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", format: "uuid" } },
    additionalProperties: false,
  } as const;

  app.get(
    "/api/v1/public/polls",
    { schema: { response: { 200: PublicPollsSchema, ...errorResponses } } },
    async () => service.listPublicPolls(),
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/public/polls/:id",
    { schema: { params: publicPollIdParams, response: { 200: PublicPollSchema, ...errorResponses } } },
    async (request, reply) => {
      const { detail, token, closeTime, now } =
        await service.getPublicPoll(request.params.id, request.headers.cookie);
      reply.header("cache-control", "private, no-store");
      if (token !== null) {
        reply.header("set-cookie", serializeVoterCookie(request.params.id, token, closeTime, now, request.protocol === "https"));
      }
      return detail;
    },
  );

  app.post<{ Params: { id: string }; Body: PollVoteRequest }>(
    "/api/v1/public/polls/:id/votes",
    {
      preValidation: async (request) => {
        if (typeof request.body?.candidateId !== "string" || Object.keys(request.body).length !== 1) {
          throw new DomainError(400, "poll_vote_invalid");
        }
      },
      schema: {
        params: publicPollIdParams,
        body: PollVoteRequestSchema,
        response: { 200: PollVoteResponseSchema, ...errorResponses },
      },
    },
    async (request) => {
      return service.castVote(request.params.id, request.body, request.headers.cookie, request.ip);
    },
  );
}

function requireActor(request: FastifyRequest): AdminActor {
  if (!request.adminActor) throw new DomainError(401, "authentication_required");
  return request.adminActor;
}
