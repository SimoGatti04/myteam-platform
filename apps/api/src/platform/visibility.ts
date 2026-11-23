import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  VisibilityCategory,
  VisibilityOverrideClear,
  VisibilityOverrideDto,
  VisibilityOverrideInput,
  VisibilityScopeQuery,
  VisibilityScopeType,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./auth.js";

export interface VisibilityRule {
  readonly category: VisibilityCategory;
  readonly subjectId: string | null;
  readonly fieldName: string | null;
  readonly mode: "hidden" | "missing";
  readonly reason: string | null;
}

interface VisibilityRow extends QueryResultRow {
  id: string; scope_type: VisibilityScopeType; scope_id: string; category: VisibilityCategory;
  subject_id: string | null; field_name: string | null; mode: "hidden" | "missing";
  reason: string | null; actor_subject: string; updated_at: Date | string;
}

const categoryFields: Record<VisibilityCategory, readonly string[]> = {
  result: ["team_score", "opponent_score", "home_score", "away_score"],
  clock: ["period_index", "elapsed_period_ms", "elapsed_total_ms"],
  lineup: ["present", "starter", "jersey_number"],
  participation: ["appearance", "minutes", "status"],
  goals: ["scorer", "minute", "assist", "subtype"],
  cards: ["kind", "person", "minute"],
  substitutions: ["out", "in", "minute"],
  standings: ["played", "wins", "draws", "losses", "goals_for", "goals_against", "goal_difference", "points"],
  recognitions: ["kind", "player", "winner"],
  media: ["asset", "caption", "credit"],
};

function dto(row: VisibilityRow): VisibilityOverrideDto {
  return {
    id: row.id, scopeType: row.scope_type, scopeId: row.scope_id, category: row.category,
    subjectId: row.subject_id, fieldName: row.field_name, mode: row.mode, reason: row.reason,
    actor: row.actor_subject,
    updatedAt: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  };
}

async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateScopeId(scopeType: VisibilityScopeType, scopeId: string): void {
  if (scopeType === "team" ? scopeId !== "1" : !uuidPattern.test(scopeId)) {
    throw new DomainError(400, "visibility_scope_id_invalid");
  }
}

function normalize(input: VisibilityOverrideInput): VisibilityOverrideInput {
  validateScopeId(input.scopeType, input.scopeId);
  const subjectId = input.subjectId?.trim() || null;
  const fieldName = input.fieldName?.trim() || null;
  if (subjectId !== null && !uuidPattern.test(subjectId)) throw new DomainError(400, "visibility_subject_id_invalid");
  if (fieldName !== null && !categoryFields[input.category].includes(fieldName)) {
    throw new DomainError(400, "visibility_field_not_allowed");
  }
  if (subjectId !== null && fieldName === null && !["goals", "cards", "substitutions", "lineup", "participation", "recognitions", "media", "standings"].includes(input.category)) {
    throw new DomainError(400, "visibility_subject_not_allowed");
  }
  const reason = input.reason?.trim() || null;
  return { ...input, subjectId, fieldName, reason };
}

async function assertScope(client: PoolClient, scopeType: VisibilityScopeType, scopeId: string): Promise<void> {
  validateScopeId(scopeType, scopeId);
  if (scopeType === "team") {
    if (scopeId !== "1") throw new DomainError(404, "visibility_scope_not_found");
    const exists = await client.query("SELECT 1 FROM team_profile WHERE id=1");
    if (!exists.rowCount) throw new DomainError(404, "visibility_scope_not_found");
    return;
  }
  const table = scopeType === "season" ? "seasons" : scopeType === "competition" ? "competitions" : "matches";
  const exists = await client.query(`SELECT 1 FROM ${table} WHERE id=$1`, [scopeId]);
  if (!exists.rowCount) throw new DomainError(404, "visibility_scope_not_found");
}

