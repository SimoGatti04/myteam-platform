import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  OfflineCommandEnqueueRequestSchema,
  OfflineCommandReceiptSchema,
  OfflineCommandInboxQuerySchema,
  OfflineCommandInboxPageSchema,
  OfflineCommandReceiptParamsSchema,
  OfflineCommandInboxDetailSchema,
  OfflineCommandResolutionRequestSchema,
  OfflineCommandResolutionSchema,
  type MatchEventCreateRequest,
  type OfflineCommandEnqueueRequest,
  type OfflineCommandInboxQuery,
  type OfflineCommandResolutionRequest,
} from "@myteam/contracts";
import {
  prepareOfflineCommand,
  type OfflineCommandCandidate,
} from "../domain/offline-command.js";
import type { OfflineCommandCustodyPort } from "../persistence/offline-command-postgres.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { hashPossessionProof } from "./live-session-routes.js";
import { PlatformService } from "./service.js";

/**
 * D4/W9 offline reconciliation custody.
 *
 * This route only stores commands the owner could not apply while offline and
 * whose session is no longer active. It never applies a sporting mutation, never
 * creates/releases/transfers a LIVE, and its receipt explicitly says
 * "acceptedForReconciliation". Active-owner apply-and-ack remains unimplemented.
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

const inboxQueryKeys = new Set(["matchId", "limit", "offset"]);
const noQueryKeys = new Set<string>();
const resolutionBodyKeys = new Set(["resolution", "reason"]);
const enqueueBodyKeys = new Set([
  "sessionId",
  "matchId",
  "clientId",
  "possessionProof",
  "commandId",
  "kind",
  "payload",
  "enqueuedAt",
]);

const actors = new WeakMap<FastifyRequest, AdminActor>();

export interface OfflineCommandRouteDependencies {
  pool: Pool;
  custody: OfflineCommandCustodyPort;
  verifyAdminToken?: AdminTokenVerifier;
  /** Testable event writer; production defaults to the PostgreSQL service. */
  platform?: Pick<PlatformService, "createMatchEvent">;
}

