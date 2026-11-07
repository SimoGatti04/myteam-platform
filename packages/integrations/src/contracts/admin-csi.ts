/**
 * PROPOSED admin contracts for the CSI integration.
 *
 * These are TypeScript shapes only: the integrations module does not add Fastify
 * routes nor modify `packages/contracts`. A coordinated Core checkpoint (C2) is
 * required to express them as TypeBox schemas and wire them to the admin API,
 * and a Web checkpoint (W3) to build the screens.
 *
 * Security invariants the Core must enforce once these are real:
 * - every mutation requires an authenticated admin and an idempotency key;
 * - the server re-validates every URL against the source policy, and a
 *   client-supplied URL is never trusted as "already validated";
 * - nothing is published by an import: the publication gate travels with each
 *   intent and the public projection is a separate, later decision;
 * - the preview token binds confirmation to the exact snapshot reviewed.
 */

import type { CsiAcquisitionOutcome } from "../csi/degradation.js";
import type {
  CsiImportProvenance,
  CsiResultStatus,
  CsiSourceSelection,
  CsiStandingRow,
  CsiStandingsStatus,
  CsiTeamIdNamespace,
} from "../types.js";

export type CsiDiagnosticView = {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  path?: string;
};

export interface CsiLimitsView {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  requestsPerMinute: number;
  cacheTtlMs: number;
}

/** Transport-level settings, unchanged from CSI-S2. */
export interface CsiSourceUpsertRequest {
  enabled: boolean;
  baseUrl: string;
  allowedHosts: string[];
  seasonLabelConvention: "start-year" | "end-year" | "explicit";
  seasonLabelOverrides: Record<string, string>;
  timeZone: string;
  limits: CsiLimitsView;
}

// ---------------------------------------------------------------------------
// Selection: season → committee → discipline → category → group → team
// ---------------------------------------------------------------------------

/**
 * One step of the progressive picker. Values come from the source when the
 * page exposes them, and are `null` otherwise — the UI must then fall back to
 * "paste a group URL" instead of inventing a list.
 */
export interface CsiDiscoveryLevelRequest {
  sourceId: string;
  level: "season" | "committee" | "discipline" | "category" | "group";
  /** Parent values already chosen (e.g. `{ seasonSegment: "26" }`). */
  parent: {
    seasonSegment?: string;
    regionSlug?: string;
    committeeSlug?: string;
    disciplineSlug?: string;
    competitionSegment?: string;
  };
  /** Page the options should be read from, when it differs from `baseUrl`. */
  parentUrl?: string;
}

export interface CsiDiscoveryOptionView {
  label: string;
  value: string | null;
  /**
   * Absolute link for the next level. For a group this is the full URL with its
   * opaque token, because the token — not the `C…` segment — identifies a group.
   */
  href: string | null;
}

export interface CsiDiscoveryResponse {
  sourceId: string;
  level: CsiDiscoveryLevelRequest["level"];
  fetchedAt: string;
  fromCache: boolean;
  options: CsiDiscoveryOptionView[];
  /** `absent` means the page does not publish this level: use the manual path. */
  availability: "available" | "absent";
  outcome: CsiAcquisitionOutcome;
  diagnostics: CsiDiagnosticView[];
}

export interface CsiSelectionUpsertRequest {
  /** Source instance this selection belongs to. */
  sourceId: string;
  /** Exactly what the wizard produced; the server canonicalises it again. */
  selection: Omit<CsiSourceSelection, "groupKey">;
  /** Local team this selection's matches are expected to involve. */
  watchedTeamLocalId: string | null;
}

export interface CsiSelectionView {
  selectionId: string;
  sourceId: string;
  /** Stored selection, including the token-free `groupKey`. */
  selection: CsiSourceSelection;
  /** Safe for logs: digest of the selection, never the token or URL. */
  fingerprint: string;
  enabled: boolean;
  /** Frequency stays disabled until live acquisition is validated. */
  schedule: { mode: "manual" | "every-15m" | "hourly" | "daily"; enabled: boolean };
  createdAt: string;
  updatedAt: string;
  lastRun: CsiSyncRunSummary | null;
}

// ---------------------------------------------------------------------------
// Run status
// ---------------------------------------------------------------------------

