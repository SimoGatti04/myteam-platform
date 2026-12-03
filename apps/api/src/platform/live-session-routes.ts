import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ApiErrorSchema,
  LiveSessionAcquireRequestSchema,
  LiveSessionAcquiredSchema,
  LiveSessionCloseRequestSchema,
  LiveSessionEmergencyTerminateRequestSchema,
  LiveSessionResumeRequestSchema,
  LiveSessionSchema,
  LiveSessionNewSameMatchRequestSchema,
  LiveSessionTransferRequestSchema,
  LiveSessionTransferAcceptRequestSchema,
  LiveSessionTransferAcceptedSchema,
  LiveSessionTransferCancelRequestSchema,
  LiveSessionTransferCancelledSchema,
  LiveSessionTransferSchema,
  TerminatedLiveSessionSchema,
  type LiveSessionAcquireRequest,
  type LiveSessionCloseRequest,
  type LiveSessionEmergencyTerminateRequest,
  type LiveSessionResumeRequest,
  type LiveSessionNewSameMatchRequest,
  type LiveSessionTransferRequest,
  type LiveSessionTransferAcceptRequest,
  type LiveSessionTransferCancelRequest,
} from "@myteam/contracts";
import { LiveSessionOwnershipService, type LiveSessionOwnershipPort } from "../application/live-session-ownership-service.js";
import {
  authorizeLiveMutation,
  type ActiveLiveSession,
  type LiveSessionOwnership,
} from "../domain/live-session-ownership.js";
import type { PostgresLiveSessionLifecyclePort } from "../persistence/live-session-lifecycle-postgres.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";

/**
 * Admin LIVE ownership lifecycle routes (D2/D4/W9).
 *
 * Scope of this slice: acquisition, read-only status and explicit termination of
 * the single installation-wide LIVE slot. Sporting match mutations are NOT
 * gated here yet; they still require an atomic ownership check inside the same
 * transaction as the protected write.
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

const acquireBodyKeys = new Set(["matchId", "clientId"]);
const closeBodyKeys = new Set(["matchId", "sessionId", "clientId", "possessionProof"]);
const resumeBodyKeys = new Set(["matchId", "sessionId", "clientId", "possessionProof"]);
const emergencyBodyKeys = new Set(["reason", "matchId", "sessionId"]);
const newSessionBodyKeys = new Set(["matchId", "clientId", "expectedEndedSessionId", "requestId", "reason"]);
const transferRequestBodyKeys = new Set([
  "matchId", "sessionId", "clientId", "possessionProof", "targetClientId",
  "expectedQueueHighWatermark", "attestedPendingCount", "attestedInFlightCount", "invitationId", "requestId",
]);
const transferAcceptBodyKeys = new Set(["transferId", "matchId", "sessionId", "targetClientId", "recipientDeviceProof", "newPossessionProof"]);
const transferCancelBodyKeys = new Set(["transferId", "matchId", "sessionId", "clientId", "possessionProof", "reason"]);

const actors = new WeakMap<FastifyRequest, AdminActor>();

export interface LiveSessionRouteDependencies {
  ownership: LiveSessionOwnershipPort;
  verifyAdminToken?: AdminTokenVerifier;
  /**
   * D4/W9 gate: acquisition stays off unless the deployment explicitly enables
   * it. Status and emergency termination remain available.
   */
  acquireEnabled?: boolean;
  /** A2.5 lifecycle port; omitted by legacy tests that only exercise D4 routes. */
  lifecycle?: PostgresLiveSessionLifecyclePort;
  transferInvitationsEnabled?: boolean;
}

/** Raw proofs are stored hashed only: lowercase SHA-256 hex, matching the DB check. */
export function hashPossessionProof(rawProof: string): string {
  return createHash("sha256").update(rawProof, "utf8").digest("hex");
}

/** Cryptographically strong, unguessable proof returned to the acquiring client once. */
export function generatePossessionProof(): string {
  return randomBytes(32).toString("base64url");
}

