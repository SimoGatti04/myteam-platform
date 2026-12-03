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
  LiveSportClockAckSchema,
  LiveSportClockCommandSchema,
  LiveStartingLineupAckSchema,
  LiveStartingLineupCommandSchema,
  LiveMatchSubstitutionAckSchema,
  LiveMatchSubstitutionCommandSchema,
  type LiveMatchSubstitutionCommand,
  type LiveSportClockCommand,
  type LiveStartingLineupCommand,
  LiveMatchStateSchema,
  type LiveMatchEventCommand,
  type LiveMatchScoreCommand,
  type LiveMatchClockCommand,
} from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { readLiveWriteProof } from "./live-write-proof.js";
import { PlatformService } from "./service.js";
import { applyLiveSportClockCommand } from "./live-sport-clock.js";
import { applyLiveMatchSubstitution } from "./live-substitution.js";
import { applyLiveStartingLineup } from "./live-starting-lineup.js";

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
  422: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

const commandKeys = new Set(["commandId", "matchId", "kind", "payload"]);
const payloadKeys = new Set([
  "kind", "side", "creditedSide", "subtype", "period", "periodIndex", "minute",
  "playerId", "assistPlayerId", "subjectId", "scorerSubjectId", "assistSubjectId",
  "outSubjectId", "inSubjectId",
]);
const scoreCommandKeys = new Set(["commandId", "matchId", "teamScore", "opponentScore"]);
const clockCommandKeys = new Set(["commandId", "matchId", "expectedPreviousCommandId", "period", "elapsedSeconds", "running"]);
const substitutionCommandKeys = new Set(["commandId", "matchId", "outSubjectId", "inSubjectId"]);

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

  app.post<{ Body: { matchId: string; commandId: string } }>(
    "/api/v1/admin/live/commands/undo-event",
    {
      preHandler: requireAdmin,
      schema: { body: {
        type: "object", required: ["matchId", "commandId"], additionalProperties: false,
        properties: { matchId: { type: "string", format: "uuid" }, commandId: { type: "string", minLength: 1, maxLength: 128 } },
      }, response: errorResponses },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const { matchId, commandId } = request.body;
      const proof = readLiveWriteProof(request.headers, actor.subject, matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");
      await service.undoLiveMatchEvent(matchId, commandId, actor, proof);
      return reply.code(204).send();
    },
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
          ...(payload.side === undefined ? {} : { side: payload.side }),
          ...(payload.creditedSide === undefined ? {} : { creditedSide: payload.creditedSide }),
          ...(payload.subtype === undefined ? {} : { subtype: payload.subtype }),
          ...(payload.period === undefined ? {} : { period: payload.period }),
          ...(payload.periodIndex === undefined ? {} : { periodIndex: payload.periodIndex }),
          ...(payload.minute === undefined ? {} : { minute: payload.minute }),
          ...(payload.playerId === undefined ? {} : { playerId: payload.playerId }),
          ...(payload.assistPlayerId === undefined ? {} : { assistPlayerId: payload.assistPlayerId }),
          ...(payload.subjectId === undefined ? {} : { subjectId: payload.subjectId }),
          ...(payload.scorerSubjectId === undefined ? {} : { scorerSubjectId: payload.scorerSubjectId }),
          ...(payload.assistSubjectId === undefined ? {} : { assistSubjectId: payload.assistSubjectId }),
          ...(payload.outSubjectId === undefined ? {} : { outSubjectId: payload.outSubjectId }),
          ...(payload.inSubjectId === undefined ? {} : { inSubjectId: payload.inSubjectId }),
          clientEventId: request.body.commandId,
        },
        actor,
        proof,
        "live_command",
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
        ...(outcome.score === null ? {} : { score: outcome.score }),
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

  app.post<{ Body: LiveSportClockCommand }>(
    "/api/v1/admin/live/commands/sport-clock",
    {
      preValidation: async (request) => {
        const body = request.body;
        if (body === null || typeof body !== "object" || Array.isArray(body)) return;
        // Check the selected variant before AJV can strip fields from a different branch.
        const keys = ["commandId", "matchId", "sessionId", "clientId", "expectedClockRevision", "kind"];
        if (body.kind === "start" || body.kind === "adjust") keys.push("periodIndex");
        if (body.kind === "adjust") keys.push("elapsedPeriodMs", "elapsedTotalMs", "reason");
        if (Object.keys(body).some((key) => !keys.includes(key))) {
          throw new DomainError(400, "request_validation_failed");
        }
      },
      preHandler: requireAdmin,
      schema: {
        body: LiveSportClockCommandSchema,
        response: { 200: LiveSportClockAckSchema, 201: LiveSportClockAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");
      if (request.body.sessionId !== proof.sessionId || request.body.clientId !== proof.clientId) {
        throw new DomainError(409, "live_session_owner_required");
      }
      const outcome = await applyLiveSportClockCommand(deps.pool, request.body.matchId, request.body, actor, proof);
      return reply.code(outcome.created ? 201 : 200).send(outcome.ack);
    },
  );

  app.post<{ Body: LiveStartingLineupCommand }>(
    "/api/v1/admin/live/commands/starting-lineup",
    {
      preValidation: async (request) => {
        const body = request.body;
        if (body === null || typeof body !== "object" || Array.isArray(body)) return;
        const keys = ["commandId", "matchId", "sessionId", "clientId", "expectedClockRevision", "subjectIds"];
        if (Object.keys(body).some((key) => !keys.includes(key))) {
          throw new DomainError(400, "request_validation_failed");
        }
      },
      preHandler: requireAdmin,
      schema: {
        body: LiveStartingLineupCommandSchema,
        response: { 200: LiveStartingLineupAckSchema, 201: LiveStartingLineupAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");
      if (request.body.sessionId !== proof.sessionId || request.body.clientId !== proof.clientId) {
        throw new DomainError(409, "live_session_owner_required");
      }
      const outcome = await applyLiveStartingLineup(deps.pool, request.body, actor, proof);
      return reply.code(outcome.created ? 201 : 200).send(outcome.ack);
    },
  );

  app.post<{ Body: LiveMatchSubstitutionCommand }>(
    "/api/v1/admin/live/commands/substitution",
    {
      preValidation: async (request) => {
        const body = request.body;
        if (body === null || typeof body !== "object" || Array.isArray(body)) return;
        if (Object.keys(body as Record<string, unknown>).some((key) => !substitutionCommandKeys.has(key))) {
          throw new DomainError(400, "request_validation_failed");
        }
      },
      preHandler: requireAdmin,
      schema: {
        body: LiveMatchSubstitutionCommandSchema,
        response: { 200: LiveMatchSubstitutionAckSchema, 201: LiveMatchSubstitutionAckSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const proof = readLiveWriteProof(request.headers, actor.subject, request.body.matchId);
      if (!proof) throw new DomainError(409, "live_session_owner_required");
      const outcome = await applyLiveMatchSubstitution(deps.pool, request.body.matchId, request.body, actor, proof);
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
