import type { FastifyInstance } from "fastify";
import { DomainError } from "../platform/errors.js";

/** Registers the shared HTTP error and unmatched-route responses. */
export function registerHttpErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) {
      return reply.code(error.statusCode).send({ error: error.code });
    }
    if (typeof error === "object" && error !== null && "validation" in error && error.validation) {
      return reply.code(400).send({ error: "request_validation_failed" });
    }
    request.log.error({ err: error }, "Unhandled API error");
    return reply.code(500).send({ error: "internal_error" });
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "route_not_found" }));
}
