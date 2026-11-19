import type { Pool } from "pg";
import { parseMobileSourceReference, type MobileSourceScope } from "@myteam/integrations";
import { DomainError } from "./errors.js";

/**
 * Read-only, binding-scoped catalog built from the last cached `mobile-api`
 * acquisition. It performs no provider request: it only reads the snapshot the
 * preview pipeline already stored, so the Admin UI can show provider-published
 * team names next to their opaque codes without exposing raw identifiers alone.
 *
 * This is deliberately NOT a general provider catalog: nothing here enumerates
 * committees, championships or groups. Those require a verified discovery
 * operation that does not exist yet (see the module docs).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const MOBILE_EXTERNAL_PREFIX = "mobile:";

export interface CsiMobileCatalogTeam {
  /** Opaque provider team code (`SQUADRA1`/`SQUADRA2`), never a display name. */
  code: string;
  /** Name exactly as published by the provider. */
  name: string;
  /** The mobile surface publishes no crest URL in the mapped snapshot. */
  crestUrl: null;
}

export interface CsiMobileCatalogDiagnostic {
  code: "our_team_name_not_in_cached_snapshot" | "cached_acquisition_stale" | "season_label_missing" | "competition_name_missing";
  message: string;
}

export interface CsiMobileBindingCatalog {
  surface: "mobile-api";
  seasonId: string;
  competitionId: string;
  seasonLabel: string | null;
  competitionName: string | null;
  sourceReference: string;
  scope: MobileSourceScope;
  ourTeam: { code: string | null; name: string | null };
  participants: CsiMobileCatalogTeam[];
  observedAt: string;
  cachedAt: string;
  stale: boolean;
  diagnostics: CsiMobileCatalogDiagnostic[];
}

interface CachedRow {
  snapshot: unknown;
  created_at: Date | string;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new DomainError(400, "csi_source_binding_scope_invalid");
  return value.toLowerCase();
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Extract the provider code and published name from one snapshot team entry. */
function toTeam(entry: unknown): CsiMobileCatalogTeam | null {
  if (typeof entry !== "object" || entry === null) return null;
  const externalId = asString((entry as { externalId?: unknown }).externalId);
  const name = asString((entry as { name?: unknown }).name);
  if (externalId === null || name === null || !externalId.startsWith(MOBILE_EXTERNAL_PREFIX)) return null;
  const code = externalId.slice(MOBILE_EXTERNAL_PREFIX.length).trim();
  return code.length > 0 ? { code, name, crestUrl: null } : null;
}

export async function readCsiMobileBindingCatalog(
  pool: Pick<Pool, "query">,
  seasonId: string,
  competitionId: string,
  now = Date.now(),
): Promise<CsiMobileBindingCatalog> {
  const season = requireUuid(seasonId, "seasonId");
  const competition = requireUuid(competitionId, "competitionId");

  const cached = await pool.query<CachedRow>(
    `SELECT snapshot, created_at
       FROM csi_import_previews
      WHERE provenance = 'server_acquired'
        AND snapshot->>'seasonId' = $1
        AND snapshot->>'competitionId' = $2
        AND snapshot->>'sourceReference' LIKE 'csi-mobile-api:%'
      ORDER BY created_at DESC
      LIMIT 1`,
    [season, competition],
  );
  const row = cached.rows[0];
  if (!row) throw new DomainError(404, "csi_mobile_catalog_not_found");

  const snapshot = (typeof row.snapshot === "object" && row.snapshot !== null ? row.snapshot : {}) as Record<string, unknown>;
  const sourceReference = asString(snapshot.sourceReference);
  const scope = sourceReference === null ? null : parseMobileSourceReference(sourceReference);
  const observedAt = asString(snapshot.observedAt);
  if (sourceReference === null || scope === null || observedAt === null) {
    throw new DomainError(409, "csi_mobile_catalog_invalid_snapshot");
  }

  const labels = await pool.query<{ season_label: unknown; competition_name: unknown }>(
    `SELECT s.label AS season_label, c.name AS competition_name
       FROM seasons s LEFT JOIN competitions c ON c.id = $2
      WHERE s.id = $1`,
    [season, competition],
  );
  const seasonLabel = asString(labels.rows[0]?.season_label);
  const competitionName = asString(labels.rows[0]?.competition_name);

  const binding = await pool.query<{ our_team_value: unknown }>(
    "SELECT our_team_value FROM csi_source_bindings WHERE season_id=$1 AND competition_id=$2",
    [season, competition],
  );
  const ourTeamCode = asString(binding.rows[0]?.our_team_value);

  const rawTeams = Array.isArray(snapshot.teams) ? snapshot.teams : [];
  const byCode = new Map<string, CsiMobileCatalogTeam>();
  for (const entry of rawTeams) {
    const team = toTeam(entry);
    if (team !== null && !byCode.has(team.code)) byCode.set(team.code, team);
  }
  const participants = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code));

  const cachedAt = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
  const stale = now - Date.parse(cachedAt) > STALE_AFTER_MS;

  const diagnostics: CsiMobileCatalogDiagnostic[] = [];
  if (ourTeamCode !== null && !byCode.has(ourTeamCode)) {
    diagnostics.push({
      code: "our_team_name_not_in_cached_snapshot",
      message: "The cached calendar lists opponents only; our team name is not stored, so only its code is returned.",
    });
  }
  if (stale) diagnostics.push({ code: "cached_acquisition_stale", message: "The cached acquisition is older than 24 hours." });
  if (seasonLabel === null) diagnostics.push({ code: "season_label_missing", message: "No Core season label exists for this id." });
  if (competitionName === null) diagnostics.push({ code: "competition_name_missing", message: "No Core competition name exists for this id." });

  return {
    surface: "mobile-api",
    seasonId: season,
    competitionId: competition,
    seasonLabel,
    competitionName,
    sourceReference,
    scope,
    ourTeam: { code: ourTeamCode, name: ourTeamCode === null ? null : byCode.get(ourTeamCode)?.name ?? null },
    participants,
    observedAt,
    cachedAt,
    stale,
    diagnostics,
  };
}
