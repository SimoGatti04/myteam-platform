import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  LiveCommandAckSchema,
  LiveMatchEventCommandSchema,
  LiveMatchScoreAckSchema,
  LiveMatchScoreCommandSchema,
  LiveMatchClockAckSchema,
  LiveMatchClockCommandSchema,
  LiveMatchStateSchema,
  type LiveMatchEventCommand,
  type LiveMatchScoreCommand,
  type LiveMatchClockCommand,
} from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { readLiveWriteProof } from "./live-write-proof.js";
import { PlatformService } from "./service.js";

/**
 * D4/W9 active-owner command route (first vertical slice).
 *
 * Scope: one existing generic sport write, a match event. The stable client
 * `commandId` is persisted as `match_events.client_event_id`, so the correlated
 * ACK is anchored on an immutable row and its durable `created_at`. `applied`
 * is only returned after the event transaction committed; this route does not
 * touch scores, timer, lineups or the offline reconciliation custody queue.
 */

const errorResponses = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  404: ApiErrorSchema,
  409: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

const commandKeys = new Set(["commandId", "matchId", "kind", "payload"]);
const payloadKeys = new Set(["kind", "side", "period", "minute", "playerId", "assistPlayerId"]);
const scoreCommandKeys = new Set(["commandId", "matchId", "teamScore", "opponentScore"]);
const clockCommandKeys = new Set(["commandId", "matchId", "expectedPreviousCommandId", "period", "elapsedSeconds", "running"]);

const actors = new WeakMap<FastifyRequest, AdminActor>();

export interface LiveCommandRouteDependencies {
  pool: Pool;
  verifyAdminToken?: AdminTokenVerifier;
}

export function registerLiveCommandRoutes(app: FastifyInstance, deps: LiveCommandRouteDependencies): void {
  const service = new PlatformService(deps.pool);

  const requireAdmin = async (request: FastifyRequest): Promise<void> => {
    if (!deps.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await deps.verifyAdminToken(request.headers.authorization));
  };

  app.get(
    "/api/v1/admin/live/state",
    {
      preHandler: requireAdmin,
      schema: { response: { 200: LiveMatchStateSchema, ...errorResponses } },
    },
    async () => service.getAdminLiveMatchState(),
  );

  app.post<{ Body: LiveMatchEventCommand }>(
    "/api/v1/admin/live/commands/match-events",
    {
      preValidation: async (request) => rejectUnknownCommandKeys(request.body),
      preHandler: requireAdmin,
      schema: {
        body: LiveMatchEventCommandSchema,
        response: { 200: LiveCommandAckSchema, 201: LiveCommandAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      // Actor identity is verifier-derived; the proof tuple is read only from
      // the dedicated headers and is validated against the stored session by
      // the service inside the same transaction as the event write.
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");

      const payload = request.body.payload;
      const outcome = await service.createMatchEvent(
        request.body.matchId,
        {
          kind: payload.kind,
          side: payload.side,
          period: payload.period,
          minute: payload.minute,
          ...(payload.playerId === undefined ? {} : { playerId: payload.playerId }),
          ...(payload.assistPlayerId === undefined ? {} : { assistPlayerId: payload.assistPlayerId }),
          clientEventId: request.body.commandId,
        },
        actor,
        proof,
      );

      return reply.code(outcome.created ? 201 : 200).send({
        receiptId: outcome.event.id,
        commandId: request.body.commandId,
        sessionId: proof.sessionId,
        matchId: request.body.matchId,
        clientId: proof.clientId,
        kind: "match.event",
        status: "applied",
        receivedAt: outcome.createdAt,
      });
    },
  );

  app.post<{ Body: LiveMatchClockCommand }>(
    "/api/v1/admin/live/commands/match-clock",
    {
      preValidation: async (request) => rejectUnknownClockCommandKeys(request.body),
      preHandler: requireAdmin,
      schema: {
        body: LiveMatchClockCommandSchema,
        response: { 200: LiveMatchClockAckSchema, 201: LiveMatchClockAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");

      const outcome = await service.applyLiveMatchClockCommand(
        request.body.matchId,
        request.body,
        actor,
        proof,
      );
      return reply.code(outcome.created ? 201 : 200).send(outcome.ack);
    },
  );

  app.post<{ Body: LiveMatchScoreCommand }>(
    "/api/v1/admin/live/commands/match-score",
    {
      preValidation: async (request) => rejectUnknownScoreCommandKeys(request.body),
      preHandler: requireAdmin,
      schema: {
        body: LiveMatchScoreCommandSchema,
        response: { 200: LiveMatchScoreAckSchema, 201: LiveMatchScoreAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");

      const outcome = await service.applyLiveMatchScoreCommand(
        request.body.matchId,
        request.body,
        actor,
        proof,
      );
      return reply.code(outcome.created ? 201 : 200).send(outcome.ack);
    },
  );
}

/** Strict pre-Ajv guard: Fastify would otherwise strip unknown keys silently. */
function rejectUnknownCommandKeys(body: unknown): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  if (Object.keys(body).some((key) => !commandKeys.has(key))) {
    throw new DomainError(400, "request_validation_failed");
  }
  const payload = (body as { payload?: unknown }).payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return;
  if (Object.keys(payload).some((key) => !payloadKeys.has(key))) {
    throw new DomainError(400, "request_validation_failed");
  }
}

/** Strict pre-Ajv guard for the flat clock checkpoint body. */
function rejectUnknownClockCommandKeys(body: unknown): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  if (Object.keys(body).some((key) => !clockCommandKeys.has(key))) {
    throw new DomainError(400, "request_validation_failed");
  }
}

/** Strict pre-Ajv guard for the flat score command body. */
function rejectUnknownScoreCommandKeys(body: unknown): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  if (Object.keys(body).some((key) => !scoreCommandKeys.has(key))) {
    throw new DomainError(400, "request_validation_failed");
  }
}
