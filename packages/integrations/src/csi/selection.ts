import { diagnostic, sortDiagnostics, type Diagnostic } from "../diagnostics.js";
import { IntegrationError } from "../errors.js";
import { validateSourceUrl, type SourceUrlPolicy } from "../security/url-policy.js";
import type { CsiSourceSelection } from "../types.js";
import { canonicalJson, sha256Hex } from "./snapshot.js";

/**
 * Persisted selection of one CSI group.
 *
 * Why the group needs its own identity: the public tree publishes several
 * groups under the *same* competition segment (observed on the live page: 11
 * distinct groups for `/26/Calcio-a-5/Lombardia/Bergamo/C203/`), and the only
 * thing that tells them apart is the opaque `j` query parameter. `C203` is
 * therefore a category, not a group. The group identity used by the platform is
 * a digest of the full canonical URL, so keys and logs never carry the token.
 *
 * The token is treated as data, never as a secret: it is public, it is not
 * decoded, reconstructed or logged, and the digest is not a security boundary.
 */

/** Query parameter that carries the opaque group token on CSI Live. */
export const CSI_GROUP_TOKEN_PARAM = "j";

export interface CsiSelectionDraft {
  sourceId?: string;
  /** Season label as published, e.g. `2026/27`. */
  seasonLabel: string;
  /** Season path segment, e.g. `26`. */
  seasonSegment: string;
  regionSlug?: string | null;
  committeeSlug?: string | null;
  committeeCode?: string | null;
  disciplineSlug?: string | null;
  disciplineCode?: string | null;
  /** Competition path segment, e.g. `C203`. Never used as the group identity. */
  competitionSegment: string;
  competitionId?: string | null;
  groupLabel?: string | null;
  /** Full group URL, including the opaque `?j=` parameter. */
  groupUrl: string;
  timeZone?: string;
}

export interface CsiSelectionResult {
  selection: CsiSourceSelection;
  diagnostics: Diagnostic[];
}

const SEASON_PATH = /^\/(\d{2,4})\//;

function invalid(message: string, details: Record<string, unknown>): never {
  throw new IntegrationError("configuration_invalid", message, { details });
}

/**
 * Canonical form of a group URL: origin + path + parameters sorted, with empty
 * segments dropped. The query string is rebuilt from its raw segments so the
 * token keeps its original encoding — re-encoding a public URL is a needless
 * way to break a source that is not broken.
 */
export function canonicalCsiUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  const parts = rawQuery.split("&").filter((part) => part.length > 0).sort();
  return `${url.origin}${url.pathname}${parts.length === 0 ? "" : `?${parts.join("&")}`}`;
}

/** Removes the opaque token from a group URL, keeping everything else canonical. */
export function stripGroupToken(groupUrl: string): string {
  const canonical = canonicalCsiUrl(groupUrl);
  const [path, query = ""] = canonical.split("?");
  const parts = query
    .split("&")
    .filter((part) => part.length > 0 && !part.startsWith(`${CSI_GROUP_TOKEN_PARAM}=`));
  return parts.length === 0 ? (path ?? "") : `${path}?${parts.join("&")}`;
}

/**
 * Group identity: digest of the *full* canonical URL, so two groups sharing a
 * `C…` segment get different keys while the key itself never contains the token.
 */
export function csiGroupKey(groupUrl: string): string {
  let canonical: string;
  try {
    canonical = canonicalCsiUrl(groupUrl);
  } catch {
    throw new IntegrationError("invalid_url", "Group URL cannot be parsed");
  }
  return `sha256:${sha256Hex(`csi-group\u0000${canonical}`)}`;
}

function requireText(value: string | null | undefined, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`Selection field ${field} is required`, { field });
  }
  return value.trim();
}

/**
 * Validates and normalises an admin selection.
 *
 * Rejects anything the acquisition layer would reject anyway (scheme, host,
 * port, credentials, IP literals) so a bad selection fails at configuration
 * time instead of at every future sync.
 */