export function registerOfflineCommandRoutes(app: FastifyInstance, deps: OfflineCommandRouteDependencies): void {
  const service = deps.platform ?? new PlatformService(deps.pool);
  const requireAdmin = async (request: FastifyRequest): Promise<AdminActor> => {
    if (!deps.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    const actor = await deps.verifyAdminToken(request.headers.authorization);
    actors.set(request, actor);
    return actor;
  };

  app.get<{ Querystring: OfflineCommandInboxQuery }>(
    "/api/v1/admin/live/offline-commands",
    {
      preValidation: async (request) => rejectUnknownKeys(request.query, inboxQueryKeys),
      preHandler: requireAdmin,
      schema: {
        querystring: OfflineCommandInboxQuerySchema,
        response: { 200: OfflineCommandInboxPageSchema, ...errorResponses },
      },
    },
    async (request) => {
      const query = request.query;
      return deps.custody.listInbox({
        ...(query.matchId ? { matchId: query.matchId } : {}),
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      });
    },
  );

  app.get<{ Params: { receiptId: string } }>(
    "/api/v1/admin/live/offline-commands/:receiptId",
    {
      preValidation: async (request) => rejectUnknownKeys(request.query, noQueryKeys),
      preHandler: requireAdmin,
      schema: {
        params: OfflineCommandReceiptParamsSchema,
        response: { 200: OfflineCommandInboxDetailSchema, ...errorResponses },
      },
    },
    async (request) => {
      const detail = await deps.custody.getInboxDetail(request.params.receiptId);
      if (!detail) throw new DomainError(404, "offline_command_not_found");
      return { ...detail, payload: redactSensitivePayload(detail.payload) };
    },
  );

  app.post<{ Body: OfflineCommandEnqueueRequest }>(
    "/api/v1/admin/live/offline-commands",
    {
      preValidation: async (request) => {
        if (request.body === null || typeof request.body !== "object" || Array.isArray(request.body)) return;
        if (Object.keys(request.body).some((key) => !enqueueBodyKeys.has(key))) {
          throw new DomainError(400, "request_validation_failed");
        }
      },
      preHandler: requireAdmin,
      schema: {
        body: OfflineCommandEnqueueRequestSchema,
        response: { 201: OfflineCommandReceiptSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const actor = actors.get(request)!;
      const body = request.body;

      // Owner identity is verifier-derived; client JSON can never set it.
      const prepared = prepareOfflineCommand({
        sessionId: body.sessionId,
        matchId: body.matchId,
        clientId: body.clientId,
        ownerSubject: actor.subject,
        commandId: body.commandId,
        kind: body.kind,
        payload: body.payload ?? null,
        enqueuedAt: body.enqueuedAt ?? null,
      } satisfies Omit<OfflineCommandCandidate, "possessionProofHash">);
      if (!prepared.ok) throw new DomainError(400, "offline_command_invalid");

      const result = await deps.custody.enqueue({
        ...prepared.command,
        possessionProofHash: hashPossessionProof(body.possessionProof),
      });
      if (!result.accepted) throw new DomainError(custodyFailureStatus(result.reason), result.reason);

      return reply.code(201).send(result.receipt);
    },
  );

  app.post<{ Params: { receiptId: string }; Body: OfflineCommandResolutionRequest }>(
    "/api/v1/admin/live/offline-commands/:receiptId/resolution",
    {
      preValidation: async (request) => {
        rejectUnknownKeys(request.query, noQueryKeys);
        rejectUnknownKeys(request.body, resolutionBodyKeys);
      },
      preHandler: requireAdmin,
      schema: {
        params: OfflineCommandReceiptParamsSchema,
        body: OfflineCommandResolutionRequestSchema,
        response: { 200: OfflineCommandResolutionSchema, ...errorResponses, 422: ApiErrorSchema },
      },
    },
    async (request) => {
      const actor = actors.get(request)!;
      const detail = await deps.custody.getInboxDetail(request.params.receiptId);
      if (!detail) throw new DomainError(404, "offline_command_not_found");

      if (request.body.resolution === "archived") {
        const result = await deps.custody.resolve({
          receiptId: request.params.receiptId,
          resolution: "archived",
          reason: request.body.reason,
          actorSubject: actor.subject,
          appliedEventId: null,
        });
        if (!result.resolved) throw new DomainError(resolutionFailureStatus(result.reason), result.reason);
        return result.resolution;
      }

      if (detail.kind !== "match.event") throw new DomainError(422, "offline_command_kind_not_supported");
      const eventInput = matchEventInputFromCustodyPayload(detail.payload, detail.commandId);
      const outcome = await service.createMatchEvent(
        detail.matchId,
        eventInput,
        actor,
        null,
        "admin_entry",
      );
      const result = await deps.custody.resolve({
        receiptId: request.params.receiptId,
        resolution: "applied",
        reason: request.body.reason,
        actorSubject: actor.subject,
        appliedEventId: outcome.event.id,
      });
      if (!result.resolved) throw new DomainError(resolutionFailureStatus(result.reason), result.reason);
      return result.resolution;
    },
  );
}

function custodyFailureStatus(reason: string): number {
  if (reason === "session_not_found") return 404;
  if (reason === "session_owner_mismatch") return 403;
  // Active LIVE, or a command ID reused with different content: the receipt
  // cannot truthfully claim custody, so the client keeps the local copy pending.
  return 409;
}

function resolutionFailureStatus(reason: string): number {
  if (reason === "not_found") return 404;
  if (reason === "already_resolved") return 409;
  return 422;
}

/**
 * The custody ledger stores the client payload opaquely. Only the canonical
 * `match.event` payload can be materialized here, and its original command ID
 * becomes the event idempotency key. Anything else is archived, never guessed.
 */
function matchEventInputFromCustodyPayload(payload: unknown, commandId: string): MatchEventCreateRequest {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DomainError(422, "offline_command_payload_not_supported");
  }
  const record = payload as Record<string, unknown>;
  const allowed = new Set([
    "kind", "side", "creditedSide", "subtype", "period", "periodIndex", "minute",
    "playerId", "assistPlayerId", "subjectId", "scorerSubjectId", "assistSubjectId",
    "outSubjectId", "inSubjectId",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new DomainError(422, "offline_command_payload_not_supported");
  }
  if (typeof record.kind !== "string" || record.kind.length === 0) {
    throw new DomainError(422, "offline_command_payload_not_supported");
  }
  return { ...record, kind: record.kind, clientEventId: commandId } as MatchEventCreateRequest;
}


function rejectUnknownKeys(value: unknown, allowed: Set<string>): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Object.keys(value).some((key) => !allowed.has(key))) {
      throw new DomainError(400, "request_validation_failed");
    }
  }
}

/** Remove common credential/audit fields from opaque payloads before detail readback. */
function redactSensitivePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitivePayload);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (/(?:proof|token|secret|authorization|audit|owner.?subject|content.?hash)/i.test(key)) continue;
      result[key] = redactSensitivePayload(child);
    }
    return result;
  }
  if (typeof value === "string" && /^Bearer\s+|^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) {
    return "[REDACTED]";
  }
  return value;
}
