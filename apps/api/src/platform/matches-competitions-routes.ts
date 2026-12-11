import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AdminCompetitionParticipantsSchema,
  AdminCompetitionsSchema,
  AdminMatchEventsSchema,
  AdminMatchesQuerySchema,
  AdminMatchesSchema,
  CompetitionClockSettingsSchema,
  CompetitionCreateRequestSchema,
  CompetitionSchema,
  MatchCreateRequestSchema,
  MatchDeleteResponseSchema,
  MatchEventCorrectionRequestSchema,
  MatchEventCreateRequestSchema,
  MatchEventSchema,
  MatchParticipationFactClearRequestSchema,
  MatchParticipationFactUpsertRequestSchema,
  MatchParticipationSchema,
  MatchRescheduleRequestSchema,
  MatchResultSchema,
  MatchResultUpsertRequestSchema,
  MatchSchedulePatchRequestSchema,
  MatchSchema,
  OpponentDeleteResponseSchema,
} from "@myteam/contracts";
import type {
  AdminMatchesQuery,
  CompetitionCreateRequest,
  MatchCreateRequest,
  MatchEventCorrectionRequest,
  MatchEventCreateRequest,
  MatchParticipationFactClearRequest,
  MatchParticipationFactUpsertRequest,
  MatchRescheduleRequest,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { readLiveWriteProof } from "./live-write-proof.js";
import type { PlatformService } from "./service.js";
import { errorResponses, requireActor } from "./routes-shared.js";

export function registerAdminMatchesCompetitionsRoutes(admin: FastifyInstance, service: PlatformService): void {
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
      ) => {
        const actor = requireActor(request);
        return service.correctMatchEvent(request.params.id, request.params.eventId, request.body, actor,
          readLiveWriteProof(request.headers, actor.subject, request.params.id));
      };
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
}
