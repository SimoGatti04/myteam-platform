import type { FastifyInstance } from "fastify";
import {
  AdminPollSchema,
  AdminPollsSchema,
  PollAnnounceRequestSchema,
  PollCancelRequestSchema,
  PollCandidatesReplaceRequestSchema,
  PollCreateRequestSchema,
  PollOpenRequestSchema,
  PollOptionCorrectionRequestSchema,
  PollScheduleRequestSchema,
  PollVoteRequestSchema,
  PollVoteResponseSchema,
  PublicPollSchema,
  PublicPollsSchema,
} from "@myteam/contracts";
import type {
  PollAnnounceRequest,
  PollCancelRequest,
  PollCandidatesReplaceRequest,
  PollCreateRequest,
  PollOpenRequest,
  PollOptionCorrectionRequest,
  PollScheduleRequest,
  PollVoteRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { serializeVoterCookie } from "./voter-cookie.js";
import type { PlatformService } from "./service.js";
import { errorResponses, requireActor } from "./routes-shared.js";

export function registerAdminPollsRoutes(admin: FastifyInstance, service: PlatformService): void {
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
                required: ["pollId", "candidates"],
                additionalProperties: false,
                properties: {
                  pollId: { type: "string", format: "uuid" },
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
}

export function registerPublicPollsRoutes(app: FastifyInstance, service: PlatformService): void {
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