export function createCsiSourceSelection(
  draft: CsiSelectionDraft,
  policy: SourceUrlPolicy,
): CsiSelectionResult {
  const url = validateSourceUrl(requireText(draft.groupUrl, "groupUrl"), policy);
  const seasonSegment = requireText(draft.seasonSegment, "seasonSegment");
  if (!/^\d{2,4}$/.test(seasonSegment)) {
    invalid("Season segment must be 2-4 digits", { field: "seasonSegment", value: seasonSegment });
  }

  const pathSeason = SEASON_PATH.exec(url.pathname)?.[1] ?? null;
  if (pathSeason !== null && pathSeason !== seasonSegment) {
    invalid("Season segment does not match the group URL path", {
      field: "seasonSegment",
      value: seasonSegment,
      pathSeason,
    });
  }

  const competitionSegment = requireText(draft.competitionSegment, "competitionSegment");
  if (!url.pathname.includes(`/${competitionSegment}/`)) {
    invalid("Competition segment is not part of the group URL path", {
      field: "competitionSegment",
      value: competitionSegment,
    });
  }

  const token = url.searchParams.get(CSI_GROUP_TOKEN_PARAM);
  const diagnostics: Diagnostic[] = [];
  if (token === null || token.trim().length === 0) {
    // Without the token the URL identifies a category, not a group: several
    // groups would share one identity and the import could mix them.
    diagnostics.push(
      diagnostic(
        "selection_missing_opaque_token",
        "warning",
        "Group URL carries no opaque token; the group identity may collide with a sibling group",
        { path: "groupUrl" },
      ),
    );
  }

  const selection: CsiSourceSelection = {
    schemaVersion: 1,
    sourceId: draft.sourceId ?? "csi-live",
    seasonLabel: requireText(draft.seasonLabel, "seasonLabel"),
    seasonSegment,
    regionSlug: draft.regionSlug?.trim() ?? null,
    committeeSlug: draft.committeeSlug?.trim() ?? null,
    committeeCode: draft.committeeCode?.trim() ?? null,
    disciplineSlug: draft.disciplineSlug?.trim() ?? null,
    disciplineCode: draft.disciplineCode?.trim() ?? null,
    competitionSegment,
    competitionId: draft.competitionId?.trim() ?? null,
    groupLabel: draft.groupLabel?.trim() ?? null,
    // Store the canonical URL, never the operator's raw string.
    groupUrl: canonicalCsiUrl(url.toString()),
    groupKey: csiGroupKey(url.toString()),
    timeZone: draft.timeZone?.trim() ?? "Europe/Rome",
  };

  return { selection, diagnostics: sortDiagnostics(diagnostics) };
}

/**
 * Re-validates a persisted selection before a sync. Catches rows edited outside
 * the API, or a policy that was tightened after the selection was stored.
 */
export function validateCsiSourceSelection(
  selection: CsiSourceSelection,
  policy: SourceUrlPolicy,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (selection.schemaVersion !== 1) {
    diagnostics.push(
      diagnostic("selection_unsupported_schema", "error", "Unsupported selection schema version", {
        path: "schemaVersion",
        value: String(selection.schemaVersion),
      }),
    );
    return diagnostics;
  }
  let url: URL;
  try {
    url = validateSourceUrl(selection.groupUrl, policy);
  } catch (error) {
    diagnostics.push(
      diagnostic("selection_url_rejected", "error", "Stored group URL is no longer acceptable", {
        path: "groupUrl",
        value: error instanceof IntegrationError ? error.code : "invalid_url",
      }),
    );
    return diagnostics;
  }
  if (csiGroupKey(url.toString()) !== selection.groupKey) {
    diagnostics.push(
      diagnostic("selection_key_mismatch", "error", "Stored group key does not match the stored URL", {
        path: "groupKey",
      }),
    );
  }
  if (url.searchParams.get(CSI_GROUP_TOKEN_PARAM) === null) {
    diagnostics.push(
      diagnostic("selection_missing_opaque_token", "warning", "Stored group URL carries no opaque token", {
        path: "groupUrl",
      }),
    );
  }
  return sortDiagnostics(diagnostics);
}

/** Deterministic fingerprint of a selection, safe to log (no token, no URL). */
export function selectionFingerprint(selection: CsiSourceSelection): string {
  return `sha256:${sha256Hex(
    canonicalJson({
      sourceId: selection.sourceId,
      groupKey: selection.groupKey,
      seasonSegment: selection.seasonSegment,
      competitionSegment: selection.competitionSegment,
      timeZone: selection.timeZone,
    }),
  )}`;
}
