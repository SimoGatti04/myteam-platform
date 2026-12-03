import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ApiErrorSchema,
  LiveTimeoutPolicySchema,
  LiveTimeoutPolicyUpdateSchema,
  type LiveTimeoutPolicyUpdate,
} from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";
import { readLiveTimeoutPolicy, updateLiveTimeoutPolicy } from "./live-timeout-policy.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const errors = { 400: ApiErrorSchema, 401: ApiErrorSchema, 403: ApiErrorSchema, 409: ApiErrorSchema, 500: ApiErrorSchema, 503: ApiErrorSchema };

export function registerLiveTimeoutPolicyRoutes(app: FastifyInstance, pool: Pool, verifyAdminToken?: AdminTokenVerifier): void {
  const authenticate = async (request: FastifyRequest) => {
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };

  app.get("/api/v1/admin/live/timeout-policy", {
    preHandler: authenticate,
    schema: { response: { 200: LiveTimeoutPolicySchema, ...errors } },
  }, async () => readLiveTimeoutPolicy(pool));

  app.put<{ Body: LiveTimeoutPolicyUpdate }>("/api/v1/admin/live/timeout-policy", {
    preHandler: authenticate,
    schema: { body: LiveTimeoutPolicyUpdateSchema, response: { 200: LiveTimeoutPolicySchema, ...errors } },
  }, async (request) => updateLiveTimeoutPolicy(pool, actors.get(request)!, request.body));
}