async function assertSubject(client: PoolClient, input: VisibilityOverrideInput): Promise<void> {
  const subject = input.subjectId;
  if (!subject) return;
  if (input.category === "goals" || input.category === "cards" || input.category === "substitutions") {
    const eventKinds = input.category === "goals" ? ["goal"] : input.category === "cards" ? ["yellow_card", "red_card"] : ["substitution"];
    const result = await client.query(
      `SELECT 1 FROM match_events e JOIN matches m ON m.id=e.match_id
       LEFT JOIN competitions c ON c.id=m.competition_id
       WHERE e.id=$1 AND e.retired_at IS NULL AND e.kind=ANY($2::text[])
         AND (($3='match' AND m.id::text=$4) OR ($3='competition' AND m.competition_id::text=$4)
           OR ($3='season' AND m.season_id::text=$4) OR ($3='team' AND $4='1'
             AND (m.opponent_id IS NOT NULL OR (c.our_participant_id IS NOT NULL
               AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id)))))`,
      [subject, eventKinds, input.scopeType, input.scopeId],
    );
    if (!result.rowCount) throw new DomainError(404, "visibility_subject_not_found");
    return;
  }
  if (input.category === "lineup" || input.category === "participation") {
    const result = await client.query(
      `SELECT 1 FROM match_lineup_subjects s JOIN matches m ON m.id=s.match_id
       LEFT JOIN competitions c ON c.id=m.competition_id
       WHERE s.id=$1 AND (($2='match' AND m.id::text=$3) OR ($2='competition' AND m.competition_id::text=$3)
         OR ($2='season' AND m.season_id::text=$3) OR ($2='team' AND $3='1'
           AND (m.opponent_id IS NOT NULL OR (c.our_participant_id IS NOT NULL
             AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id)))))`,
      [subject, input.scopeType, input.scopeId],
    );
    if (!result.rowCount) throw new DomainError(404, "visibility_subject_not_found");
    return;
  }
  if (input.category === "standings") {
    const result = await client.query(
      `SELECT 1 FROM competition_participants p JOIN competitions c ON c.id=p.competition_id
       WHERE p.id=$1 AND ($2='competition' AND c.id::text=$3 OR $2='season' AND c.season_id::text=$3 OR $2='team' AND $3='1')`,
      [subject, input.scopeType, input.scopeId],
    );
    if (!result.rowCount) throw new DomainError(404, "visibility_subject_not_found");
    return;
  }
  if (input.category === "recognitions") {
    const result = await client.query(
      `SELECT 1 FROM recognition_players rp
       JOIN recognitions r ON r.id=rp.recognition_id
       LEFT JOIN matches direct_match ON direct_match.id=r.match_id
       LEFT JOIN competitions direct_comp ON direct_comp.id=direct_match.competition_id
       WHERE rp.player_id=$1 AND (
         ($2='match' AND (direct_match.id::text=$3 OR EXISTS (SELECT 1 FROM matches scoped_match WHERE scoped_match.id=ANY(r.match_ids) AND scoped_match.id::text=$3)))
         OR ($2='season' AND (direct_match.season_id::text=$3 OR EXISTS (
           SELECT 1 FROM matches scoped_match WHERE scoped_match.id=ANY(r.match_ids) AND scoped_match.season_id::text=$3)))
         OR ($2='competition' AND (direct_match.competition_id::text=$3 OR EXISTS (
           SELECT 1 FROM matches scoped_match WHERE scoped_match.id=ANY(r.match_ids) AND scoped_match.competition_id::text=$3)))
         OR ($2='team' AND $3='1' AND ((direct_match.opponent_id IS NOT NULL OR (direct_comp.our_participant_id IS NOT NULL AND (direct_match.home_participant_id=direct_comp.our_participant_id OR direct_match.away_participant_id=direct_comp.our_participant_id))) OR EXISTS (
           SELECT 1 FROM matches scoped_match LEFT JOIN competitions scoped_comp ON scoped_comp.id=scoped_match.competition_id
           WHERE scoped_match.id=ANY(r.match_ids) AND (scoped_match.opponent_id IS NOT NULL OR (scoped_comp.our_participant_id IS NOT NULL
             AND (scoped_match.home_participant_id=scoped_comp.our_participant_id OR scoped_match.away_participant_id=scoped_comp.our_participant_id))))))`,
      [subject, input.scopeType, input.scopeId],
    );
    if (!result.rowCount) throw new DomainError(404, "visibility_subject_not_found");
    return;
  }
  throw new DomainError(400, "visibility_subject_not_allowed");
}

const columns = `id, scope_type, scope_id, category, subject_id, field_name, mode, reason, actor_subject, updated_at`;

export async function listVisibilityOverrides(pool: Pool, scope: VisibilityScopeQuery): Promise<VisibilityOverrideDto[]> {
  validateScopeId(scope.scopeType, scope.scopeId);
  const rows = await pool.query<VisibilityRow>(
    `SELECT ${columns} FROM visibility_overrides WHERE scope_type=$1 AND scope_id=$2
     ORDER BY category, subject_id NULLS FIRST, field_name NULLS FIRST`, [scope.scopeType, scope.scopeId],
  );
  return rows.rows.map(dto);
}

