import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  CompetitionImportRequestSchema,
  ProviderBindingDetachRequestSchema,
  ProviderBindingPutRequestSchema,
  ProviderConflictResolveRequestSchema,
  ProviderDiscoveryRequestSchema,
  ProviderSnapshotRequestSchema,
  ProviderSyncNowRequestSchema,
  ProviderMatchDetailsSchema,
  type CompetitionImportRequest,
  type ProviderBindingDetachRequest,
  type ProviderBindingPutRequest,
  type ProviderConflictResolveRequest,
  type ProviderSyncNowRequest,
} from "@myteam/contracts";
import { DomainError } from "../errors.js";
import type { AdminActor, AdminTokenVerifier } from "../auth.js";
import type { CsiMobileCampaignPolicy } from "../csi-mobile-campaign.js";
import { ProviderService, type ProviderRegistryPort } from "./provider-service.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function rejectUnknownBody(body: unknown, allowed: string[]): void {
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))) throw new DomainError(400, "request_validation_failed");
}

function param(request: FastifyRequest, name: string): string {
  const raw = (request.params as Record<string, unknown>)[name];
  if (typeof raw !== "string" || !raw.trim()) throw new DomainError(400, "request_validation_failed");
  return raw;
}

function uuidParam(request: FastifyRequest, name: string): string {
  const value = param(request, name);
  if (!uuid.test(value)) throw new DomainError(400, "request_validation_failed");
  return value;
}

export interface ProviderRoutesOptions {
  readonly pool: Pool;
  readonly registry: ProviderRegistryPort;
  readonly networkEnabled: boolean;
  readonly offlineProviderIds: readonly string[];
  readonly csiMobileCampaignPolicy?: CsiMobileCampaignPolicy;
  readonly csiMobileCooldownSeconds?: number;
  readonly verifyAdminToken?: AdminTokenVerifier;
  /** Lets the process wiring reuse the same service for scheduled runs. */
  readonly onService?: (service: ProviderService) => void;
}

