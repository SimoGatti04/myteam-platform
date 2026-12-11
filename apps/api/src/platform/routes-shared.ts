import type { FastifyRequest } from "fastify";
import { ApiErrorSchema } from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./auth.js";

declare module "fastify" {
  interface FastifyRequest {
    adminActor: AdminActor | null;
  }
}

export const errorResponses = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  404: ApiErrorSchema,
  409: ApiErrorSchema,
  422: ApiErrorSchema,
  500: ApiErrorSchema,
  503: ApiErrorSchema,
};

export function requireActor(request: FastifyRequest): AdminActor {
  if (!request.adminActor) throw new DomainError(401, "authentication_required");
  return request.adminActor;
}
