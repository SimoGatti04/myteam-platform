import type { FastifyInstance } from "fastify";
import {
  HealthResponseSchema,
  ReadyOkResponseSchema,
  ReadyUnavailableResponseSchema,
} from "@myteam/contracts";
import type { Pool } from "pg";
import { checkDatabaseReadiness } from "../persistence/readiness.js";

/** Registers public liveness and dependency-readiness probes. */
export function registerStatusRoutes(
  app: FastifyInstance,
  pool?: Pool,
  readinessTimeoutMs?: number,
): void {
  app.get(
    "/health",
    {
      schema: {
        response: { 200: HealthResponseSchema },
      },
    },
    async () => ({
      status: "ok" as const,
      service: "myteam-platform-api" as const,
      apiVersion: "v1" as const,
    }),
  );

  app.get(
    "/ready",
    {
      schema: {
        response: {
          200: ReadyOkResponseSchema,
          503: ReadyUnavailableResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      const result = await checkDatabaseReadiness(pool, {
        timeoutMs: readinessTimeoutMs,
      });

      if (!result.ok) {
        return reply.code(503).send({
          status: "not_ready" as const,
          service: "myteam-platform-api" as const,
          apiVersion: "v1" as const,
          error: "service_unavailable" as const,
        });
      }

      return reply.code(200).send({
        status: "ready" as const,
        service: "myteam-platform-api" as const,
        apiVersion: "v1" as const,
        database: "connected" as const,
      });
    },
  );
}
