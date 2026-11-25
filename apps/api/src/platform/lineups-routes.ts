import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  LineupEligibilitySchema,
  LineupMatchParamsSchema,
  LineupPeriodQuerySchema,
  MatchLineupReplaceRequestSchema,
  MatchLineupInitializeResultSchema,
  MatchLineupPatchRequestSchema,
  MatchLineupSchema,
} from "@myteam/contracts";
import type {
  LineupMatchParams,
  LineupPeriodQuery,
  MatchLineupReplaceRequest,
  MatchLineupPatchRequest,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { readLiveWriteProof } from "./live-write-proof.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import {
  getMatchLineup,
  getPlayerOfMonthLineupEligibility,
  getPotmLineupEligibility,
  replaceMatchLineup,
  initializeMatchLineup,
  patchMatchLineup,
} from "./lineups.js";

/**
 * Admin-only routes for the persisted match lineup ("distinta").
 *
 * This plugin is deliberately separate from platform/routes.ts so the L1/L2
 * slice can be installed without editing the Core P1/R3-owned files. The
 * install hook is registerLineupsRoutes(app, pool, verifyAdminToken), to be
 * called from createApp only after the shared-file merge gate is resolved.
 *
 * A lineup is a selection, not participation: these routes never expose or
 * derive appearances, minutes or other playing-time facts.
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

const nullableLineupSchema = { anyOf: [MatchLineupSchema, { type: "null" }] } as const;
const replaceBodyKeys: ReadonlySet<string> = new Set(["expectedRevision", "playerIds", "reason"]);
const patchBodyKeys: ReadonlySet<string> = new Set(["expectedRevision", "changes", "addPlayers", "addExtras", "reason"]);

/**
 * Fastify's default Ajv configuration can strip unknown body properties before
 * the handler runs. Inspection must therefore happen in preValidation: a
 * client must never be able to inject provenance or actor fields, even if the
 * schema would otherwise ignore them.
 */
function rejectClientControlledProvenance(body: unknown): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  for (const key of Object.keys(body)) {
    if (!replaceBodyKeys.has(key)) {
      throw new DomainError(400, "lineup_provenance_not_client_controlled");
    }
  }
}

function rejectUnexpectedBodyKeys(body: unknown, allowed: ReadonlySet<string>): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new DomainError(400, "lineup_provenance_not_client_controlled");
}

async function getAdminMatchLineup(pool: Pool, matchId: string) {
  const lineup = await getMatchLineup(pool, matchId);
  if (lineup) return lineup;
  const match = await pool.query("SELECT 1 FROM matches WHERE id = $1", [matchId]);
  if (match.rowCount === 0) throw new DomainError(404, "match_not_found");
  return null;
}

export function registerLineupsRoutes(
  app: FastifyInstance,
  pool: Pool,
  verifyAdminToken?: AdminTokenVerifier,
): void {
  const actors = new WeakMap<FastifyRequest, AdminActor>();

  const requireActor = (request: FastifyRequest): AdminActor => {
    const actor = actors.get(request);
    if (!actor) throw new DomainError(401, "authentication_required");
    return actor;
  };

  app.register(
    async (admin) => {
      admin.addHook("preHandler", async (request: FastifyRequest) => {
        if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
        actors.set(request, await verifyAdminToken(request.headers.authorization));
      });

      admin.get<{ Params: LineupMatchParams }>(
        "/matches/:matchId/lineup",
        {
          schema: {
            params: LineupMatchParamsSchema,
            response: { 200: nullableLineupSchema, ...errorResponses },
          },
        },
        async (request) => getAdminMatchLineup(pool, request.params.matchId),
      );

      admin.post<{ Params: LineupMatchParams }>(
        "/matches/:matchId/lineup/initialize",
        {
          schema: {
            params: LineupMatchParamsSchema,
            response: { 200: MatchLineupInitializeResultSchema, ...errorResponses },
          },
        },
        async (request) => {
          const actor = requireActor(request);
          return initializeMatchLineup(pool, {
            matchId: request.params.matchId,
            actor,
            liveProof: readLiveWriteProof(request.headers, actor.subject, request.params.matchId),
          });
        },
      );

      admin.put<{ Params: LineupMatchParams; Body: MatchLineupReplaceRequest }>(
        "/matches/:matchId/lineup",
        {
          schema: {
            params: LineupMatchParamsSchema,
            body: MatchLineupReplaceRequestSchema,
            response: { 200: MatchLineupSchema, ...errorResponses },
          },
          preValidation: async (request) => rejectClientControlledProvenance(request.body),
        },
        async (request) =>
          replaceMatchLineup(pool, {
            matchId: request.params.matchId,
            expectedRevision: request.body.expectedRevision,
            playerIds: request.body.playerIds,
            actor: requireActor(request),
            // Provenance is decided by the trusted server path, never by the
            // request body or a client-supplied header.
            sourceKind: "admin_entry",
            reason: request.body.reason ?? null,
            liveProof: readLiveWriteProof(request.headers, requireActor(request).subject, request.params.matchId),
          }),
      );

      admin.patch<{ Params: LineupMatchParams; Body: MatchLineupPatchRequest }>(
        "/matches/:matchId/lineup",
        {
          schema: {
            params: LineupMatchParamsSchema,
            body: MatchLineupPatchRequestSchema,
            response: { 200: MatchLineupSchema, ...errorResponses },
          },
          preValidation: async (request) => rejectUnexpectedBodyKeys(request.body, patchBodyKeys),
        },
        async (request) => {
          const actor = requireActor(request);
          return patchMatchLineup(pool, {
            matchId: request.params.matchId,
            expectedRevision: request.body.expectedRevision,
            changes: request.body.changes,
            addPlayers: request.body.addPlayers,
            addExtras: request.body.addExtras,
            actor,
            reason: request.body.reason ?? null,
            liveProof: readLiveWriteProof(request.headers, actor.subject, request.params.matchId),
          });
        },
      );

      admin.get<{ Params: LineupMatchParams }>(
        "/matches/:matchId/potm-eligibility",
        {
          schema: {
            params: LineupMatchParamsSchema,
            response: { 200: LineupEligibilitySchema, ...errorResponses },
          },
        },
        async (request) => getPotmLineupEligibility(pool, request.params.matchId),
      );

      admin.get<{ Querystring: LineupPeriodQuery }>(
        "/player-of-the-month/eligibility",
        {
          schema: {
            querystring: LineupPeriodQuerySchema,
            response: { 200: LineupEligibilitySchema, ...errorResponses },
          },
        },
        async (request) =>
          getPlayerOfMonthLineupEligibility(
            pool,
            request.query.periodStart,
            request.query.periodEnd,
          ),
      );
    },
    { prefix: "/api/v1/admin" },
  );
}
