import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { RecognitionActionSchema, RecognitionCreateSchema, RecognitionEligibilityQuerySchema, RecognitionParamsSchema } from "@myteam/contracts";
import type { RecognitionCreateRequest, RecognitionEligibilityQuery } from "@myteam/contracts";
import { confirmedPlayerIds } from "./poll-eligibility.js";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";

type AwardRow = { id: string; kind: string; reference_kind: "match"|"period"; match_id: string|null; period_start: string|null; period_end: string|null; match_ids: string[]; match_scope_status: "captured"|"effective_date_unavailable"|"incomplete_dates"; status: "private"|"published"|"revoked"; source_kind: "admin_entry"; created_by: string; created_at: Date; updated_at: Date; published_at: Date|null; player_ids: string[] };
type Context = { kind: string; matchId: string|null; periodStart: string|null; periodEnd: string|null; matchIds: string[]; matchScopeStatus: "captured"|"effective_date_unavailable"|"incomplete_dates"; playerIds: string[] };
const actors = new WeakMap<FastifyRequest, AdminActor>();

export function normalizeRecognitionInput(input: RecognitionCreateRequest): Context {
  const kind = input.kind.trim();
  if (!kind) throw new DomainError(400, "recognition_type_required");
  const playerIds = [...new Set(input.playerIds.map((id) => id.toLowerCase()))];
  if (playerIds.length !== input.playerIds.length) throw new DomainError(400, "recognition_players_duplicated");
  if (input.matchId && (input.periodStart || input.periodEnd)) throw new DomainError(400, "recognition_reference_invalid");
  if (!input.matchId && (!input.periodStart || !input.periodEnd || input.periodStart > input.periodEnd)) throw new DomainError(400, "recognition_reference_invalid");
  const matchId = input.matchId?.toLowerCase() ?? null;
  return { kind, matchId, periodStart: input.periodStart ?? null, periodEnd: input.periodEnd ?? null,
    matchIds: matchId ? [matchId] : [], matchScopeStatus: matchId ? "captured" : "effective_date_unavailable", playerIds };
}
function serialize(row: AwardRow) {
  return { id: row.id, kind: row.kind, referenceKind: row.match_id ? "match" as const : "period" as const, matchId: row.match_id,
    periodStart: row.period_start, periodEnd: row.period_end, matchIds: row.match_ids, matchScopeStatus: row.match_scope_status, playerIds: row.player_ids,
    status: row.status, sourceKind: row.source_kind, createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() };
}
async function get(client: Pool|PoolClient, id: string, lock = false): Promise<AwardRow> {
  if (lock) await client.query("SELECT id FROM recognitions WHERE id=$1 FOR UPDATE", [id]);
  const { rows } = await client.query<AwardRow>(`SELECT r.*, r.period_start::text AS period_start, r.period_end::text AS period_end, COALESCE(array_agg(rp.player_id) FILTER (WHERE rp.player_id IS NOT NULL), '{}') AS player_ids
    FROM recognitions r LEFT JOIN recognition_players rp ON rp.recognition_id = r.id WHERE r.id=$1 GROUP BY r.id`, [id]);
  if (!rows[0]) throw new DomainError(404, "recognition_not_found");
  return rows[0];
}
async function insertAudit(client: PoolClient, id: string, op: string, before: unknown, after: unknown, actor: string, reason: string) {
  await client.query("INSERT INTO recognition_audit(id,recognition_id,operation,before_state,after_state,actor_subject,reason) VALUES($1,$2,$3,$4,$5,$6,$7)", [randomUUID(),id,op,before === null ? null : JSON.stringify(before),JSON.stringify(after),actor,reason.trim()]);
}
export async function capturePeriodMatches(client: PoolClient, start: string, end: string): Promise<{ matchIds: string[]; status: "captured" | "incomplete_dates" }> {
  const matches = await client.query<{ id: string }>(
    `SELECT id FROM matches
     WHERE archived_at IS NULL AND status = 'completed' AND played_on BETWEEN $1::date AND $2::date
     ORDER BY played_on, id FOR SHARE`,
    [start, end],
  );
  const unknown = await client.query(
    "SELECT 1 FROM matches WHERE archived_at IS NULL AND status = 'completed' AND played_on IS NULL LIMIT 1",
  );
  return { matchIds: matches.rows.map((row) => row.id), status: unknown.rowCount ? "incomplete_dates" : "captured" };
}

