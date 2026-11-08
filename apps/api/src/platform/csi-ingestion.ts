import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { CsiApplyRequestSchema, CsiOverrideRequestSchema, CsiPreviewRequestSchema, type CsiSnapshot } from "@myteam/contracts";
import type { AdminActor, AdminTokenVerifier } from "./auth.js";
import { DomainError } from "./errors.js";

const actors = new WeakMap<FastifyRequest, AdminActor>();
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function csiObservedAtIsPlausible(observedAt: string, now = Date.now()): boolean {
  const timestamp = Date.parse(observedAt);
  return Number.isFinite(timestamp) && timestamp <= now + MAX_FUTURE_SKEW_MS && timestamp >= now - MAX_SNAPSHOT_AGE_MS;
}
type Plan = { teams: Array<{ externalId: string; localId: string | null; action: "matched" | "create" | "ambiguous"; reasons: string[] }>; matches: Array<{ externalId: string; localId: string | null; action: "create" | "review"; reasons: string[] }>; standings: { action: "create" | "review" | "skip"; reasons: string[] } };
const rank = (source: "ios" | "external_unofficial" | "external_official" | "admin_correction") => ({ ios: 1, external_unofficial: 2, external_official: 3, admin_correction: 4 })[source];
export function csiMayReplace(current: "ios" | "external_unofficial" | "external_official" | "admin_correction" | null, incoming: "external_unofficial" | "external_official", currentObservedAt?: string | null, incomingObservedAt?: string): boolean {
  if (current === null || rank(incoming) > rank(current)) return true;
  return rank(incoming) === rank(current) && Boolean(incomingObservedAt && (!currentObservedAt || Date.parse(incomingObservedAt) > Date.parse(currentObservedAt)));
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function digest(value: unknown): string { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }

async function buildPlan(client: Pool | PoolClient, snapshot: CsiSnapshot): Promise<Plan> {
  const teams: Plan["teams"] = [];
  for (const team of snapshot.teams) {
    const alias = await client.query<{ local_id: string }>("SELECT local_id FROM csi_external_ids WHERE entity_type='opponent' AND season_id=$1 AND competition_id=$2 AND external_id=$3", [snapshot.seasonId, snapshot.competitionId, team.externalId]);
    if (alias.rows[0]) { teams.push({ externalId: team.externalId, localId: alias.rows[0].local_id, action: "matched", reasons: ["provider_identity_bound"] }); continue; }
    const names = await client.query<{ id: string; name: string }>("SELECT id,name FROM opponents WHERE lower(btrim(name))=lower(btrim($1)) ORDER BY id", [team.name]);
    if (names.rowCount === 1) teams.push({ externalId: team.externalId, localId: names.rows[0]!.id, action: "matched", reasons: ["unique_exact_name"] });
    else if ((names.rowCount ?? 0) > 1) teams.push({ externalId: team.externalId, localId: null, action: "ambiguous", reasons: ["duplicate_local_name_requires_admin_binding"] });
    else teams.push({ externalId: team.externalId, localId: null, action: "create", reasons: ["no_existing_opponent"] });
  }
  const teamMap = new Map(snapshot.teams.map((t) => [t.externalId, teams.find((p) => p.externalId === t.externalId)!]));
  const matches: Plan["matches"] = [];
  for (const match of snapshot.matches) {
    const alias = await client.query<{ local_id: string }>("SELECT local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id=$3", [snapshot.seasonId, snapshot.competitionId, match.externalId]);
    const team = teamMap.get(match.opponentExternalId);
    if (match.calendarStatus === "unmarked" || match.calendarStatus === "unknown") matches.push({ externalId: match.externalId, localId: null, action: "review", reasons: ["calendar_authority_unknown"] });
    else if (alias.rows[0]) matches.push({ externalId: match.externalId, localId: alias.rows[0].local_id, action: "review", reasons: ["existing_match_update_requires_field_authority_review"] });
    else if (!team || team.action === "ambiguous") matches.push({ externalId: match.externalId, localId: null, action: "review", reasons: ["opponent_unresolved"] });
    else if (!team.localId) matches.push({ externalId: match.externalId, localId: null, action: "create", reasons: ["stable_provider_match_identity_new"] });
    else {
      const possibleDuplicate = await client.query("SELECT 1 FROM matches WHERE season_id=$1 AND competition_id=$2 AND opponent_id=$3 AND scheduled_at IS NOT DISTINCT FROM $4 LIMIT 1", [snapshot.seasonId, snapshot.competitionId, team.localId, match.scheduledAt]);
      if (possibleDuplicate.rowCount) matches.push({ externalId: match.externalId, localId: null, action: "review", reasons: ["possible_existing_match_requires_admin_review"] });
      else matches.push({ externalId: match.externalId, localId: null, action: "create", reasons: ["stable_provider_match_identity_new"] });
    }
  }
  const existingStanding = await client.query("SELECT 1 FROM competition_standings WHERE season_id=$1 AND competition_id=$2 LIMIT 1", [snapshot.seasonId, snapshot.competitionId]);
  let standings: Plan["standings"];
  if (!snapshot.standings || !["official", "provisional"].includes(snapshot.standings.status)) standings = { action: "skip", reasons: ["standing_status_not_publishable_or_unknown"] };
  else if (existingStanding.rowCount) standings = { action: "review", reasons: ["existing_standing_authority_requires_review"] };
  else if (snapshot.standings.rows.some((row) => !row.isOurTeam && (!row.opponentExternalId || !teamMap.has(row.opponentExternalId) || teamMap.get(row.opponentExternalId)!.action === "ambiguous"))) standings = { action: "review", reasons: ["standing_team_identity_unresolved"] };
  else standings = { action: "create", reasons: ["first_snapshot_unpublished"] };
  return { teams, matches, standings };
}

async function insertAudit(client: PoolClient, actor: AdminActor, entityType: string, entityId: string, operation: string, sourceKind: string, changes: unknown, reason: string): Promise<void> {
  await client.query("INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)", [randomUUID(), entityType, entityId, operation, sourceKind, actor.subject, reason, JSON.stringify(changes)]);
}

export function registerCsiIngestionRoutes(app: FastifyInstance, pool: Pool, verifyAdminToken?: AdminTokenVerifier, enabled = false): void {
  const admin = async (request: FastifyRequest) => {
    if (!enabled) throw new DomainError(503, "csi_ingestion_disabled");
    if (!verifyAdminToken) throw new DomainError(503, "admin_auth_not_configured");
    actors.set(request, await verifyAdminToken(request.headers.authorization));
  };
  app.post("/api/v1/admin/integrations/csi/preview", { onRequest: admin, schema: { body: CsiPreviewRequestSchema } }, async (request) => {
    const snapshot = (request.body as { snapshot: CsiSnapshot }).snapshot;
    const standingRows = snapshot.standings?.rows ?? [];
    if (!snapshot.sourceReference.trim() || !csiObservedAtIsPlausible(snapshot.observedAt) || snapshot.teams.some((x) => !x.name.trim() || !x.externalId.trim()) || snapshot.matches.some((x) => !x.externalId.trim() || !x.opponentExternalId.trim()) ||
      new Set(snapshot.teams.map((x) => x.externalId)).size !== snapshot.teams.length || new Set(snapshot.matches.map((x) => x.externalId)).size !== snapshot.matches.length ||
      snapshot.matches.some((m) => !snapshot.teams.some((t) => t.externalId === m.opponentExternalId) || (m.status === "scheduled" && m.scheduledAt === null) || (m.status === "to_be_scheduled" && m.scheduledAt !== null) || (m.status === "completed" && !m.result) || (m.result !== null && m.status !== "completed")) ||
      (snapshot.standings !== null && (standingRows.filter((r) => r.isOurTeam).length !== 1 || standingRows.some((r, i) => r.wins + r.draws + r.losses !== r.played || (i > 0 && r.rank < standingRows[i - 1]!.rank) || (!r.isOurTeam && (!r.opponentExternalId || !snapshot.teams.some((t) => t.externalId === r.opponentExternalId))) || (r.isOurTeam && r.opponentExternalId !== null)) || new Set(standingRows.filter((r) => !r.isOurTeam).map((r) => r.opponentExternalId)).size !== standingRows.filter((r) => !r.isOurTeam).length))) throw new DomainError(400, "csi_snapshot_invalid");
    const actor = actors.get(request)!;
    const scope = await pool.query("SELECT 1 FROM seasons WHERE id=$1", [snapshot.seasonId]);
    const competition = await pool.query("SELECT 1 FROM competitions WHERE id=$1", [snapshot.competitionId]);
    if (!scope.rowCount || !competition.rowCount) throw new DomainError(404, "csi_scope_not_found");
    const plan = await buildPlan(pool, snapshot);
    const previewId = randomUUID(); const snapshotDigest = digest(snapshot);
    const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString();
    await pool.query("INSERT INTO csi_import_previews(id,snapshot_digest,snapshot,preview,created_by,expires_at) VALUES($1,$2,$3::jsonb,$4::jsonb,$5,$6)", [previewId, snapshotDigest, JSON.stringify(snapshot), JSON.stringify(plan), actor.subject, expiresAt]);
    return { previewId, digest: snapshotDigest, expiresAt, manualReviewOnly: true, applicable: false, ...plan };
  });
  app.post("/api/v1/admin/integrations/csi/overrides", { onRequest: admin, schema: { body: CsiOverrideRequestSchema } }, async (request) => {
    const body = request.body as { entityType: "match" | "competition_standing"; entityId: string; field: "schedule" | "result" | "snapshot"; reason: string };
    const actor = actors.get(request)!;
    if ((body.entityType === "match" && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entityId) || !["schedule", "result"].includes(body.field))) || (body.entityType === "competition_standing" && (body.field !== "snapshot" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entityId))) || !body.reason.trim()) throw new DomainError(400, "csi_override_field_invalid");
    const exists = body.entityType === "match"
      ? await pool.query("SELECT 1 FROM matches WHERE id=$1", [body.entityId])
      : await pool.query("SELECT 1 FROM competition_standings WHERE season_id::text || ':' || competition_id::text=$1 LIMIT 1", [body.entityId]);
    if (!exists.rowCount) throw new DomainError(404, "csi_override_target_not_found");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,is_admin_override,updated_at) VALUES($1,$2,$3,'admin_correction',true,now()) ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind='admin_correction',is_admin_override=true,updated_at=now()", [body.entityType, body.entityId, body.field]);
      await insertAudit(client, actor, body.entityType, body.entityId, "mark_csi_override", "admin_correction", { field: body.field, protected: true }, body.reason.trim());
      await client.query("COMMIT"); return { entityType: body.entityType, entityId: body.entityId, field: body.field, protected: true };
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  });
  app.post("/api/v1/admin/integrations/csi/apply", { onRequest: admin, schema: { body: CsiApplyRequestSchema } }, async () => {
    // Client-submitted claims (including sourceId, sourceReference, observedAt, external IDs
    // and status labels) are not evidence of CSI provenance. No verified server-side adapter
    // exists in this slice, so writes and identity binding remain disabled.
    throw new DomainError(409, "csi_trusted_adapter_required");
  });
}