export function registerLiveSessionRoutes(app: FastifyInstance, deps: LiveSessionRouteDependencies): void {
  const service = new LiveSessionOwnershipService(deps.ownership);

  const requireAdmin = async (request: FastifyRequest): Promise<AdminActor> => {
    if (!deps.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    const actor = await deps.verifyAdminToken(request.headers.authorization);
    actors.set(request, actor);
    return actor;
  };

  app.get(
    "/api/v1/admin/live",
    {
      preHandler: requireAdmin,
      schema: {
        response: {
          200: { type: "object", required: ["session"], additionalProperties: false, properties: { session: { anyOf: [LiveSessionSchema, { type: "null" }] } } },
          ...errorResponses,
        },
      },
    },
    async () => ({ session: projectStatus(await deps.ownership.readActive()) }),
  );

  app.post<{ Body: LiveSessionAcquireRequest }>(
    "/api/v1/admin/live/acquire",
    {
      preValidation: async (request) => rejectUnknownBody(request.body, acquireBodyKeys),
      preHandler: requireAdmin,
      schema: {
        body: LiveSessionAcquireRequestSchema,
        response: { 201: LiveSessionAcquiredSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      if (deps.acquireEnabled !== true) throw new DomainError(503, "live_acquire_disabled");
      const actor = actors.get(request)!;
      const rawProof = generatePossessionProof();
      const requested: ActiveLiveSession = {
        sessionId: randomUUID(),
        matchId: request.body.matchId,
        ownerSubject: actor.subject,
        clientId: request.body.clientId,
        possessionProofHash: hashPossessionProof(rawProof),
        state: "active",
        // Placeholder only: the persisted row timestamp is authoritative and returned below.
        startedAt: new Date().toISOString(),
      };

      // The client cannot assert sporting state; the adapter re-reads the match
      // status inside the acquisition transaction.
      const result = await service.acquire(requested, false);
      if (!result.accepted) throw new DomainError(acquireFailureStatus(result.reason), result.reason);

      return reply.code(201).send({ ...projectStatus(result.value)!, possessionProof: rawProof });
    },
  );

  app.post<{ Body: LiveSessionCloseRequest }>(
    "/api/v1/admin/live/close",
    {
      preValidation: async (request) => rejectUnknownBody(request.body, closeBodyKeys),
      preHandler: requireAdmin,
      schema: {
        body: LiveSessionCloseRequestSchema,
        response: { 200: TerminatedLiveSessionSchema, ...errorResponses },
      },
    },
    async (request) => {
      const actor = actors.get(request)!;
      // Identity, actor and the hashed proof hash are derived server-side; the
      // only client-supplied secret is the raw proof, which is compared hashed.
      const proof: LiveSessionOwnership = {
        sessionId: request.body.sessionId,
        matchId: request.body.matchId,
        ownerSubject: actor.subject,
        clientId: request.body.clientId,
        possessionProofHash: hashPossessionProof(request.body.possessionProof),
      };
      const result = await service.terminate({
        kind: "owner",
        proof,
        endedAt: new Date().toISOString(),
      });
      if (!result.accepted) throw new DomainError(terminationFailureStatus(result.reason), result.reason);
      return projectTermination(result.value);
    },
  );

  app.post<{ Body: LiveSessionResumeRequest }>(
    "/api/v1/admin/live/resume",
    {
      preValidation: async (request) => rejectUnknownBody(request.body, resumeBodyKeys),
      preHandler: requireAdmin,
      schema: {
        body: LiveSessionResumeRequestSchema,
        response: { 200: LiveSessionSchema, ...errorResponses },
      },
    },
    async (request) => {
      const actor = actors.get(request)!;
      // Entitlement check only: never acquires, releases, transfers or resets
      // the session, and returns canonical status without the proof or its hash.
      const proof: LiveSessionOwnership = {
        sessionId: request.body.sessionId,
        matchId: request.body.matchId,
        ownerSubject: actor.subject,
        clientId: request.body.clientId,
        possessionProofHash: hashPossessionProof(request.body.possessionProof),
      };
      const active = await deps.ownership.readActive();
      const decision = authorizeLiveMutation(active, request.body.matchId, proof);
      if (!decision.allowed) throw new DomainError(resumeFailureStatus(decision.reason), decision.reason);
      return projectStatus(active)!;
    },
  );

  app.post<{ Body: LiveSessionEmergencyTerminateRequest }>(
    "/api/v1/admin/live/emergency-terminate",
    {
      preValidation: async (request) => rejectUnknownBody(request.body, emergencyBodyKeys),
      preHandler: requireAdmin,
      schema: {
        body: LiveSessionEmergencyTerminateRequestSchema,
        response: { 200: TerminatedLiveSessionSchema, ...errorResponses },
      },
    },
    async (request) => {
      const actor = actors.get(request)!;
      if (!request.body.reason.trim()) throw new DomainError(400, "emergency_reason_required");
      const { matchId, sessionId } = request.body;
      if ((matchId === undefined) !== (sessionId === undefined)) {
        throw new DomainError(400, "live_revocation_target_required");
      }
      const result = await service.terminate({
        kind: "emergency",
        actorSubject: actor.subject,
        reason: request.body.reason,
        authorizedAdmin: true,
        ...(matchId && sessionId ? { target: { matchId, sessionId } } : {}),
        endedAt: new Date().toISOString(),
      });
      if (!result.accepted) throw new DomainError(terminationFailureStatus(result.reason), result.reason);
      return projectTermination(result.value);
    },
  );

  if (deps.lifecycle) {
    app.post<{ Body: LiveSessionNewSameMatchRequest }>(
      "/api/v1/admin/live/new-session",
      {
        preValidation: async (request) => rejectUnknownBody(request.body, newSessionBodyKeys),
        preHandler: requireAdmin,
        schema: {
          body: LiveSessionNewSameMatchRequestSchema,
          response: { 201: LiveSessionAcquiredSchema, ...errorResponses },
        },
      },
      async (request, reply) => {
        if (deps.acquireEnabled !== true) throw new DomainError(503, "live_acquire_disabled");
        const actor = actors.get(request)!;
        const rawProof = generatePossessionProof();
        const result = await deps.lifecycle!.openNewSameMatchSession({
          session: {
            sessionId: randomUUID(),
            matchId: request.body.matchId,
            ownerSubject: actor.subject,
            clientId: request.body.clientId,
            possessionProofHash: hashPossessionProof(rawProof),
            state: "active",
            startedAt: new Date().toISOString(),
          },
          previousSessionId: request.body.expectedEndedSessionId,
          requestId: request.body.requestId,
          reason: request.body.reason,
          requestedBy: actor.subject,
        });
        if (!result.opened) throw new DomainError(newSessionFailureStatus(result.reason), result.reason);
        return reply.code(201).send({ ...projectStatus(result.session)!, possessionProof: rawProof });
      },
    );

    app.post<{ Body: LiveSessionTransferRequest }>(
      "/api/v1/admin/live/transfer/request",
      {
        preValidation: async (request) => rejectUnknownBody(request.body, transferRequestBodyKeys),
        preHandler: requireAdmin,
        schema: {
          body: LiveSessionTransferRequestSchema,
          response: { 201: LiveSessionTransferSchema, ...errorResponses },
        },
      },
      async (request, reply) => {
        const actor = actors.get(request)!;
        if (deps.transferInvitationsEnabled && (!request.body.invitationId || !request.body.requestId)) {
          throw new DomainError(400, "request_validation_failed");
        }
        if (request.body.invitationId && !deps.transferInvitationsEnabled) {
          throw new DomainError(503, "live_transfer_invitations_disabled");
        }
        reply.header("Cache-Control", "no-store");
        const result = await deps.lifecycle!.requestTransfer({
          proof: {
            sessionId: request.body.sessionId,
            matchId: request.body.matchId,
            ownerSubject: actor.subject,
            clientId: request.body.clientId,
            possessionProofHash: hashPossessionProof(request.body.possessionProof),
          },
          targetClientId: request.body.targetClientId,
          expectedQueueHighWatermark: request.body.expectedQueueHighWatermark,
          ...(request.body.invitationId === undefined ? {} : { invitationId: request.body.invitationId }),
          ...(request.body.requestId === undefined ? {} : { requestId: request.body.requestId }),
          requestedBy: actor.subject,
        });
        if (!result.created) throw new DomainError(transferRequestFailureStatus(result.reason), result.reason);
        return reply.code(201).send(result.transfer);
      },
    );

    app.post<{ Body: LiveSessionTransferCancelRequest }>(
      "/api/v1/admin/live/transfer/cancel",
      {
        preValidation: async (request) => rejectUnknownBody(request.body, transferCancelBodyKeys),
        preHandler: requireAdmin,
        schema: {
          body: LiveSessionTransferCancelRequestSchema,
          response: { 200: LiveSessionTransferCancelledSchema, ...errorResponses },
        },
      },
      async (request) => {
        const actor = actors.get(request)!;
        const reason = request.body.reason.trim();
        if (!reason || reason.length > 500) throw new DomainError(400, "invalid_transfer_cancel_reason");
        const result = await deps.lifecycle!.cancelTransfer({
          transferId: request.body.transferId,
          matchId: request.body.matchId,
          sessionId: request.body.sessionId,
          clientId: request.body.clientId,
          ownerSubject: actor.subject,
          possessionProofHash: hashPossessionProof(request.body.possessionProof),
          reason,
        });
        if (!result.cancelled) throw new DomainError(transferCancelFailureStatus(result.reason), result.reason);
        return { transferId: result.transferId, status: "cancelled" as const, cancelledAt: result.cancelledAt };
      },
    );

    app.post<{ Body: LiveSessionTransferAcceptRequest }>(
      "/api/v1/admin/live/transfer/accept",
      {
        preValidation: async (request) => rejectUnknownBody(request.body, transferAcceptBodyKeys),
        preHandler: requireAdmin,
        schema: {
          body: LiveSessionTransferAcceptRequestSchema,
          response: { 200: { oneOf: [LiveSessionAcquiredSchema, LiveSessionTransferAcceptedSchema] }, ...errorResponses },
        },
      },
      async (request) => {
        const actor = actors.get(request)!;
        const invitedAccept = deps.transferInvitationsEnabled === true;
        if (invitedAccept && (!request.body.recipientDeviceProof || !request.body.newPossessionProof)) {
          throw new DomainError(400, "request_validation_failed");
        }
        const rawProof = invitedAccept ? request.body.newPossessionProof! : generatePossessionProof();
        const result = await deps.lifecycle!.acceptTransfer({
          transferId: request.body.transferId,
          matchId: request.body.matchId,
          sessionId: request.body.sessionId,
          targetClientId: request.body.targetClientId,
          newPossessionProofHash: hashPossessionProof(rawProof),
          acceptedBy: actor.subject,
          ...(request.body.recipientDeviceProof === undefined ? {} : { recipientDeviceProofHash: hashPossessionProof(request.body.recipientDeviceProof) }),
          invitationBound: invitedAccept,
        });
        if (!result.accepted) throw new DomainError(transferAcceptFailureStatus(result.reason), result.reason);
        if (invitedAccept) return { status: "accepted" as const, transferId: request.body.transferId, session: projectStatus(result.session)! };
        return { ...projectStatus(result.session)!, possessionProof: rawProof };
      },
    );
  }
}

/** Strict pre-Ajv guard: unknown or privilege-bearing fields must never be stripped silently. */
function rejectUnknownBody(body: unknown, allowed: ReadonlySet<string>): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new DomainError(400, "request_validation_failed");
}

function newSessionFailureStatus(reason: string): number {
  switch (reason) {
    case "match_not_found":
    case "previous_session_not_found":
      return 404;
    case "previous_session_not_terminated":
    case "previous_session_match_mismatch":
      return 409;
    case "live_already_active":
    case "match_sportingly_concluded":
    case "third_party_match_not_live_eligible":
    case "request_already_completed":
    case "new_session_already_opened":
      return 409;
    default:
      return 400;
  }
}

function transferRequestFailureStatus(reason: string): number {
  switch (reason) {
    case "no_active_live":
      return 409;
    case "wrong_match":
    case "session_owner_mismatch":
      return 403;
    case "target_client_not_distinct":
      return 400;
    case "custody_pending":
    case "transfer_already_pending":
    case "invitation_unavailable":
    case "request_payload_mismatch":
      return 409;
    default:
      return 400;
  }
}

function transferCancelFailureStatus(reason: string): number {
  switch (reason) {
    case "transfer_not_found": return 404;
    case "session_owner_mismatch": return 403;
    case "transfer_not_pending":
    case "no_active_live":
    case "session_changed": return 409;
    default: return 400;
  }
}

function transferAcceptFailureStatus(reason: string): number {
  switch (reason) {
    case "transfer_not_found":
      return 404;
    case "transfer_not_pending":
    case "transfer_target_mismatch":
    case "no_active_live":
    case "session_changed":
    case "activity_since_request":
    case "recipient_device_mismatch":
      return 409;
    default:
      return 400;
  }
}

function projectStatus(session: ActiveLiveSession | null) {
  if (!session) return null;
  return {
    sessionId: session.sessionId,
    matchId: session.matchId,
    clientId: session.clientId,
    startedAt: session.startedAt,
    autoCloseAt: session.autoCloseAt ?? null,
  };
}

function projectTermination(session: {
  sessionId: string; matchId: string; clientId: string; startedAt: string; autoCloseAt?: string | null; endedAt: string;
  endedBy: string; termination: "owner" | "emergency" | "timeout"; reason: string | null;
}) {
  return {
    sessionId: session.sessionId,
    matchId: session.matchId,
    clientId: session.clientId,
    startedAt: session.startedAt,
    autoCloseAt: session.autoCloseAt ?? null,
    endedAt: session.endedAt,
    endedBy: session.endedBy,
    termination: session.termination,
    reason: session.reason,
  };
}

function acquireFailureStatus(reason: string): number {
  if (reason === "match_not_found") return 404;
  return 409;
}

function resumeFailureStatus(reason: string): number {
  if (reason === "session_owner_mismatch") return 403;
  return 409;
}

function terminationFailureStatus(reason: string): number {
  if (reason === "emergency_reason_required") return 400;
  if (reason === "session_owner_mismatch") return 403;
  return 409;
}