export function registerProviderRoutes(app: FastifyInstance, options: ProviderRoutesOptions): void {
  const service = new ProviderService(options.pool, options.registry, {
    networkEnabled: options.networkEnabled,
    offlineProviderIds: new Set(options.offlineProviderIds),
    ...(options.csiMobileCampaignPolicy === undefined ? {} : { csiMobileCampaignPolicy: options.csiMobileCampaignPolicy }),
    ...(options.csiMobileCooldownSeconds === undefined ? {} : { csiMobileCooldownSeconds: options.csiMobileCooldownSeconds }),
  });
  options.onService?.(service);
  const admin = async (request: FastifyRequest) => {
    if (!options.verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await options.verifyAdminToken(request.headers.authorization));
  };
  const actor = (request: FastifyRequest): AdminActor => actors.get(request)!;

  for (const prefix of ["/admin/v1", "/api/v1/admin"]) {
    app.get(`${prefix}/integrations/providers`, { preHandler: admin }, async () => ({
      providers: service.listProviders(),
    }));

    app.get(`${prefix}/matches/:matchId/provider-details`, {
      schema: {
        params: { type: "object", required: ["matchId"], properties: { matchId: { type: "string", format: "uuid" } } },
        response: { 200: ProviderMatchDetailsSchema },
      },
      preHandler: admin,
    }, async (request) => service.getAdminMatchDetails(uuidParam(request, "matchId")));

    app.post(`${prefix}/matches/:matchId/provider-refresh`, {
      schema: {
        params: { type: "object", required: ["matchId"], properties: { matchId: { type: "string", format: "uuid" } } },
        response: { 200: ProviderMatchDetailsSchema },
      },
      preHandler: admin,
    }, async (request) => service.refreshMatchDetails(uuidParam(request, "matchId"), actor(request)));

    app.post(`${prefix}/integrations/providers/:providerId/discover`, {
      schema: { body: ProviderDiscoveryRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, ["parentRef", "cursor", "requestId"]),
      preHandler: admin,
    }, async (request) => {
      const providerId = param(request, "providerId");
      return { page: await service.discover(providerId, request.body as { parentRef?: string; cursor?: string; requestId: string }, actor(request).subject) };
    });

    app.post(`${prefix}/integrations/providers/:providerId/snapshots`, {
      schema: { body: ProviderSnapshotRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, ["scopeRef", "requestId"]),
      preHandler: admin,
    }, async (request, reply) => {
      const providerId = param(request, "providerId");
      const body = request.body as { scopeRef: string; requestId: string };
      return reply.code(201).send(await service.createSnapshot(providerId, body, actor(request).subject));
    });

    app.post(`${prefix}/competitions/import`, {
      schema: { body: CompetitionImportRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, [
        "providerId", "sourceRef", "snapshotId", "seasonId", "ourParticipantRef",
        "confirmedSchedule", "opponentMappings", "competitionMetadata", "timeZone", "requestId",
      ]),
      preHandler: admin,
    }, async (request, reply) => {
      const result = await service.importCompetition(actor(request), request.body as CompetitionImportRequest);
      return reply.code(201).send(result);
    });

    app.get(`${prefix}/competitions/:competitionId/provider-binding`, { preHandler: admin }, async (request) => {
      const competitionId = uuidParam(request, "competitionId");
      const includeHistory = (request.query as Record<string, unknown> | undefined)?.includeHistory === "1";
      return service.getBinding(competitionId, includeHistory);
    });

    app.put(`${prefix}/competitions/:competitionId/provider-binding`, {
      schema: { body: ProviderBindingPutRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, [
        "providerId", "sourceRef", "ourExternalParticipantRef", "requestId", "expectedRevision", "timeZone",
      ]),
      preHandler: admin,
    }, async (request) => {
      const competitionId = uuidParam(request, "competitionId");
      return { binding: await service.putBinding(actor(request), competitionId, request.body as ProviderBindingPutRequest) };
    });

    app.post(`${prefix}/competitions/:competitionId/provider-binding/detach`, {
      schema: { body: ProviderBindingDetachRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, ["reason", "requestId", "expectedRevision"]),
      preHandler: admin,
    }, async (request) => {
      const competitionId = uuidParam(request, "competitionId");
      return service.detachBinding(actor(request), competitionId, request.body as ProviderBindingDetachRequest);
    });

    app.post(`${prefix}/competitions/:competitionId/sync-now`, {
      schema: { body: ProviderSyncNowRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, ["requestId"]),
      preHandler: admin,
    }, async (request, reply) => {
      const competitionId = uuidParam(request, "competitionId");
      const run = await service.syncNow(actor(request), competitionId, request.body as ProviderSyncNowRequest);
      return reply.code(202).send({ runId: run.runId, state: run.state, run });
    });

    app.get(`${prefix}/integrations/provider-sync-runs/:runId`, { preHandler: admin }, async (request) => {
      const runId = uuidParam(request, "runId");
      return { run: await service.getSyncRun(runId) };
    });

    app.get(`${prefix}/integrations/provider-conflicts`, { preHandler: admin }, async (request, reply) => {
      const competitionId = (request.query as Record<string, unknown> | undefined)?.competitionId;
      if (typeof competitionId !== "string" || !uuid.test(competitionId)) {
        return reply.code(400).send({ error: "request_validation_failed" });
      }
      return { conflicts: await service.listConflicts(competitionId) };
    });

    app.post(`${prefix}/integrations/provider-conflicts/:conflictId/resolve`, {
      schema: { body: ProviderConflictResolveRequestSchema },
      preValidation: async (request) => rejectUnknownBody(request.body, ["expectedRevision", "resolution", "reason", "requestId"]),
      preHandler: admin,
    }, async (request) => {
      const conflictId = uuidParam(request, "conflictId");
      return { conflict: await service.resolveConflict(actor(request), conflictId, request.body as ProviderConflictResolveRequest) };
    });
  }
}
