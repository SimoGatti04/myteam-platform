import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  AdminTeamSchema,
  AdminSeasonsSchema,
  AdminPlayersSchema,
  AdminRosterMembershipsSchema,
  AdminRosterMembershipsQuerySchema,
  AdminOpponentsSchema,
  AdminCompetitionsSchema,
  AdminMatchesSchema,
  AdminMatchesQuerySchema,
  AdminMatchEventsSchema,
  ApiErrorSchema,
  CompetitionCreateRequestSchema,
  CompetitionSchema,
  MatchCreateRequestSchema,
  MatchEventCreateRequestSchema,
  MatchEventSchema,
  MatchResultSchema,
  MatchResultUpsertRequestSchema,
  MatchSchedulePatchRequestSchema,
  MatchSchema,
  OpponentCreateRequestSchema,
  OpponentSchema,
  AdminPollSchema,
  AdminPollsSchema,
  AdminPollVotesSchema,
  PlayerCreateRequestSchema,
  PlayerSchema,
  PollAnnounceRequestSchema,
  PollCancelRequestSchema,
  PollCandidatesReplaceRequestSchema,
  PollCreateRequestSchema,
  PollOpenRequestSchema,
  PollVoteRequestSchema,
  PollVoteResponseSchema,
  PublicPollSchema,
  PublicPollsSchema,
  PublicMatchSchema,
  PublicMatchesSchema,
  PublicMatchScoreboardSchema,
  PublicRosterSchema,
  PublicTeamSchema,
  RosterMembershipCreateRequestSchema,
  RosterMembershipEndRequestSchema,
  RosterMembershipSchema,
  SeasonCreateRequestSchema,
  SeasonSchema,
  TeamConfigurationRequestSchema,
} from "@myteam/contracts";
import type {
  AdminMatchesQuery,
  AdminRosterMembershipsQuery,
  CompetitionCreateRequest,
  MatchCreateRequest,
  MatchEventCreateRequest,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
  OpponentCreateRequest,
  PlayerCreateRequest,
  PollAnnounceRequest,
  PollCancelRequest,
  PollCandidatesReplaceRequest,
  PollCreateRequest,
  PollOpenRequest,
  PollVoteRequest,
  RosterMembershipCreateRequest,
  RosterMembershipEndRequest,
  SeasonCreateRequest,
  TeamConfigurationRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { PlatformService } from "./service.js";
import {
  VOTER_COOKIE_MAX_AGE_SECONDS,
  VOTER_COOKIE_NAME,
  hashVoterKey,
} from "./polls.js";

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

      admin.post<{ Params: { id: string }; Body: RosterMembershipEndRequest }>(
        "/roster-memberships/:id/end",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: RosterMembershipEndRequestSchema,
            response: { 200: RosterMembershipSchema, ...errorResponses },
          },
        },
        async (request) => service.endRosterMembership(request.params.id, request.body, requireActor(request)),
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

      admin.get(
        "/competitions",
        { schema: { response: { 200: AdminCompetitionsSchema, ...errorResponses } } },
        async () => service.listAdminCompetitions(),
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

      admin.patch<{ Params: { id: string }; Body: MatchSchedulePatchRequest }>(
        "/matches/:id/schedule",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            body: MatchSchedulePatchRequestSchema,
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => service.updateMatchSchedule(request.params.id, request.body, requireActor(request)),
      );

      admin.post<{ Params: { id: string } }>(
        "/matches/:id/publish",
        {
          schema: {
            params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
            response: { 200: MatchSchema, ...errorResponses },
          },
        },
        async (request) => service.publishMatch(request.params.id, requireActor(request)),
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
        async (request) =>
          service.upsertMatchResult(request.params.id, request.body, requireActor(request)),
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
          const outcome = await service.createMatchEvent(
            request.params.id,
            request.body,
            requireActor(request),
          );
          return reply.code(outcome.created ? 201 : 200).send(outcome.event);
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
          schema: {
            params: pollIdParams,
            body: PollCandidatesReplaceRequestSchema,
            response: { 200: AdminPollSchema, ...errorResponses },
          },
        },
        async (request) =>
          service.replacePollCandidates(
            request.params.id,
            request.body.playerIds,
            requireActor(request),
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

      admin.get<{ Params: { id: string } }>(
        "/polls/:id/votes",
        {
          schema: {
            params: pollIdParams,
            response: { 200: AdminPollVotesSchema, ...errorResponses },
          },
        },
        async (request) => service.listAdminPollVotes(request.params.id),
      );
    },
    { prefix: "/api/v1/admin" },
  );

  app.get(
    "/api/v1/public/team",
    { schema: { response: { 200: PublicTeamSchema, ...errorResponses } } },
    async () => service.getPublicTeam(),
  );

  app.get(
    "/api/v1/public/roster",
    { schema: { response: { 200: PublicRosterSchema, ...errorResponses } } },
    async () => service.getPublicRoster(),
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
    async (request) => service.getPublicMatchScoreboard(request.params.id),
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
    async (request) => service.getPublicMatch(request.params.id),
  );

  app.get(
    "/api/v1/public/matches",
    { schema: { response: { 200: PublicMatchesSchema, ...errorResponses } } },
    async () => service.getPublicMatches(),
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
    async (request) => service.getPublicPoll(request.params.id),
  );

  app.post<{ Params: { id: string }; Body: PollVoteRequest }>(
    "/api/v1/public/polls/:id/votes",
    {
      schema: {
        params: publicPollIdParams,
        body: PollVoteRequestSchema,
        response: { 200: PollVoteResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const knownKey = readVoterCookie(request);
      const voterKey = knownKey ?? randomUUID();
      const outcome = await service.castVote(
        request.params.id,
        request.body,
        hashVoterKey(voterKey),
        request.ip,
      );
      // The browser identity is only established once a ballot is really stored:
      // a rejected vote must not leave a voter cookie behind.
      if (knownKey === null) {
        reply.header("set-cookie", serializeVoterCookie(voterKey, request.protocol === "https"));
      }
      return outcome;
    },
  );
}

/** Reads the opaque per-browser voting key; it never carries user identity. */
function readVoterCookie(request: FastifyRequest): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== VOTER_COOKIE_NAME) continue;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? value
      : null;
  }
  return null;
}

function serializeVoterCookie(value: string, secure: boolean): string {
  const parts = [
    `${VOTER_COOKIE_NAME}=${value}`,
    "Path=/",
    `Max-Age=${VOTER_COOKIE_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function requireActor(request: FastifyRequest): AdminActor {
  if (!request.adminActor) throw new DomainError(401, "authentication_required");
  return request.adminActor;
}
