import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  LiveTransferInvitationCreateRequestSchema,
  LiveTransferInvitationCreateResponseSchema,
  LiveSessionTransferInboxRequestSchema,
  LiveSessionTransferInboxResponseSchema,
  LiveSessionTransferStatusRequestSchema,
  LiveSessionTransferStatusResponseSchema,
  LiveTransferInvitationRevokeRequestSchema,
  LiveTransferInvitationRevokeResponseSchema,
  LiveTransferInvitationResolveRequestSchema,
  LiveTransferInvitationResolveResponseSchema,
  type LiveTransferInvitationCreateRequest,
  type LiveSessionTransferInboxRequest,
  type LiveSessionTransferStatusRequest,
  type LiveTransferInvitationRevokeRequest,
  type LiveTransferInvitationResolveRequest,
} from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { hashDeviceProof, PostgresLiveTransferInvitationStore } from "../persistence/live-transfer-invitations-postgres.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const errors = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  404: ApiErrorSchema,
  409: ApiErrorSchema,
  429: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

export interface LiveTransferInvitationRouteOptions {
  pool: Pool;
  enabled: boolean;
  hmacKey?: string;
  verifyAdminToken?: AdminTokenVerifier;
}

export function registerLiveTransferInvitationRoutes(app: FastifyInstance, options: LiveTransferInvitationRouteOptions): void {
  const authenticate = async (request: FastifyRequest) => {
    if (!options.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await options.verifyAdminToken(request.headers.authorization));
  };
  const store = options.enabled && options.hmacKey
    ? new PostgresLiveTransferInvitationStore(options.pool, options.hmacKey)
    : undefined;
  const ensureEnabled = () => {
    if (!store) throw new DomainError(503, "live_transfer_invitations_disabled");
  };

  app.post<{ Body: LiveTransferInvitationCreateRequest }>("/api/v1/admin/live/transfer/invitations", {
    preHandler: authenticate,
    schema: { body: LiveTransferInvitationCreateRequestSchema, response: { 201: LiveTransferInvitationCreateResponseSchema, ...errors } },
  }, async (request, reply) => {
    ensureEnabled();
    reply.header("Cache-Control", "no-store");
    const result = await store!.create({ ...request.body, recipientSubject: actors.get(request)!.subject });
    return reply.code(201).send(result);
  });

  app.post<{ Body: LiveTransferInvitationResolveRequest }>("/api/v1/admin/live/transfer/invitations/resolve", {
    preHandler: authenticate,
    schema: { body: LiveTransferInvitationResolveRequestSchema, response: { 200: LiveTransferInvitationResolveResponseSchema, ...errors } },
  }, async (request, reply) => {
    ensureEnabled();
    const actor = actors.get(request)!;
    reply.header("Cache-Control", "no-store");
    const result = await store!.resolve({
      actorSubject: actor.subject,
      displayCode: request.body.displayCode,
      matchId: request.body.matchId,
      sessionId: request.body.sessionId,
      clientId: request.body.clientId,
      possessionProofHash: hashDeviceProof(request.body.possessionProof),
    });
    reply.header("Cache-Control", "no-store");
    return reply.code(200).send(result);
  });

  app.post<{ Body: LiveSessionTransferInboxRequest }>("/api/v1/admin/live/transfer/inbox", {
    preHandler: authenticate,
    schema: { body: LiveSessionTransferInboxRequestSchema, response: { 200: LiveSessionTransferInboxResponseSchema, ...errors } },
  }, async (request, reply) => {
    ensureEnabled();
    reply.header("Cache-Control", "no-store");
    const result = await store!.inbox({ ...request.body, recipientSubject: actors.get(request)!.subject });
    return result;
  });

  app.post<{ Body: LiveSessionTransferStatusRequest }>("/api/v1/admin/live/transfer/status", {
    preHandler: authenticate,
    schema: { body: LiveSessionTransferStatusRequestSchema, response: { 200: LiveSessionTransferStatusResponseSchema, ...errors } },
  }, async (request, reply) => {
    ensureEnabled();
    reply.header("Cache-Control", "no-store");
    const result = await store!.sourceStatus({ ...request.body, sourceSubject: actors.get(request)!.subject });
    return result;
  });

  app.post<{ Body: LiveTransferInvitationRevokeRequest }>("/api/v1/admin/live/transfer/invitations/revoke", {
    preHandler: authenticate,
    schema: { body: LiveTransferInvitationRevokeRequestSchema, response: { 200: LiveTransferInvitationRevokeResponseSchema, ...errors } },
  }, async (request, reply) => {
    ensureEnabled();
    reply.header("Cache-Control", "no-store");
    const result = await store!.revoke({ ...request.body, recipientSubject: actors.get(request)!.subject });
    return reply.code(200).send(result);
  });
}