export async function putVisibilityOverride(
  pool: Pool, actor: AdminActor, raw: VisibilityOverrideInput,
): Promise<VisibilityOverrideDto> {
  const input = normalize(raw);
  return transaction(pool, async (client) => {
    await assertScope(client, input.scopeType, input.scopeId);
    await assertSubject(client, input);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      [input.scopeType, input.scopeId, input.category, input.subjectId ?? "", input.fieldName ?? ""].join("\u001f"),
    ]);
    const previous = (await client.query<VisibilityRow>(
      `SELECT ${columns} FROM visibility_overrides WHERE scope_type=$1 AND scope_id=$2
       AND category=$3 AND subject_id IS NOT DISTINCT FROM $4 AND field_name IS NOT DISTINCT FROM $5 FOR UPDATE`,
      [input.scopeType, input.scopeId, input.category, input.subjectId, input.fieldName],
    )).rows[0];
    if (previous && previous.mode === input.mode && previous.reason === (input.reason ?? null) && previous.actor_subject === actor.subject) return dto(previous);
    const next = (await client.query<VisibilityRow>(
      `INSERT INTO visibility_overrides (id,scope_type,scope_id,category,subject_id,field_name,mode,reason,actor_subject,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())
       ON CONFLICT (scope_type,scope_id,category,subject_id,field_name) DO UPDATE SET
         mode=EXCLUDED.mode, reason=EXCLUDED.reason, actor_subject=EXCLUDED.actor_subject, updated_at=EXCLUDED.updated_at
       RETURNING ${columns}`,
      [previous?.id ?? randomUUID(), input.scopeType, input.scopeId, input.category, input.subjectId, input.fieldName,
        input.mode, input.reason ?? null, actor.subject],
    )).rows[0]!;
    await client.query(
      `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
       VALUES ($1,'visibility_override',$2,'upsert','admin_correction',$3,$4,$5::jsonb,clock_timestamp())`,
      [randomUUID(), next.id, actor.subject, input.reason ?? null, JSON.stringify({ before: previous ? dto(previous) : null, after: dto(next) })],
    );
    return dto(next);
  });
}

export async function clearVisibilityOverride(pool: Pool, actor: AdminActor, input: VisibilityOverrideClear): Promise<boolean> {
  const normalized = normalize({ ...input, mode: "hidden", reason: null });
  return transaction(pool, async (client) => {
    await assertScope(client, normalized.scopeType, normalized.scopeId);
    await assertSubject(client, normalized);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      [normalized.scopeType, normalized.scopeId, normalized.category, normalized.subjectId ?? "", normalized.fieldName ?? ""].join("\u001f"),
    ]);
    const previous = (await client.query<VisibilityRow>(
      `SELECT ${columns} FROM visibility_overrides WHERE scope_type=$1 AND scope_id=$2
       AND category=$3 AND subject_id IS NOT DISTINCT FROM $4 AND field_name IS NOT DISTINCT FROM $5 FOR UPDATE`,
      [normalized.scopeType, normalized.scopeId, normalized.category, normalized.subjectId, normalized.fieldName],
    )).rows[0];
    if (!previous) return false;
    await client.query("DELETE FROM visibility_overrides WHERE id=$1", [previous.id]);
    await client.query(
      `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes,recorded_at)
       VALUES ($1,'visibility_override',$2,'clear','admin_correction',$3,$4,$5::jsonb,clock_timestamp())`,
      [randomUUID(), previous.id, actor.subject, previous.reason, JSON.stringify({ before: dto(previous), after: null })],
    );
    return true;
  });
}

/** Reads applicable D6 rules for one match in the caller's existing snapshot. */
export async function getMatchVisibilityRules(queryable: Pick<PoolClient, "query">, matchId: string): Promise<VisibilityRule[]> {
  const result = await queryable.query<VisibilityRow>(
    `SELECT v.${columns.split(", ").join(", v.")}
     FROM visibility_overrides v JOIN matches m ON m.id=$1
     LEFT JOIN competitions c ON c.id=m.competition_id
     WHERE (v.scope_type='team' AND v.scope_id='1'
          AND (m.opponent_id IS NOT NULL OR (c.our_participant_id IS NOT NULL
            AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id))))
        OR (v.scope_type='match' AND v.scope_id=m.id::text)
        OR (v.scope_type='season' AND v.scope_id=m.season_id::text)
        OR (v.scope_type='competition' AND v.scope_id=m.competition_id::text)`, [matchId],
  );
  return result.rows.map((row) => ({ category: row.category, subjectId: row.subject_id, fieldName: row.field_name, mode: row.mode, reason: row.reason }));
}

export function isVisibilityHidden(rules: readonly VisibilityRule[], category: VisibilityCategory, subjectId: string | null = null, fieldName: string | null = null): boolean {
  return rules.some((rule) => rule.mode === "hidden" && rule.category === category &&
    (rule.subjectId === null || rule.subjectId === subjectId) && (rule.fieldName === null || rule.fieldName === fieldName));
}

export function hasVisibilityMissing(rules: readonly VisibilityRule[], category: VisibilityCategory, subjectId: string | null = null, fieldName: string | null = null): boolean {
  return rules.some((rule) => rule.mode === "missing" && rule.category === category &&
    (rule.subjectId === null || rule.subjectId === subjectId) && (rule.fieldName === null || rule.fieldName === fieldName));
}