async function savePlayers(client: PoolClient, id: string, playerIds: string[]) {
  if (playerIds.length) {
    const { rowCount } = await client.query("SELECT id FROM players WHERE id = ANY($1::uuid[])", [playerIds]);
    if (rowCount !== playerIds.length) throw new DomainError(400, "recognition_player_not_found");
  }
  await client.query("DELETE FROM recognition_players WHERE recognition_id=$1", [id]);
  for (const playerId of playerIds) await client.query("INSERT INTO recognition_players(recognition_id,player_id) VALUES($1,$2)", [id,playerId]);
}
export function validateRecognitionReason(value: string) { const trimmed=value.trim(); if (!trimmed || trimmed.length>500) throw new DomainError(400,"recognition_reason_required"); return trimmed; }
const normalize = normalizeRecognitionInput;
const reason = validateRecognitionReason;

export function registerRecognitionRoutes(app: FastifyInstance, pool: Pool, verifyAdminToken?: AdminTokenVerifier): void {
  const admin = async (request: FastifyRequest) => {
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };
  app.get("/admin/v1/recognitions", { preHandler: admin }, async () => {
    const { rows } = await pool.query<AwardRow>(`SELECT r.*, r.period_start::text AS period_start, r.period_end::text AS period_end, COALESCE(array_agg(rp.player_id) FILTER (WHERE rp.player_id IS NOT NULL), '{}') AS player_ids
      FROM recognitions r LEFT JOIN recognition_players rp ON rp.recognition_id=r.id GROUP BY r.id ORDER BY r.created_at DESC,r.id`);
    return { recognitions: rows.map(serialize) };
  });
  app.get("/admin/v1/recognitions/:recognitionId", { schema:{params:RecognitionParamsSchema}, preHandler:admin }, async (request) => ({ recognition: serialize(await get(pool,(request.params as {recognitionId:string}).recognitionId)) }));
  app.post("/admin/v1/recognitions", { schema:{body:RecognitionCreateSchema}, preValidation: async (request) => rejectUnknown(request.body,["kind","matchId","periodStart","periodEnd","playerIds","reason"]), preHandler:admin }, async (request) => {
    const input=request.body as RecognitionCreateRequest; const ctx=normalize(input); const why=reason(input.reason); const id=randomUUID(); const client=await pool.connect();
    try { await client.query("BEGIN");
      if (ctx.matchId) { const {rowCount}=await client.query("SELECT id FROM matches WHERE id=$1",[ctx.matchId]); if(!rowCount) throw new DomainError(404,"match_not_found"); ctx.matchIds=[ctx.matchId]; }
      await client.query(`INSERT INTO recognitions(id,kind,reference_kind,match_id,period_start,period_end,match_ids,match_scope_status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,ctx.kind,ctx.matchId?"match":"period",ctx.matchId,ctx.periodStart,ctx.periodEnd,ctx.matchIds,ctx.matchScopeStatus,actors.get(request)!.subject]);
      await savePlayers(client,id,ctx.playerIds); const row=await get(client,id); await insertAudit(client,id,"created",null,serialize(row),actors.get(request)!.subject,why); await client.query("COMMIT"); return {recognition:serialize(row)};
    } catch(e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  });
  app.post("/admin/v1/recognitions/:recognitionId/publish", { schema:{params:RecognitionParamsSchema,body:RecognitionActionSchema}, preValidation:async(r)=>rejectUnknown(r.body,["reason"]), preHandler:admin }, async(request)=>transition(pool,request,"published","published"));
  app.post("/admin/v1/recognitions/:recognitionId/revoke", { schema:{params:RecognitionParamsSchema,body:RecognitionActionSchema}, preValidation:async(r)=>rejectUnknown(r.body,["reason"]), preHandler:admin }, async(request)=>transition(pool,request,"revoked","revoked"));
  app.put("/admin/v1/recognitions/:recognitionId", { schema:{params:RecognitionParamsSchema,body:RecognitionCreateSchema}, preValidation:async(r)=>rejectUnknown(r.body,["kind","matchId","periodStart","periodEnd","playerIds","reason"]), preHandler:admin }, async(request)=>{
    const id=(request.params as {recognitionId:string}).recognitionId; const input=request.body as RecognitionCreateRequest; const ctx=normalize(input); const why=reason(input.reason); const client=await pool.connect();
    try { await client.query("BEGIN"); const before=await get(client,id,true); if(before.status==="revoked") throw new DomainError(409,"recognition_revoked");
      if(before.status==="published" && ctx.playerIds.length === 0) throw new DomainError(409,"recognition_winners_required");
      if(ctx.matchId){const {rowCount}=await client.query("SELECT id FROM matches WHERE id=$1",[ctx.matchId]);if(!rowCount)throw new DomainError(404,"match_not_found");ctx.matchIds=[ctx.matchId];}
      else if (before.status === "published") {
        if (before.reference_kind === "period" &&
            String(before.period_start) === ctx.periodStart && String(before.period_end) === ctx.periodEnd) {
          ctx.matchIds = before.match_ids;
          ctx.matchScopeStatus = before.match_scope_status;
        } else {
          const scope = await capturePeriodMatches(client, ctx.periodStart!, ctx.periodEnd!);
          ctx.matchIds = scope.matchIds;
          ctx.matchScopeStatus = scope.status;
        }
      }
      await client.query(`UPDATE recognitions SET kind=$2,reference_kind=$3,match_id=$4,period_start=$5,period_end=$6,match_ids=$7,match_scope_status=$8,updated_at=now() WHERE id=$1`,[id,ctx.kind,ctx.matchId?"match":"period",ctx.matchId,ctx.periodStart,ctx.periodEnd,ctx.matchIds,ctx.matchScopeStatus]);
      await savePlayers(client,id,ctx.playerIds); const after=await get(client,id); await insertAudit(client,id,"corrected",serialize(before),serialize(after),actors.get(request)!.subject,why); await client.query("COMMIT");return {recognition:serialize(after)};
    } catch(e){await client.query("ROLLBACK");throw e;} finally{client.release();}
  });
  app.get("/admin/v1/recognitions/:recognitionId/audit", {schema:{params:RecognitionParamsSchema},preHandler:admin},async(request)=>{
    const id=(request.params as {recognitionId:string}).recognitionId; await get(pool,id);
    const {rows}=await pool.query("SELECT id,operation,before_state AS \"before\",after_state AS \"after\",actor_subject AS \"actor\",reason,created_at AS \"createdAt\" FROM recognition_audit WHERE recognition_id=$1 ORDER BY created_at,id",[id]);return {events:rows};
  });
  app.get("/admin/v1/recognitions/eligibility",{schema:{querystring:RecognitionEligibilityQuerySchema},preHandler:admin},async(request)=>{
    const query = request.query as RecognitionEligibilityQuery;
    const hasMatch = query.matchId !== undefined;
    const hasPeriod = query.periodStart !== undefined || query.periodEnd !== undefined;
    if (hasMatch && hasPeriod) throw new DomainError(400, "recognition_reference_invalid");
    if (!hasMatch && !(query.periodStart && query.periodEnd)) throw new DomainError(400, "recognition_reference_invalid");
    if (query.periodStart && query.periodEnd && query.periodStart > query.periodEnd) throw new DomainError(400, "recognition_reference_invalid");

    let consideredMatchIds: string[];
    if (query.matchId) {
      const { rowCount } = await pool.query("SELECT id FROM matches WHERE id = $1 AND archived_at IS NULL", [query.matchId]);
      if (!rowCount) throw new DomainError(404, "match_not_found");
      consideredMatchIds = [query.matchId];
    } else {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM matches
         WHERE archived_at IS NULL AND status = 'completed' AND played_on BETWEEN $1::date AND $2::date
         ORDER BY played_on, id`,
        [query.periodStart, query.periodEnd],
      );
      consideredMatchIds = rows.map((row) => row.id);
    }

    // A3/D5: suggestions come from real participation evidence, never from the
    // lineup "present" flag and never from an invented presence.
    const playerIds = consideredMatchIds.length === 0
      ? new Set<string>()
      : await confirmedPlayerIds(pool, consideredMatchIds);

    const sportStart = consideredMatchIds.length === 0
      ? { rows: [] as Array<{ id: string; started: boolean }> }
      : await pool.query<{ id: string; started: boolean }>(
        `SELECT m.id, EXISTS (SELECT 1 FROM match_sport_clock c WHERE c.match_id = m.id) AS started
         FROM matches m WHERE m.id = ANY($1::uuid[]) AND m.archived_at IS NULL ORDER BY m.id`,
        [consideredMatchIds],
      );
    const matchesWithParticipation = sportStart.rows.filter((row) => row.started).map((row) => row.id);
    const missingParticipationMatchIds = sportStart.rows.filter((row) => !row.started).map((row) => row.id);

    const named = playerIds.size === 0
      ? { rows: [] as Array<{ id: string; display_name: string }> }
      : await pool.query<{ id: string; display_name: string }>(
        `SELECT id, display_name FROM players WHERE id = ANY($1::uuid[]) ORDER BY display_name, id`,
        [[...playerIds]],
      );

    const coverage = consideredMatchIds.length === 0
      ? "not_available" as const
      : missingParticipationMatchIds.length === 0 ? "complete" as const : "partial" as const;
    return {
      players: named.rows.map((row) => ({ id: row.id, displayName: row.display_name })),
      coverage,
      warning: coverage === "complete" ? null : "participation_data_incomplete" as const,
      consideredMatchIds,
      matchesWithParticipation,
      missingParticipationMatchIds,
    };
  });
  app.get("/public/v1/recognitions",async()=>{
    const {rows}=await pool.query<AwardRow>(`SELECT r.*, r.period_start::text AS period_start, r.period_end::text AS period_end, COALESCE(array_agg(rp.player_id) FILTER(WHERE rp.player_id IS NOT NULL),'{}') AS player_ids
      FROM recognitions r LEFT JOIN recognition_players rp ON rp.recognition_id=r.id
      WHERE r.status='published' AND EXISTS (SELECT 1 FROM team_profile tp WHERE tp.id=1 AND tp.published_at IS NOT NULL)
      GROUP BY r.id ORDER BY COALESCE(r.period_end, (SELECT played_on FROM matches m WHERE m.id = r.match_id)) DESC NULLS LAST,r.id`);
    return {recognitions:rows.map(row=>({id:row.id,kind:row.kind,referenceKind:row.match_id?"match":"period",matchId:row.match_id,periodStart:row.period_start,periodEnd:row.period_end,playerIds:row.player_ids,publishedAt:new Date(row.published_at!).toISOString()}))};
  });
}
async function transition(pool:Pool,request:FastifyRequest,status:"published"|"revoked",op:"published"|"revoked"){
  const id=(request.params as {recognitionId:string}).recognitionId;const why=reason((request.body as {reason:string}).reason);const client=await pool.connect();
  try{await client.query("BEGIN");const before=await get(client,id,true);if(before.status==="revoked")throw new DomainError(409,"recognition_revoked");if(status==="published"&&before.status==="published")throw new DomainError(409,"recognition_already_published");
    if(status==="published"&&before.player_ids.length===0)throw new DomainError(409,"recognition_winners_required");
    if (status === "published" && before.reference_kind === "period") {
      const scope = await capturePeriodMatches(client, before.period_start!, before.period_end!);
      await client.query("UPDATE recognitions SET match_ids=$2, match_scope_status=$3 WHERE id=$1", [id, scope.matchIds, scope.status]);
    }
    await client.query(
      `UPDATE recognitions
       SET status = $2,
           published_at = CASE WHEN $3 THEN COALESCE(published_at, now()) ELSE published_at END,
           updated_at = now()
       WHERE id = $1`,
      [id, status, status === "published"],
    );
    const after = await get(client, id);
    await insertAudit(client, id, op, serialize(before), serialize(after), actors.get(request)!.subject, why);
    await client.query("COMMIT");
    return { recognition: serialize(after) };
  }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
}
function rejectUnknown(body:unknown,allowed:string[]){if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(k=>!allowed.includes(k)))throw new DomainError(400,"request_validation_failed");}
