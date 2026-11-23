import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  VisibilityOverrideClearSchema,
  VisibilityOverrideInputSchema,
  VisibilityOverrideResultSchema,
  VisibilityOverridesSchema,
  VisibilityScopeQuerySchema,
  type VisibilityOverrideClear,
  type VisibilityOverrideInput,
  type VisibilityScopeQuery,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { clearVisibilityOverride, listVisibilityOverrides, putVisibilityOverride } from "./visibility.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const errorResponses = { 400: ApiErrorSchema, 401: ApiErrorSchema, 403: ApiErrorSchema, 404: ApiErrorSchema, 409: ApiErrorSchema, 500: ApiErrorSchema, 503: ApiErrorSchema } as const;

export function registerVisibilityRoutes(app: FastifyInstance, pool: Pool, verifyAdminToken?: AdminTokenVerifier): void {
  const authenticate = async (request: FastifyRequest) => {
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };
  for (const prefix of ["/admin/v1", "/api/v1/admin"]) {
    app.get<{ Querystring: VisibilityScopeQuery }>(`${prefix}/visibility`, {
      schema: { querystring: VisibilityScopeQuerySchema, response: { 200: VisibilityOverridesSchema, ...errorResponses } },
      preHandler: authenticate,
    }, async (request) => listVisibilityOverrides(pool, request.query));

    app.put<{ Body: VisibilityOverrideInput }>(`${prefix}/visibility`, {
      schema: { body: VisibilityOverrideInputSchema, response: { 200: VisibilityOverrideResultSchema, ...errorResponses } },
      preHandler: authenticate,
    }, async (request) => ({ override: await putVisibilityOverride(pool, actors.get(request)!, request.body) }));

    app.delete<{ Body: VisibilityOverrideClear }>(`${prefix}/visibility`, {
      schema: { body: VisibilityOverrideClearSchema, response: { 200: { type: "object", required: ["cleared"], properties: { cleared: { type: "boolean" } }, additionalProperties: false }, ...errorResponses } },
      preHandler: authenticate,
    }, async (request) => ({ cleared: await clearVisibilityOverride(pool, actors.get(request)!, request.body) }));
  }
}
