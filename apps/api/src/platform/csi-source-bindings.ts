import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { canonicalCsiUrl, csiGroupKey, CSI_SOURCE_POLICY, mobileScopeKey, mobileSourceReference, parseMobileSourceReference, validateSourceUrl, type MobileSourceScope } from "@myteam/integrations";
import type { AdminActor } from "./auth.js";
import { DomainError } from "./errors.js";

export type CsiTeamIdNamespace = "team-slug" | "daily-composite" | "crest-file" | "mobile-team-code";
export type CsiIdentityConfidence = "observed" | "derived";

/** Internal configuration DTO; it does not prove source authenticity or access rights. */
export interface CsiSourceBinding {
  seasonId: string;
  seasonSegment: string;
  competitionId: string;
  competitionSegment: string;
  groupKey: string;
  expectedStandingsRows: number;
  ourTeam: { namespace: CsiTeamIdNamespace; value: string; confidence: CsiIdentityConfidence };
  canonicalSourceUrl: string;
  enabled: boolean;
}

interface BindingRow extends QueryResultRow {
  season_id: unknown;
  season_segment: unknown;
  competition_id: unknown;
  competition_segment: unknown;
  group_key: unknown;
  expected_standings_rows: unknown;
  our_team_namespace: unknown;
  our_team_value: unknown;
  our_team_confidence: unknown;
  canonical_source_url: unknown;
  enabled: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEAM_NAMESPACES = new Set<CsiTeamIdNamespace>(["team-slug", "daily-composite", "crest-file", "mobile-team-code"]);

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isCanonicalSourceUrl(value: unknown): value is string {
  if (!validText(value, 2048)) return false;
  try {
    const validated = validateSourceUrl(value, CSI_SOURCE_POLICY);
    return canonicalCsiUrl(validated.toString()) === value;
  } catch {
    return false;
  }
}

type BindingReference = { surface: "web-html" } | { surface: "mobile-api"; scope: MobileSourceScope };

/** The reference format alone decides the surface; a binding can never be ambiguous. */
function bindingReference(value: unknown): BindingReference | null {
  if (typeof value !== "string") return null;
  const scope = parseMobileSourceReference(value);
  if (scope) return { surface: "mobile-api", scope };
  return isCanonicalSourceUrl(value) ? { surface: "web-html" } : null;
}

function decodeBinding(row: BindingRow): CsiSourceBinding {
  const rows = row.expected_standings_rows;
  if (
    !UUID.test(String(row.season_id)) || !UUID.test(String(row.competition_id)) ||
    !validText(row.season_segment, 160) || !validText(row.competition_segment, 160) ||
    !validText(row.group_key, 256) || typeof rows !== "number" || !Number.isInteger(rows) || rows < 2 || rows > 100 ||
    typeof row.our_team_namespace !== "string" || !TEAM_NAMESPACES.has(row.our_team_namespace as CsiTeamIdNamespace) ||
    !validText(row.our_team_value, 160) ||
    (row.our_team_confidence !== "observed" && row.our_team_confidence !== "derived") ||
    typeof row.enabled !== "boolean"
  ) {
    throw new DomainError(500, "csi_source_binding_invalid");
  }
  const groupKey = String(row.group_key);
  const canonicalSourceUrl = row.canonical_source_url as string;
  const reference = bindingReference(canonicalSourceUrl);
  if (reference === null ||
      (reference.surface === "mobile-api"
        ? row.our_team_namespace !== "mobile-team-code" || groupKey !== mobileScopeKey(reference.scope)
        : row.our_team_namespace === "mobile-team-code")) {
    throw new DomainError(500, "csi_source_binding_invalid");
  }
  return {
    seasonId: String(row.season_id),
    seasonSegment: row.season_segment,
    competitionId: String(row.competition_id),
    competitionSegment: row.competition_segment,
    groupKey,
    expectedStandingsRows: rows,
    ourTeam: {
      namespace: row.our_team_namespace as CsiTeamIdNamespace,
      value: row.our_team_value,
      confidence: row.our_team_confidence,
    },
    canonicalSourceUrl,
    enabled: row.enabled,
  };
}

/** Reads one explicitly configured pair; disabled/missing/malformed bindings fail closed. */
async function queryCsiSourceBinding(
  pool: Pick<Pool, "query">,
  seasonId: string,
  competitionId: string,
  requireEnabled: boolean,
): Promise<CsiSourceBinding> {
  if (!UUID.test(seasonId) || !UUID.test(competitionId)) {
    throw new DomainError(400, "csi_source_binding_scope_invalid");
  }
  const canonicalSeasonId = seasonId.toLowerCase();
  const canonicalCompetitionId = competitionId.toLowerCase();
  const result = await pool.query<BindingRow>(
    `SELECT season_id, season_segment, competition_id, competition_segment, group_key,
            expected_standings_rows, our_team_namespace, our_team_value, our_team_confidence,
            canonical_source_url, enabled
       FROM csi_source_bindings
      WHERE season_id = $1 AND competition_id = $2`,
    [canonicalSeasonId, canonicalCompetitionId],
  );
  const row = result.rows[0];
  if (!row) throw new DomainError(404, "csi_source_binding_not_found");
  const binding = decodeBinding(row);
  if (binding.seasonId.toLowerCase() !== canonicalSeasonId || binding.competitionId.toLowerCase() !== canonicalCompetitionId) {
    throw new DomainError(500, "csi_source_binding_invalid");
  }
  if (requireEnabled && !binding.enabled) throw new DomainError(409, "csi_source_binding_disabled");
  return binding;
}

/** Admin configuration view: disabled bindings remain visible and editable. */
export function readAdminCsiSourceBinding(
  pool: Pick<Pool, "query">,
  seasonId: string,
  competitionId: string,
): Promise<CsiSourceBinding> {
  return queryCsiSourceBinding(pool, seasonId, competitionId, false);
}

/** Acquisition path: disabled bindings are never usable. */
export function readCsiSourceBinding(
  pool: Pick<Pool, "query">,
  seasonId: string,
  competitionId: string,
): Promise<CsiSourceBinding> {
  return queryCsiSourceBinding(pool, seasonId, competitionId, true);
}


export interface CsiSourceBindingInput extends Omit<CsiSourceBinding, "seasonId" | "competitionId"> {
  seasonId: string;
  competitionId: string;
}

/**
 * Admin write input. The `mobile-api` variant names the provider scope only:
 * key, season/competition segment and source reference are derived from it so a
 * caller cannot store a reference that disagrees with its own scope.
 */
export type CsiSourceBindingWriteInput = CsiSourceBindingInput | (Omit<CsiSourceBindingInput, "competitionSegment" | "groupKey" | "canonicalSourceUrl"> & {
  mobileScope: MobileSourceScope;
});

/** Admin route payload: the scope ids arrive from the path, not the body. */
export type CsiSourceBindingRequest = CsiSourceBindingWriteInput extends infer T
  ? T extends CsiSourceBindingWriteInput ? Omit<T, "seasonId" | "competitionId"> : never
  : never;

function normalizeBindingWrite(input: CsiSourceBindingWriteInput): CsiSourceBindingInput {
  if (!("mobileScope" in input)) return input;
  let groupKey: string;
  let canonicalSourceUrl: string;
  try {
    groupKey = mobileScopeKey(input.mobileScope);
    canonicalSourceUrl = mobileSourceReference(input.mobileScope);
  } catch {
    throw new DomainError(400, "csi_source_binding_invalid");
  }
  return {
    seasonId: input.seasonId,
    seasonSegment: input.seasonSegment,
    competitionId: input.competitionId,
    competitionSegment: input.mobileScope.campionato,
    groupKey,
    expectedStandingsRows: input.expectedStandingsRows,
    ourTeam: input.ourTeam,
    canonicalSourceUrl,
    enabled: input.enabled,
  };
}

function validateBindingInput(input: CsiSourceBindingInput): CsiSourceBinding {
  if (!UUID.test(input.seasonId) || !UUID.test(input.competitionId) ||
      !validText(input.seasonSegment, 160) || !validText(input.competitionSegment, 160) ||
      !validText(input.groupKey, 256) || !Number.isInteger(input.expectedStandingsRows) ||
      input.expectedStandingsRows < 2 || input.expectedStandingsRows > 100 ||
      !TEAM_NAMESPACES.has(input.ourTeam.namespace) || !validText(input.ourTeam.value, 160) ||
      !["observed", "derived"].includes(input.ourTeam.confidence) || typeof input.enabled !== "boolean") {
    throw new DomainError(400, "csi_source_binding_invalid");
  }
  const mobile = parseMobileSourceReference(input.canonicalSourceUrl);
  let canonicalSourceUrl: string;
  if (mobile !== null) {
    // Same single provider, second internal surface: no URL policy applies, but
    // the reference, its key and the team namespace must agree exactly.
    if (input.ourTeam.namespace !== "mobile-team-code" || mobileSourceReference(mobile) !== input.canonicalSourceUrl) {
      throw new DomainError(400, "csi_source_binding_invalid");
    }
    if (mobileScopeKey(mobile) !== input.groupKey || mobile.campionato !== input.competitionSegment) {
      throw new DomainError(400, "csi_source_group_binding_mismatch");
    }
    canonicalSourceUrl = input.canonicalSourceUrl;
  } else {
    if (input.ourTeam.namespace === "mobile-team-code") throw new DomainError(400, "csi_source_binding_invalid");
    try {
      const url = validateSourceUrl(input.canonicalSourceUrl, CSI_SOURCE_POLICY);
      canonicalSourceUrl = canonicalCsiUrl(url.toString());
    } catch {
      throw new DomainError(400, "csi_source_url_not_allowed");
    }
    if (canonicalSourceUrl !== input.canonicalSourceUrl || csiGroupKey(canonicalSourceUrl) !== input.groupKey) {
      throw new DomainError(400, "csi_source_group_binding_mismatch");
    }
  }
  // Keep the same canonical property order as decodeBinding. Besides making
  // the DTO predictable, this makes the audited no-op comparison genuinely
  // idempotent when the caller supplied fields in a different order.
  return {
    seasonId: input.seasonId.toLowerCase(),
    seasonSegment: input.seasonSegment,
    competitionId: input.competitionId.toLowerCase(),
    competitionSegment: input.competitionSegment,
    groupKey: input.groupKey,
    expectedStandingsRows: input.expectedStandingsRows,
    ourTeam: {
      namespace: input.ourTeam.namespace,
      value: input.ourTeam.value,
      confidence: input.ourTeam.confidence,
    },
    canonicalSourceUrl,
    enabled: input.enabled,
  };
}

/** Admin configuration only; this does not assert access rights or acquire source data. */
export async function saveCsiSourceBinding(
  pool: Pool,
  input: CsiSourceBindingWriteInput,
  actor: AdminActor,
): Promise<CsiSourceBinding> {
  const binding = validateBindingInput(normalizeBindingWrite(input));
  const client = await pool.connect();
  const scopeKey = `csi-binding:${binding.seasonId.toLowerCase()}:${binding.competitionId.toLowerCase()}`;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scopeKey]);
    const prior = await client.query<BindingRow>(
      `SELECT season_id, season_segment, competition_id, competition_segment, group_key,
              expected_standings_rows, our_team_namespace, our_team_value, our_team_confidence,
              canonical_source_url, enabled
         FROM csi_source_bindings WHERE season_id=$1 AND competition_id=$2 FOR UPDATE`,
      [binding.seasonId, binding.competitionId],
    );
    const before = prior.rows[0] ? decodeBinding(prior.rows[0]) : null;
    await client.query(
      `INSERT INTO csi_source_bindings
         (season_id, season_segment, competition_id, competition_segment, group_key,
          expected_standings_rows, our_team_namespace, our_team_value, our_team_confidence,
          canonical_source_url, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (season_id, competition_id) DO UPDATE SET
         season_segment=EXCLUDED.season_segment, competition_segment=EXCLUDED.competition_segment,
         group_key=EXCLUDED.group_key, expected_standings_rows=EXCLUDED.expected_standings_rows,
         our_team_namespace=EXCLUDED.our_team_namespace, our_team_value=EXCLUDED.our_team_value,
         our_team_confidence=EXCLUDED.our_team_confidence, canonical_source_url=EXCLUDED.canonical_source_url,
         enabled=EXCLUDED.enabled, updated_at=now()`,
      [binding.seasonId, binding.seasonSegment, binding.competitionId, binding.competitionSegment,
        binding.groupKey, binding.expectedStandingsRows, binding.ourTeam.namespace, binding.ourTeam.value,
        binding.ourTeam.confidence, binding.canonicalSourceUrl, binding.enabled],
    );
    if (JSON.stringify(before) !== JSON.stringify(binding)) {
      const changes = Object.fromEntries(Object.keys(binding).map((key) => [key, {
        before: before ? (before as unknown as Record<string, unknown>)[key] ?? null : null,
        after: (binding as unknown as Record<string, unknown>)[key] ?? null,
      }]));
      await client.query(
        `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
         VALUES($1,'csi_source_binding',$2,'configure','admin_entry',$3,NULL,$4::jsonb)`,
        [randomUUID(), `${binding.seasonId}:${binding.competitionId}`, actor.subject, JSON.stringify(changes)],
      );
    }
    await client.query("COMMIT");
    return binding;
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23503") {
      throw new DomainError(404, "csi_source_binding_scope_not_found");
    }
    throw error;
  } finally {
    client.release();
  }
}
