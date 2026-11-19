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
  TerminatedLiveSessionSchema,
  type LiveSessionAcquireRequest,
  type LiveSessionCloseRequest,
  type LiveSessionEmergencyTerminateRequest,
  type LiveSessionResumeRequest,
} from "@myteam/contracts";
import { LiveSessionOwnershipService, type LiveSessionOwnershipPort } from "../application/live-session-ownership-service.js";
import {
  authorizeLiveMutation,
  type ActiveLiveSession,
  type LiveSessionOwnership,
} from "../domain/live-session-ownership.js";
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
const emergencyBodyKeys = new Set(["reason"]);

const actors = new WeakMap<FastifyRequest, AdminActor>();

export interface LiveSessionRouteDependencies {
  ownership: LiveSessionOwnershipPort;
  verifyAdminToken?: AdminTokenVerifier;
  /**
   * D4/W9 gate: acquisition stays off unless the deployment explicitly enables
   * it. Status and emergency termination remain available.
   */
  acquireEnabled?: boolean;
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
      const result = await service.terminate({
        kind: "emergency",
        actorSubject: actor.subject,
        reason: request.body.reason,
        authorizedAdmin: true,
        endedAt: new Date().toISOString(),
      });
      if (!result.accepted) throw new DomainError(terminationFailureStatus(result.reason), result.reason);
      return projectTermination(result.value);
    },
  );
}

/** Strict pre-Ajv guard: unknown or privilege-bearing fields must never be stripped silently. */
function rejectUnknownBody(body: unknown, allowed: ReadonlySet<string>): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new DomainError(400, "request_validation_failed");
}

function projectStatus(session: ActiveLiveSession | null) {
  if (!session) return null;
  return {
    sessionId: session.sessionId,
    matchId: session.matchId,
    clientId: session.clientId,
    startedAt: session.startedAt,
  };
}

function projectTermination(session: {
  sessionId: string; matchId: string; clientId: string; startedAt: string; endedAt: string;
  endedBy: string; termination: "owner" | "emergency"; reason: string | null;
}) {
  return {
    sessionId: session.sessionId,
    matchId: session.matchId,
    clientId: session.clientId,
    startedAt: session.startedAt,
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