export interface CsiSyncRunSummary {
  runId: string;
  status: "succeeded" | "failed" | "blocked" | "partial";
  /** Why the run ended the way it did, in the acquisition vocabulary. */
  outcome: CsiAcquisitionOutcome;
  startedAt: string;
  finishedAt: string | null;
  snapshotDigest: string | null;
  matchesAdded: number;
  matchesUpdated: number;
  matchesRemoved: number;
  conflicts: number;
  errorCode: string | null;
  /** Shown verbatim to the admin; contains no page content. */
  message: string;
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export interface CsiPreviewRequest {
  sourceId: string;
  selectionId: string;
  /** Re-run acquisition instead of using the cached document. */
  forceRefresh?: boolean;
}

export interface CsiPreviewTeamIdentifierView {
  namespace: CsiTeamIdNamespace;
  value: string;
  confidence: "observed" | "derived";
  source: "team-link" | "standings-row" | "crest-src" | "daily-card";
}

export interface CsiPreviewTeamView {
  name: string;
  /** All identifiers, kept side by side: the UI may bind any of them, never merge them. */
  identifiers: CsiPreviewTeamIdentifierView[];
  logoUrl: string | null;
  localTeamId: string | null;
  matchStatus: "matched" | "ambiguous" | "unmatched";
  candidates: Array<{ localId: string; name: string; score: number; reason: string }>;
}

export interface CsiPreviewMatchView {
  csiMatchId: string | null;
  matchKey: string;
  matchday: number | null;
  kickoffIso: string | null;
  venue: string | null;
  home: string;
  away: string;
  score: string | null;
  resultStatus: CsiResultStatus;
  /** False for every status but `official`: the UI must warn, not assume. */
  publishable: boolean;
  protectedByAdmin: boolean;
  plannedAction: string;
  reasons: string[];
}

export interface CsiPreviewResponse {
  /** Opaque token binding this preview to snapshot + plan + overrides. */
  previewToken: string;
  fetchedAt: string;
  fromCache: boolean;
  outcome: CsiAcquisitionOutcome;
  /** False when the page was not recognisable: the plan must not be applied. */
  importable: boolean;
  provenance: CsiImportProvenance;
  snapshotDigest: string;
  planDigest: string;
  competition: {
    seasonLabel: string;
    committee: string | null;
    discipline: string | null;
    groupLabel: string | null;
    title: string | null;
    standingsStatus: CsiStandingsStatus;
    /** Full table as published, or empty. Never reconstructed. */
    standings: CsiStandingRow[];
  };
  sections: { teams: "present" | "absent"; matches: "present" | "absent"; standings: "present" | "absent" };
  teams: CsiPreviewTeamView[];
  matches: CsiPreviewMatchView[];
  summary: {
    matchesAdded: number;
    matchesUpdated: number;
    matchesRemoved: number;
    conflicts: number;
    requiresConfirmation: boolean;
  };
  diagnostics: CsiDiagnosticView[];
}

// ---------------------------------------------------------------------------
// Binding + confirmation
// ---------------------------------------------------------------------------

export interface CsiTeamBindingInput {
  /** Namespace-qualified identifier, so a slug and a crest can never collide. */
  namespace: CsiTeamIdNamespace;
  value: string;
  /** null = create a new local team; the admin confirms the creation. */
  localTeamId: string | null;
  /** Required when several local teams are plausible. */
  confirmAmbiguity?: boolean;
}

export interface CsiImportRequest {
  previewToken: string;
  /** Client-generated; replays with the same key return the original result. */
  idempotencyKey: string;
  teamBindings: CsiTeamBindingInput[];
  /** Explicit confirmation. Absent or false = rejected, never defaulted. */
  confirm: true;
  /** Publication of non-official results needs a second, separate decision. */
  publishNonOfficial?: false;
}

export interface CsiImportResponse {
  runId: string;
  status: "applied" | "partial" | "rejected";
  applied: { matches: number; teams: number; standings: boolean };
  skipped: { protectedItems: number; nonPublishableItems: number; needsReview: number };
  conflicts: Array<{ key: string; reason: string }>;
  /** Stored next to every written row. */
  provenance: CsiImportProvenance;
  audit: { confirmedBy: string; confirmedAt: string; planDigest: string };
}

/** Failure states the Admin screen must be able to render without guessing. */
export type CsiAdminFailureState =
  | { state: "disabled" }
  | { state: "blocked"; outcome: "blocked-forbidden" | "blocked-challenge"; message: string }
  | { state: "rate-limited"; retryAfterMs: number | null }
  | { state: "unavailable"; message: string }
  | { state: "structure-drift"; message: string; diagnostics: CsiDiagnosticView[] }
  | { state: "partial"; missing: Array<"teams" | "matches" | "standings"> }
  | { state: "stale-preview"; message: string }
  | { state: "manual-only"; message: string };

/** Routes to be implemented by a coordinated Core checkpoint (C2). */
export const CSI_ADMIN_ROUTES = {
  listSelections: "GET /api/v1/admin/integrations/csi/selections",
  upsertSelection: "PUT /api/v1/admin/integrations/csi/selections/:selectionId",
  deleteSelection: "DELETE /api/v1/admin/integrations/csi/selections/:selectionId",
  discover: "POST /api/v1/admin/integrations/csi/discover",
  preview: "POST /api/v1/admin/integrations/csi/preview",
  importSnapshot: "POST /api/v1/admin/integrations/csi/import",
  bindTeams: "POST /api/v1/admin/integrations/csi/bindings",
  listRuns: "GET /api/v1/admin/integrations/csi/selections/:selectionId/runs",
  setSchedule: "PUT /api/v1/admin/integrations/csi/selections/:selectionId/schedule",
} as const;
