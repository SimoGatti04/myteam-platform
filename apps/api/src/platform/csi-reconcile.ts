import { createHash, randomUUID } from "node:crypto";
import type { CsiApplyRequest, CsiSnapshot } from "@myteam/contracts";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { AdminActor } from "./auth.js";
import { DomainError } from "./errors.js";
import { assertCsiApplyTargetsLiveAllowed } from "../persistence/live-session-fence.js";
import { lockMatchIdentityCandidate } from "./match-identity-lock.js";
import { isSafeCsiCrestUrl, CSI_SOURCE_POLICY, validateSourceUrl } from "@myteam/integrations";

type SourceKind = "external_official" | "external_unofficial";
type PreviewRow = QueryResultRow & {
  id: string;
  snapshot_digest: string;
  snapshot: unknown;
  preview: unknown;
  provenance: string;
  expires_at: Date | string;
  applied_at: Date | string | null;
};
type AliasRow = QueryResultRow & { local_id: string };

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE_STATUSES = new Set(["official", "provisional", "unmarked", "unknown"]);
const MATCH_STATUSES = new Set(["scheduled", "to_be_scheduled", "postponed", "cancelled", "completed"]);
function asSnapshot(value: unknown): CsiSnapshot | null {
  const row = asObject(value);
  if (!row || row.schemaVersion !== 1 || row.sourceId !== "csi" ||
      typeof row.parserVersion !== "string" || row.parserVersion.length < 1 || row.parserVersion.length > 80 ||
      typeof row.sourceReference !== "string" || row.sourceReference.length < 1 || row.sourceReference.length > 1000 ||
      typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt)) ||
      typeof row.seasonId !== "string" || !UUID.test(row.seasonId) ||
      typeof row.competitionId !== "string" || !UUID.test(row.competitionId) ||
      !Array.isArray(row.teams) || row.teams.length > 100 || !Array.isArray(row.matches) || row.matches.length > 200) return null;
  const teamIds = new Set<string>();
  for (const item of row.teams) {
    const team = asObject(item);
    if (!team || typeof team.externalId !== "string" || team.externalId.length < 1 || team.externalId.length > 160 ||
        typeof team.name !== "string" || team.name.trim().length < 1 || team.name.length > 120 || teamIds.has(team.externalId)) return null;
    if (team.crestUrl !== undefined && team.crestUrl !== null) {
      if (typeof team.crestUrl !== "string" || team.crestUrl.length > 1000) return null;
      if (!isSafeCsiCrestUrl(team.crestUrl)) return null;
    }
    teamIds.add(team.externalId);
  }
  const matchIds = new Set<string>();
  for (const item of row.matches) {
    const match = asObject(item);
    if (!match || typeof match.externalId !== "string" || match.externalId.length < 1 || match.externalId.length > 160 ||
        matchIds.has(match.externalId) || typeof match.opponentExternalId !== "string" || !teamIds.has(match.opponentExternalId) ||
        typeof match.calendarStatus !== "string" || !SOURCE_STATUSES.has(match.calendarStatus) ||
        !(match.scheduledAt === null || typeof match.scheduledAt === "string" && Number.isFinite(Date.parse(match.scheduledAt))) ||
        typeof match.status !== "string" || !MATCH_STATUSES.has(match.status)) return null;
    matchIds.add(match.externalId);
    if (match.status === "scheduled" && match.scheduledAt === null || match.status === "to_be_scheduled" && match.scheduledAt !== null) return null;
    if (match.result !== null) {
      const result = asObject(match.result);
      if (!result || !Number.isInteger(result.teamScore) || Number(result.teamScore) < 0 || Number(result.teamScore) > 99 ||
          !Number.isInteger(result.opponentScore) || Number(result.opponentScore) < 0 || Number(result.opponentScore) > 99 ||
          typeof result.status !== "string" || !SOURCE_STATUSES.has(result.status) || match.status !== "completed") return null;
    } else if (match.status === "completed") return null;
  }
  if (row.standings !== null) {
    const standings = asObject(row.standings);
    if (!standings || typeof standings.status !== "string" || !SOURCE_STATUSES.has(standings.status) || !Array.isArray(standings.rows) || standings.rows.length < 2 || standings.rows.length > 100) return null;
    let ourTeamCount = 0;
    const standingOpponentIds = new Set<string>();
    for (const item of standings.rows) {
      const standing = asObject(item);
      if (!standing || typeof standing.isOurTeam !== "boolean" || !Number.isInteger(standing.rank) || Number(standing.rank) < 1 ||
          !["points", "played", "wins", "draws", "losses", "goalsFor", "goalsAgainst"].every((key) => Number.isInteger(standing[key]) && Number(standing[key]) >= 0) ||
          Number(standing.wins) + Number(standing.draws) + Number(standing.losses) !== Number(standing.played)) return null;
      if (standing.isOurTeam) {
        ourTeamCount += 1;
        if (standing.opponentExternalId !== null) return null;
      } else {
        if (typeof standing.opponentExternalId !== "string" || !teamIds.has(standing.opponentExternalId) || standingOpponentIds.has(standing.opponentExternalId)) return null;
        standingOpponentIds.add(standing.opponentExternalId);
      }
    }
    if (ourTeamCount !== 1) return null;
  }
  return row as unknown as CsiSnapshot;
}
function parsePreview(value: unknown): Record<string, unknown> | null { return asObject(value); }
function resultSource(status: string): SourceKind | null {
  return status === "official" ? "external_official" : status === "provisional" ? "external_unofficial" : null;
}
const SOURCE_PRIORITY: Record<string, number> = {
  admin_entry: 0,
  ios: 1,
  external_unofficial: 2,
  external_official: 3,
  admin_correction: 4,
};
export type CsiFieldAuthority = { sourceKind: string | null; observedAt: Date | string | null; adminOverride: boolean };
export function strongestCsiAuthority(...candidates: CsiFieldAuthority[]): CsiFieldAuthority {
  return candidates.reduce((best, candidate) => {
    if (candidate.adminOverride !== best.adminOverride) return candidate.adminOverride ? candidate : best;
    const candidatePriority = SOURCE_PRIORITY[candidate.sourceKind ?? "admin_entry"] ?? 0;
    const bestPriority = SOURCE_PRIORITY[best.sourceKind ?? "admin_entry"] ?? 0;
    if (candidatePriority !== bestPriority) return candidatePriority > bestPriority ? candidate : best;
    if (candidate.observedAt === null) return best;
    if (best.observedAt === null) return candidate;
    const candidateTime = candidate.observedAt instanceof Date ? candidate.observedAt.valueOf() : Date.parse(candidate.observedAt);
    const bestTime = best.observedAt instanceof Date ? best.observedAt.valueOf() : Date.parse(best.observedAt);
    return candidateTime > bestTime ? candidate : best;
  });
}
export function canReplaceCsiField(
  current: CsiFieldAuthority,
  incoming: SourceKind,
  incomingObservedAt: string,
): boolean {
  if (current.adminOverride) return false;
  const incomingPriority = SOURCE_PRIORITY[incoming] ?? -1;
  const currentPriority = SOURCE_PRIORITY[current.sourceKind ?? "admin_entry"] ?? 0;
  if (incomingPriority !== currentPriority) return incomingPriority > currentPriority;
  const previousTime = current.observedAt === null ? Number.NEGATIVE_INFINITY : current.observedAt instanceof Date ? current.observedAt.valueOf() : Date.parse(current.observedAt);
  const nextTime = Date.parse(incomingObservedAt);
  return current.observedAt !== null && Number.isFinite(nextTime) && nextTime > previousTime;
}
async function audit(
  client: PoolClient,
  actor: AdminActor,
  entityType: string,
  entityId: string,
  operation: string,
  sourceKind: SourceKind,
  changes: unknown,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
     VALUES($1,$2,$3,$4,$5,$6,NULL,$7::jsonb)`,
    [randomUUID(), entityType, entityId, operation, sourceKind, actor.subject, JSON.stringify(changes)],
  );
}
async function finishRollback(client: PoolClient): Promise<void> {
  try { await client.query("ROLLBACK"); } catch { /* preserve the original transaction error */ }
}

async function createPrivateStandingRevision(
  client: PoolClient,
  actor: AdminActor,
  snapshot: CsiSnapshot,
  expectedRows: number,
  localOpponents: Map<string, string>,
): Promise<number | null> {
  const standing = snapshot.standings;
  if (!standing || (standing.status !== "official" && standing.status !== "provisional")) return null;
  const mappedRows = standing.rows.map((item) => ({ item, opponentId: item.isOurTeam ? null : item.opponentExternalId ? localOpponents.get(item.opponentExternalId) ?? null : null }));
  if (standing.rows.length !== expectedRows || standing.rows.filter((item) => item.isOurTeam).length !== 1 ||
      mappedRows.some(({ item, opponentId }) => !item.isOurTeam && !opponentId) ||
      standing.rows.some((item, index) => item.wins + item.draws + item.losses !== item.played || (index > 0 && item.rank < standing.rows[index - 1]!.rank))) {
    return null;
  }

  const authorityKey = `${snapshot.seasonId}:${snapshot.competitionId}`;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`standings:${snapshot.seasonId}:${snapshot.competitionId}`]);
  const authority = await client.query<{ source_kind: string; source_reference: string | null; observed_at: Date | string | null; is_admin_override: boolean }>(
    "SELECT source_kind,source_reference,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='competition_standing' AND entity_id=$1 AND field_name='snapshot' FOR UPDATE", [authorityKey]);
  const latest = await client.query<{ revision: number; source_kind: string; observed_at: Date | string }>(
    "SELECT revision,source_kind,observed_at FROM competition_standings WHERE season_id=$1 AND competition_id=$2 ORDER BY revision DESC LIMIT 1 FOR UPDATE", [snapshot.seasonId, snapshot.competitionId]);
  const currentAuthority = authority.rows[0]
    ? { sourceKind: authority.rows[0].source_kind, observedAt: authority.rows[0].observed_at, adminOverride: authority.rows[0].is_admin_override }
    : { sourceKind: null, observedAt: null, adminOverride: false };
  const revisionAuthority = latest.rows[0]
    ? { sourceKind: latest.rows[0].source_kind, observedAt: latest.rows[0].observed_at, adminOverride: false }
    : { sourceKind: null, observedAt: null, adminOverride: false };
  const current = strongestCsiAuthority(currentAuthority, revisionAuthority);
  const sourceKind: SourceKind = standing.status === "official" ? "external_official" : "external_unofficial";
  if (!canReplaceCsiField(current, sourceKind, snapshot.observedAt)) return null;
  const authorityWrite = await client.query(
    `INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override)
     VALUES('competition_standing',$1,'snapshot',$2,$3,$4,false)
     ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE
       SET source_kind=EXCLUDED.source_kind,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now()
       WHERE csi_field_authority.is_admin_override=false`,
    [authorityKey, sourceKind, snapshot.sourceReference, snapshot.observedAt]);
  if (authorityWrite.rowCount === 0) return null;

  const revision = (latest.rows[0]?.revision ?? 0) + 1;
  const standingId = randomUUID();
  await client.query(
    `INSERT INTO competition_standings(id,season_id,competition_id,revision,source_reference,observed_at,classification,recorded_by,source_kind)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [standingId, snapshot.seasonId, snapshot.competitionId, revision, snapshot.sourceReference, snapshot.observedAt, standing.status, actor.subject, sourceKind]);
  for (const [sortOrder, { item, opponentId }] of mappedRows.entries()) {
    await client.query(
      `INSERT INTO competition_standing_rows(standing_id,season_id,competition_id,sort_order,rank,is_our_team,opponent_id,points,played,wins,draws,losses,goals_for,goals_against)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [standingId, snapshot.seasonId, snapshot.competitionId, sortOrder, item.rank, item.isOurTeam, opponentId, item.points, item.played, item.wins, item.draws, item.losses, item.goalsFor, item.goalsAgainst]);
  }
  await audit(client, actor, "competition_standing", standingId, "csi_create_revision", sourceKind, {
    revision, classification: standing.status, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt, rowCount: mappedRows.length,
  });
  return revision;
}

/**
 * Applies only server-acquired mapped previews on one transaction-aware client.
 * Existing-match fields are reconciled independently by source authority; standings
 * are appended as private immutable revisions, never published here.
 */
export async function reconcileTrustedCsiPreview(
  pool: Pool,
  request: CsiApplyRequest,
  actor: AdminActor,
): Promise<{ previewId: string; digest: string; applied: true; partial: boolean; deferredMatches: number; reviewReasons: string[]; createdOpponents: number; createdMatches: number; updatedMatches: number; createdResults: number; updatedResults: number; standingRevision: number | null }> {
  if (request.confirm !== true) throw new DomainError(400, "csi_apply_confirmation_required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`csi-apply:${request.idempotencyKey}`]);

    const priorRun = await client.query<{ preview_id: string; snapshot_digest: string; outcome: unknown }>(
      "SELECT preview_id, snapshot_digest, outcome FROM csi_import_runs WHERE idempotency_key=$1 FOR UPDATE",
      [request.idempotencyKey],
    );
    if (priorRun.rows[0]) {
      const prior = priorRun.rows[0];
      if (prior.preview_id !== request.previewId || prior.snapshot_digest !== request.digest) {
        throw new DomainError(409, "csi_idempotency_key_conflict");
      }
      await client.query("COMMIT");
      const outcome = asObject(prior.outcome);
      if (!outcome || outcome.applied !== true || outcome.previewId !== request.previewId || outcome.digest !== request.digest) {
        throw new DomainError(409, "csi_idempotency_outcome_invalid");
      }
      return outcome as unknown as Awaited<ReturnType<typeof reconcileTrustedCsiPreview>>;
    }

    const selected = await client.query<PreviewRow>(
      `SELECT id,snapshot_digest,snapshot,preview,provenance,expires_at,applied_at
         FROM csi_import_previews WHERE id=$1 FOR UPDATE`,
      [request.previewId],
    );
    const previewRow = selected.rows[0];
    if (!previewRow) throw new DomainError(404, "csi_preview_not_found");
    if (previewRow.provenance !== "server_acquired") throw new DomainError(409, "csi_preview_not_server_acquired");
    if (previewRow.snapshot_digest !== request.digest || digest(previewRow.snapshot) !== request.digest) {
      throw new DomainError(409, "csi_preview_digest_mismatch");
    }
    if (new Date(previewRow.expires_at).valueOf() <= Date.now()) throw new DomainError(409, "csi_preview_expired");
    if (previewRow.applied_at !== null) throw new DomainError(409, "csi_preview_already_applied");

    const preview = parsePreview(previewRow.preview);
    if (preview?.mappingStatus !== "mapped") throw new DomainError(409, "csi_mapping_review_required");
    const plan = asObject(preview.plan);
    const plannedMatches = Array.isArray(plan?.matches) ? plan.matches : null;
    const snapshot = asSnapshot(previewRow.snapshot);
    if (!snapshot) throw new DomainError(409, "csi_preview_snapshot_invalid");
    if (!plannedMatches) throw new DomainError(409, "csi_mapping_review_required");
    const safeRows = plannedMatches.map(asObject);
    if (safeRows.some((row) => !row || !["create", "update", "review"].includes(String(row.action)))) throw new DomainError(409, "csi_mapping_review_required");
    const safeExternalIds = new Set(safeRows.filter((row) => row?.action === "create" || row?.action === "update").map((row) => row?.externalId).filter((id): id is string => typeof id === "string"));
    const selectedMatches = snapshot.matches.filter((match) => safeExternalIds.has(match.externalId));
    if (selectedMatches.length !== safeExternalIds.size) throw new DomainError(409, "csi_mapping_review_required");
    const standingsAction = asObject(plan?.standings)?.action;
    const resultReviewRequired = safeRows.some((row) => row?.action === "review" && Array.isArray(row.reasons) && row.reasons.includes("result_status_review_required"));
    const calendarReviewRequired = safeRows.some((row) => row?.action === "review" && Array.isArray(row.reasons) && row.reasons.includes("calendar_status_unknown"));
    if (selectedMatches.length === 0 && standingsAction !== "create") {
      const code = resultReviewRequired ? "csi_result_status_review_required" : calendarReviewRequired ? "csi_calendar_status_review_required" : "csi_mapping_review_required";
      throw new DomainError(409, code);
    }
    if (selectedMatches.some((match) => (match.result !== null && match.result.status !== "official" && match.result.status !== "provisional") || (match.status === "completed" && match.result === null))) {
      throw new DomainError(409, "csi_result_status_review_required");
    }
    const requiredTeamIds = new Set(selectedMatches.map((match) => match.opponentExternalId));
    if (standingsAction === "create") for (const row of snapshot.standings?.rows ?? []) if (!row.isOurTeam && row.opponentExternalId) requiredTeamIds.add(row.opponentExternalId);
    const plannedTeams = Array.isArray(plan?.teams) ? plan.teams.map(asObject) : [];
    if (plannedTeams.some((row) => row && requiredTeamIds.has(String(row.externalId)) && row.action === "ambiguous")) throw new DomainError(409, "csi_opponent_mapping_review_required");
    const deferredMatches = plannedMatches.length - selectedMatches.length;
    const reviewReasons = [...new Set(safeRows.flatMap((row) => row?.action === "review" && Array.isArray(row.reasons) ? row.reasons.filter((reason): reason is string => typeof reason === "string") : []))];
    const partial = deferredMatches > 0 || (snapshot.standings !== null && standingsAction !== "create") || plannedTeams.some((row) => row?.action === "ambiguous");

    const binding = await client.query<{ canonical_source_url: string; enabled: boolean; expected_standings_rows: number }>(
      `SELECT canonical_source_url,enabled,expected_standings_rows FROM csi_source_bindings
        WHERE season_id=$1 AND competition_id=$2 FOR SHARE`,
      [snapshot.seasonId, snapshot.competitionId],
    );
    const sourceBinding = binding.rows[0];
    if (!sourceBinding?.enabled) throw new DomainError(409, "csi_source_binding_disabled");
    if (sourceBinding.canonical_source_url !== snapshot.sourceReference) throw new DomainError(409, "csi_preview_binding_mismatch");

    // D4: a provider merge must never race the active LIVE. Refuse the whole
    // import (no partial commit) when it targets the LIVE match.
    await assertCsiApplyTargetsLiveAllowed(client, {
      seasonId: snapshot.seasonId,
      competitionId: snapshot.competitionId,
      externalMatchIds: [...safeExternalIds],
    });

    const scope = await client.query<{ is_official: boolean }>("SELECT is_official FROM competitions WHERE id=$1", [snapshot.competitionId]);
    if (!scope.rows[0]) throw new DomainError(404, "competition_not_found");
    const isOfficial = scope.rows[0].is_official;
    const outcome = { previewId: request.previewId, digest: request.digest, applied: true as const, partial, deferredMatches, reviewReasons, createdOpponents: 0, createdMatches: 0, updatedMatches: 0, createdResults: 0, updatedResults: 0, standingRevision: null as number | null };

    const referencedTeams = new Set(selectedMatches.map((match) => match.opponentExternalId));
    if (standingsAction === "create") for (const row of snapshot.standings?.rows ?? []) if (!row.isOurTeam && row.opponentExternalId) referencedTeams.add(row.opponentExternalId);
    const localOpponents = new Map<string, string>();
    for (const externalId of referencedTeams) {
      const team = snapshot.teams.find((candidate) => candidate.externalId === externalId);
      if (!team || !team.name.trim() || team.externalId.length > 160) throw new DomainError(409, "csi_opponent_mapping_review_required");
      const lockKey = `csi-identity:opponent:${snapshot.seasonId}:${snapshot.competitionId}:${externalId}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      const alias = await client.query<AliasRow>(
        `SELECT local_id FROM csi_external_ids
          WHERE entity_type='opponent' AND season_id=$1 AND competition_id=$2 AND external_id=$3 FOR UPDATE`,
        [snapshot.seasonId, snapshot.competitionId, externalId],
      );
      let localId: string | undefined;
      if (alias.rows[0]) {
        const exists = await client.query("SELECT id,crest_url FROM opponents WHERE id=$1 FOR UPDATE", [alias.rows[0].local_id]);
        if (!exists.rowCount) throw new DomainError(409, "csi_opponent_alias_invalid");
        localId = alias.rows[0].local_id;
      } else {
        const sameName = await client.query<{ id: string }>(
          "SELECT id FROM opponents WHERE lower(btrim(name))=lower(btrim($1)) ORDER BY id FOR UPDATE",
          [team.name],
        );
        if ((sameName.rowCount ?? sameName.rows.length) > 1) throw new DomainError(409, "csi_opponent_identity_ambiguous");
        localId = sameName.rows[0]?.id;
        if (!localId) {
          localId = randomUUID();
          await client.query("INSERT INTO opponents(id,name) VALUES($1,$2)", [localId, team.name.trim()]);
          outcome.createdOpponents += 1;
          await audit(client, actor, "opponent", localId, "csi_create", "external_unofficial", {
            name: { before: null, after: team.name.trim() }, sourceReference: snapshot.sourceReference,
            externalId, observedAt: snapshot.observedAt,
          });
        }
        await client.query(
          "INSERT INTO csi_external_ids(entity_type,season_id,competition_id,external_id,local_id) VALUES('opponent',$1,$2,$3,$4)",
          [snapshot.seasonId, snapshot.competitionId, externalId, localId],
        );
        await audit(client, actor, "csi_opponent_identity", `${snapshot.seasonId}:${snapshot.competitionId}:${externalId}`, "bind", "external_unofficial", {
          localId, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt,
        });
      }
      if (team.crestUrl) {
        const stored = await client.query<{ crest_url: string | null }>("SELECT crest_url FROM opponents WHERE id=$1 FOR UPDATE", [localId]);
        const authority = await client.query<{ source_kind: string; observed_at: Date | string | null; is_admin_override: boolean }>(
          "SELECT source_kind,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='opponent' AND entity_id=$1 AND field_name='crest' FOR UPDATE", [localId]);
        if (stored.rows[0]?.crest_url === null && canReplaceCsiField(
          { sourceKind: authority.rows[0]?.source_kind ?? null, observedAt: authority.rows[0]?.observed_at ?? null, adminOverride: authority.rows[0]?.is_admin_override ?? false },
          "external_unofficial", snapshot.observedAt,
        )) {
          const updated = await client.query("UPDATE opponents SET crest_url=$2,updated_at=now() WHERE id=$1 AND crest_url IS NULL", [localId, team.crestUrl]);
          if (updated.rowCount) {
            await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override)
              VALUES('opponent',$1,'crest','external_unofficial',$2,$3,false)
              ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind=EXCLUDED.source_kind,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now()
              WHERE csi_field_authority.is_admin_override=false`, [localId, snapshot.sourceReference, snapshot.observedAt]);
            await audit(client, actor, "opponent", localId, "csi_crest_set", "external_unofficial", {
              crestUrl: { before: null, after: team.crestUrl }, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt,
            });
          }
        }
      }
      localOpponents.set(externalId, localId);
    }

    for (const match of selectedMatches) {
      const scheduleSource: SourceKind = match.calendarStatus === "official" ? "external_official" : "external_unofficial";
      const opponentId = localOpponents.get(match.opponentExternalId);
      if (!opponentId || !match.externalId || match.externalId.length > 160) throw new DomainError(409, "csi_match_mapping_review_required");
      await lockMatchIdentityCandidate(client, { seasonId: snapshot.seasonId, competitionId: snapshot.competitionId, opponentId, scheduledAt: match.scheduledAt });
      const alias = await client.query<AliasRow>(
        `SELECT local_id FROM csi_external_ids WHERE entity_type='match' AND season_id=$1 AND competition_id=$2 AND external_id=$3 FOR UPDATE`,
        [snapshot.seasonId, snapshot.competitionId, match.externalId],
      );
      const incomingResultSource = match.result ? resultSource(match.result.status) : null;
      if (match.calendarStatus === "unknown") throw new DomainError(409, "csi_calendar_status_review_required");
      if (match.result !== null && !incomingResultSource) throw new DomainError(409, "csi_result_status_review_required");
      if (match.status === "completed" && !incomingResultSource) throw new DomainError(409, "csi_result_status_review_required");

      if (alias.rows[0]) {
        const current = await client.query<{ id: string; season_id: string; competition_id: string | null; opponent_id: string; scheduled_at: Date | string | null; status: string; published_at: Date | string | null; venue: string | null }>(
          `SELECT id,season_id,competition_id,opponent_id,scheduled_at,status,published_at,venue FROM matches WHERE id=$1 FOR UPDATE`, [alias.rows[0].local_id]);
        const row = current.rows[0];
        if (!row || row.season_id !== snapshot.seasonId || row.competition_id !== snapshot.competitionId || row.opponent_id !== opponentId) {
          throw new DomainError(409, "csi_existing_match_identity_mismatch");
        }
        if (row.published_at !== null) throw new DomainError(409, "csi_published_match_requires_explicit_review");
        const scheduleAuthority = await client.query<{ source_kind: string; observed_at: Date | string | null; is_admin_override: boolean }>(
          `SELECT source_kind,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='match' AND entity_id=$1 AND field_name='schedule' FOR UPDATE`, [row.id]);
        const scheduleHistory = await client.query<{ source_kind: string; recorded_at: Date | string }>(
          `SELECT source_kind,recorded_at FROM match_schedule_history WHERE match_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1`, [row.id]);
        const currentSchedule = strongestCsiAuthority(
          { sourceKind: scheduleAuthority.rows[0]?.source_kind ?? null, observedAt: scheduleAuthority.rows[0]?.observed_at ?? null, adminOverride: scheduleAuthority.rows[0]?.is_admin_override ?? false },
          { sourceKind: scheduleHistory.rows[0]?.source_kind ?? null, observedAt: scheduleHistory.rows[0]?.recorded_at ?? null, adminOverride: false },
        );
        const scheduleAllowed = row.published_at === null && row.status !== "completed" && canReplaceCsiField(currentSchedule, scheduleSource, snapshot.observedAt);
        const currentScheduledAt = row.scheduled_at === null ? null : row.scheduled_at instanceof Date ? row.scheduled_at.toISOString() : new Date(row.scheduled_at).toISOString();
        const scheduleChanged = currentScheduledAt !== (match.scheduledAt === null ? null : new Date(match.scheduledAt).toISOString()) || row.status !== match.status;
        if (scheduleAllowed && scheduleChanged) {
          await client.query("UPDATE matches SET scheduled_at=$2,status=$3,updated_at=now() WHERE id=$1", [row.id, match.scheduledAt, match.status]);
          await client.query(`INSERT INTO match_schedule_history(id,match_id,scheduled_at,status,source_kind,actor_subject,reason) VALUES($1,$2,$3,$4,$5,$6,'CSI server-acquired preview')`, [randomUUID(), row.id, match.scheduledAt, match.status, scheduleSource, actor.subject]);
          await audit(client, actor, "match", row.id, "csi_schedule_update", scheduleSource, { scheduledAt: { before: row.scheduled_at, after: match.scheduledAt }, status: { before: row.status, after: match.status }, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt });
          outcome.updatedMatches += 1;
        }
        if (scheduleAllowed) {
          const authorityWrite = await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override) VALUES('match',$1,'schedule',$2,$3,$4,false) ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind=EXCLUDED.source_kind,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now() WHERE csi_field_authority.is_admin_override=false`, [row.id, scheduleSource, snapshot.sourceReference, snapshot.observedAt]);
          if (authorityWrite.rowCount === 0) throw new DomainError(409, "csi_schedule_admin_override_protected");
        }
        if (match.venue) {
          const venueAuthority = await client.query<{ source_kind: string; observed_at: Date | string | null; is_admin_override: boolean }>(
            `SELECT source_kind,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='match' AND entity_id=$1 AND field_name='venue' FOR UPDATE`, [row.id]);
          const currentVenueAuthority = venueAuthority.rows[0];
          if (row.venue == null && canReplaceCsiField(
            { sourceKind: currentVenueAuthority?.source_kind ?? null, observedAt: currentVenueAuthority?.observed_at ?? null, adminOverride: currentVenueAuthority?.is_admin_override ?? false },
            scheduleSource, snapshot.observedAt,
          )) {
            await client.query("UPDATE matches SET venue=$2,updated_at=now() WHERE id=$1 AND venue IS NULL", [row.id, match.venue]);
            await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override)
              VALUES('match',$1,'venue',$2,$3,$4,false)
              ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind=EXCLUDED.source_kind,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now()
              WHERE csi_field_authority.is_admin_override=false`, [row.id, scheduleSource, snapshot.sourceReference, snapshot.observedAt]);
            await audit(client, actor, "match", row.id, "csi_venue_set", scheduleSource, { venue: { before: null, after: match.venue }, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt });
          }
        }
        if (match.result && incomingResultSource) {
          const existingResult = await client.query<{ source_kind: string; observed_at: Date | string | null; team_score: number; opponent_score: number }>(
            `SELECT mr.source_kind,mr.observed_at,mr.team_score,mr.opponent_score FROM match_results mr WHERE mr.match_id=$1 FOR UPDATE`, [row.id]);
          const resultAuthority = await client.query<{ source_kind: string; observed_at: Date | string | null; is_admin_override: boolean }>(
            `SELECT source_kind,observed_at,is_admin_override FROM csi_field_authority WHERE entity_type='match' AND entity_id=$1 AND field_name='result' FOR UPDATE`, [row.id]);
          const stored = existingResult.rows[0];
          const authority = resultAuthority.rows[0];
          const resultAuthorityState = strongestCsiAuthority(
            { sourceKind: authority?.source_kind ?? null, observedAt: authority?.observed_at ?? null, adminOverride: authority?.is_admin_override ?? false },
            { sourceKind: stored?.source_kind ?? null, observedAt: stored?.observed_at ?? null, adminOverride: false },
          );
          const canUpdateResult = row.published_at === null && canReplaceCsiField(resultAuthorityState, incomingResultSource, snapshot.observedAt);
          if (canUpdateResult && (row.status === "completed" || (match.status === "completed" && scheduleAllowed))) {
            await client.query(`INSERT INTO match_results(match_id,team_score,opponent_score,source_kind,recorded_by,source_reference,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(match_id) DO UPDATE SET team_score=EXCLUDED.team_score,opponent_score=EXCLUDED.opponent_score,source_kind=EXCLUDED.source_kind,recorded_by=EXCLUDED.recorded_by,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now()`, [row.id, match.result.teamScore, match.result.opponentScore, incomingResultSource, actor.subject, snapshot.sourceReference, snapshot.observedAt]);
            const authorityWrite = await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override) VALUES('match',$1,'result',$2,$3,$4,false) ON CONFLICT(entity_type,entity_id,field_name) DO UPDATE SET source_kind=EXCLUDED.source_kind,source_reference=EXCLUDED.source_reference,observed_at=EXCLUDED.observed_at,updated_at=now() WHERE csi_field_authority.is_admin_override=false`, [row.id, incomingResultSource, snapshot.sourceReference, snapshot.observedAt]);
            if (authorityWrite.rowCount === 0) throw new DomainError(409, "csi_result_admin_override_protected");
            await audit(client, actor, "match_result", row.id, stored ? "csi_update" : "csi_create", incomingResultSource, { teamScore: { before: stored?.team_score ?? null, after: match.result.teamScore }, opponentScore: { before: stored?.opponent_score ?? null, after: match.result.opponentScore }, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt });
            if (stored) outcome.updatedResults += 1; else outcome.createdResults += 1;
          }
        }
        continue;
      }

      const candidates = await client.query<{ id: string }>(`SELECT id FROM matches WHERE season_id=$1 AND competition_id=$2 AND opponent_id=$3 AND scheduled_at IS NOT DISTINCT FROM $4 FOR UPDATE`, [snapshot.seasonId, snapshot.competitionId, opponentId, match.scheduledAt]);
      if (candidates.rowCount) throw new DomainError(409, "csi_match_identity_requires_review");
      const matchId = randomUUID();
      await client.query(`INSERT INTO matches(id,season_id,opponent_id,competition_id,is_official,scheduled_at,status,venue) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [matchId, snapshot.seasonId, opponentId, snapshot.competitionId, isOfficial, match.scheduledAt, match.status, match.venue ?? null]);
      await client.query(`INSERT INTO match_schedule_history(id,match_id,scheduled_at,status,source_kind,actor_subject,reason) VALUES($1,$2,$3,$4,$5,$6,'CSI server-acquired preview')`, [randomUUID(), matchId, match.scheduledAt, match.status, scheduleSource, actor.subject]);
      await client.query(`INSERT INTO csi_external_ids(entity_type,season_id,competition_id,external_id,local_id) VALUES('match',$1,$2,$3,$4)`, [snapshot.seasonId, snapshot.competitionId, match.externalId, matchId]);
      await audit(client, actor, "csi_match_identity", `${snapshot.seasonId}:${snapshot.competitionId}:${match.externalId}`, "bind", scheduleSource, { localId: matchId, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt });
      await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override) VALUES('match',$1,'schedule',$2,$3,$4,false) ON CONFLICT(entity_type,entity_id,field_name) DO NOTHING`, [matchId, scheduleSource, snapshot.sourceReference, snapshot.observedAt]);
      if (match.venue) await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override) VALUES('match',$1,'venue',$2,$3,$4,false) ON CONFLICT(entity_type,entity_id,field_name) DO NOTHING`, [matchId, scheduleSource, snapshot.sourceReference, snapshot.observedAt]);
      await audit(client, actor, "match", matchId, "csi_create", scheduleSource, { seasonId: { before: null, after: snapshot.seasonId }, opponentId: { before: null, after: opponentId }, competitionId: { before: null, after: snapshot.competitionId }, isOfficial: { before: null, after: isOfficial }, scheduledAt: { before: null, after: match.scheduledAt }, status: { before: null, after: match.status }, sourceReference: snapshot.sourceReference, externalId: match.externalId, observedAt: snapshot.observedAt });
      outcome.createdMatches += 1;
      if (match.result && incomingResultSource) {
        await client.query(`INSERT INTO match_results(match_id,team_score,opponent_score,source_kind,recorded_by,source_reference,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, [matchId, match.result.teamScore, match.result.opponentScore, incomingResultSource, actor.subject, snapshot.sourceReference, snapshot.observedAt]);
        await client.query(`INSERT INTO csi_field_authority(entity_type,entity_id,field_name,source_kind,source_reference,observed_at,is_admin_override) VALUES('match',$1,'result',$2,$3,$4,false) ON CONFLICT(entity_type,entity_id,field_name) DO NOTHING`, [matchId, incomingResultSource, snapshot.sourceReference, snapshot.observedAt]);
        await audit(client, actor, "match_result", matchId, "csi_create", incomingResultSource, { teamScore: { before: null, after: match.result.teamScore }, opponentScore: { before: null, after: match.result.opponentScore }, status: match.result.status, sourceReference: snapshot.sourceReference, observedAt: snapshot.observedAt });
        outcome.createdResults += 1;
      }
    }

    if (standingsAction === "create") {
      outcome.standingRevision = await createPrivateStandingRevision(client, actor, snapshot, sourceBinding.expected_standings_rows, localOpponents);
    }

    await client.query("UPDATE csi_import_previews SET applied_at=now() WHERE id=$1", [request.previewId]);
    await client.query(
      `INSERT INTO csi_import_runs(id,idempotency_key,preview_id,snapshot_digest,confirmed_by,outcome)
       VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
      [randomUUID(), request.idempotencyKey, request.previewId, request.digest, actor.subject, JSON.stringify(outcome)],
    );
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    await finishRollback(client);
    throw error;
  } finally {
    client.release();
  }
}
