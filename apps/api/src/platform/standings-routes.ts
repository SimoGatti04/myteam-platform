import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { PublicStandingSchema, StandingParamsSchema, StandingPublishBodySchema, StandingSnapshotInputSchema, type StandingSnapshotInput } from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { getAdminStandings, getPublishedStandings, publishStandings, saveStandings } from "./standings.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
type Params = { seasonId: string; competitionId: string };
type PublishBody = { revision: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function params(request: FastifyRequest): Params {
  const p = request.params as Record<string, unknown>;
  if (!p || !uuid.test(String(p.seasonId)) || !uuid.test(String(p.competitionId)) || Object.keys(p).length !== 2) {
    throw new DomainError(400, "request_validation_failed");
  }
  return p as Params;
}

export function registerStandingsRoutes(app: FastifyInstance, pool: Pool, verifyAdminToken?: AdminTokenVerifier): void {
  const admin = async (request: FastifyRequest) => {
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };
  const paramSchema = { params: StandingParamsSchema };
  app.get("/admin/v1/seasons/:seasonId/competitions/:competitionId/standings", { schema: paramSchema, preHandler: admin }, async (request) => {
    const { seasonId, competitionId } = params(request);
    return { standing: await getAdminStandings(pool, seasonId, competitionId) };
  });
  app.put("/admin/v1/seasons/:seasonId/competitions/:competitionId/standings", {
    schema: { ...paramSchema, body: StandingSnapshotInputSchema }, preValidation: async (request) => rejectUnknownBody(request.body, ["expectedRevision", "sourceReference", "observedAt", "classification", "rows"]), preHandler: admin,
  }, async (request) => {
    const { seasonId, competitionId } = params(request);
    return { standing: await saveStandings(pool, actors.get(request)!, seasonId, competitionId, request.body as StandingSnapshotInput) };
  });
  app.post("/admin/v1/seasons/:seasonId/competitions/:competitionId/standings/publish", {
    schema: { ...paramSchema, body: StandingPublishBodySchema }, preValidation: async (request) => rejectUnknownBody(request.body, ["revision"]), preHandler: admin,
  }, async (request) => {
    const { seasonId, competitionId } = params(request);
    return { standing: await publishStandings(pool, actors.get(request)!, seasonId, competitionId, (request.body as PublishBody).revision) };
  });
  app.get("/public/v1/seasons/:seasonId/competitions/:competitionId/standings", { schema: { ...paramSchema, response: {
      200: { type: "object", properties: { standing: PublicStandingSchema }, required: ["standing"], additionalProperties: false },
      404: { type: "object", properties: { error: { type: "string" } }, required: ["error"], additionalProperties: false },
    } } }, async (request, reply) => {
    const { seasonId, competitionId } = params(request);
    const standing = await getPublishedStandings(pool, seasonId, competitionId);
    if (!standing) return reply.code(404).send({ error: "standing_not_found" });
    return { standing };
  });
  app.get("/public/v1/standings/positions", async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    const keys = Object.keys(q ?? {});
    const scope = q?.scope;
    if (!q || !uuid.test(String(q.seasonId)) || !uuid.test(String(q.competitionId)) ||
      !["home", "stats"].includes(String(scope)) || keys.some((key) => !["seasonId", "competitionId", "scope", "opponentId"].includes(key)) ||
      (q.opponentId !== undefined && !uuid.test(String(q.opponentId)))) throw new DomainError(400, "request_validation_failed");
    if ((scope === "home" && !q.opponentId) || (scope === "stats" && q.opponentId !== undefined)) throw new DomainError(400, "standing_position_scope_invalid");
    const standing = await getPublishedStandings(pool, String(q.seasonId), String(q.competitionId));
    if (!standing) return reply.code(404).send({ error: "standing_not_found" });
    const rows = standing.rows.filter((row) => row.isOurTeam || (scope === "home" && row.opponentId === q.opponentId));
    if (scope === "home" && rows.length !== 2) return reply.code(404).send({ error: "standing_position_not_found" });
    return { seasonId: standing.seasonId, competitionId: standing.competitionId, rows };
  });
}

function rejectUnknownBody(body: unknown, allowed: string[]): void {
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))) throw new DomainError(400, "request_validation_failed");
}
