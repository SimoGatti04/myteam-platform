import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ApiErrorSchema,
  OfflineCommandEnqueueRequestSchema,
  OfflineCommandReceiptSchema,
  type OfflineCommandEnqueueRequest,
} from "@myteam/contracts";
import {
  prepareOfflineCommand,
  type OfflineCommandCandidate,
} from "../domain/offline-command.js";
import type { OfflineCommandCustodyPort } from "../persistence/offline-command-postgres.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { hashPossessionProof } from "./live-session-routes.js";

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
  custody: OfflineCommandCustodyPort;
  verifyAdminToken?: AdminTokenVerifier;
}

export function registerOfflineCommandRoutes(app: FastifyInstance, deps: OfflineCommandRouteDependencies): void {
  const requireAdmin = async (request: FastifyRequest): Promise<AdminActor> => {
    if (!deps.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    const actor = await deps.verifyAdminToken(request.headers.authorization);
    actors.set(request, actor);
    return actor;
  };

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
}

function custodyFailureStatus(reason: string): number {
  if (reason === "session_not_found") return 404;
  if (reason === "session_owner_mismatch") return 403;
  // Active LIVE, or a command ID reused with different content: the receipt
  // cannot truthfully claim custody, so the client keeps the local copy pending.
  return 409;
}
