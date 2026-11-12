import { diagnostic, sortDiagnostics, type Diagnostic } from "../diagnostics.js";
import { IntegrationError } from "../errors.js";
import type { SourceUrlPolicy } from "../security/url-policy.js";
import type {
  CsiLocator,
  CsiSourceSelection,
  CsiTeamIdNamespace,
  CsiTeamIdentifier,
  CsiTeamRef,
} from "../types.js";
import type { GroupOption } from "./discovery.js";
import { canonicalTeamSlug } from "./ids.js";
import { bindingKey, teamIdentifiers } from "./matching.js";
import { normalizeTeamName, normalizeText } from "./normalize.js";
import {
  createCsiSourceSelection,
  validateCsiSourceSelection,
  type CsiSelectionDraft,
} from "./selection.js";
import { canonicalJson, sha256Hex } from "./snapshot.js";

/**
 * Guided discovery → group → MAPI team binding.
 *
 * The admin flow this contract serves (owner decision, 2026-11-09):
 *   1. discovery lists seasons and groups from a public page (one request);
 *   2. the admin picks one group;
 *   3. the candidate list is derived from the *same parsed group page* the sync
 *      would parse — no second fetch, no second parser;
 *   4. the admin picks the MAPI team among those candidates;
 *   5. the binding persists the canonical group URL (opaque `j` included), the
 *      local Core season/competition ids and the selected CSI team identifier.
 *
 * Everything here is pure and fixture-driven: it never fetches, never persists
 * and never decides. A binding is only valid with an explicit administrator
 * choice; ambiguous or missing identifiers are reported, never resolved.
 *
 * Subsequent syncs use `bindingToSyncLocator()` — the persisted group URL — and
 * therefore never repeat discovery. Discovery runs again only on an explicit
 * refresh or when a persisted source is invalidated.
 */

export const CSI_BINDING_SCHEMA_VERSION = 1;

const TEAM_NAMESPACES: readonly CsiTeamIdNamespace[] = ["team-slug", "daily-composite", "crest-file"];
const TEAM_SLUG_VALUE = /^s\d{1,9}$/i;

export interface CsiGroupTeamCandidate {
  /** Team name exactly as published on the group page. */
  name: string;
  /** Canonical team slug (`S0276` → `S276`), or null when the page printed none. */
  teamSlug: string | null;
  /** How `teamSlug` was obtained; null when the page published no identifier. */
  slugConfidence: "observed" | "derived" | null;
  /** Every identifier read, each in its own namespace; never merged. */
  identifiers: CsiTeamIdentifier[];
  /** Namespace-qualified keys (`team-slug:S101`), safe to persist as matcher bindings. */
  teamKeys: string[];
  /** Absolute crest URL when published. Never fetched automatically. */
  logoUrl: string | null;
}

export interface CsiTeamCandidatesResult {
  candidates: CsiGroupTeamCandidate[];
  diagnostics: Diagnostic[];
}

/**
 * Derives the selectable team list from an already-parsed group page.
 *
 * The caller passes `ParsedCompetition.teams` (or the snapshot teams) it just
 * parsed for the same response, so the team list and the match data come from
 * one acquisition. Nothing is matched to a local team here: candidate ≠ binding.
 */
export function buildCsiGroupTeamCandidates(teams: readonly CsiTeamRef[]): CsiTeamCandidatesResult {
  const diagnostics: Diagnostic[] = [];
  const candidates: CsiGroupTeamCandidate[] = [];
  const keysToTeams = new Map<string, Set<string>>();
  const seenExact = new Set<string>();

  teams.forEach((team, index) => {
    const identifiers = teamIdentifiers(team);
    const slugIdentifier = identifiers.find((entry) => entry.namespace === "team-slug") ?? null;
    const teamKeys: string[] = [];
    for (const identifier of identifiers) {
      const key = bindingKey(identifier.namespace, identifier.value);
      if (!teamKeys.includes(key)) teamKeys.push(key);
    }

    const normalizedName = normalizeTeamName(team.name);
    const exactKey = `${normalizedName}\u0000${teamKeys.slice().sort().join(",")}`;
    if (seenExact.has(exactKey)) return;
    seenExact.add(exactKey);

    if (teamKeys.length === 0) {
      diagnostics.push(
        diagnostic(
          "binding_candidate_without_identifier",
          "warning",
          "Team has no identifier; it cannot be bound until the source publishes one",
          { path: `teams[${index}]`, value: team.name },
        ),
      );
    }
    for (const key of teamKeys) {
      const owners = keysToTeams.get(key) ?? new Set<string>();
      owners.add(normalizedName);
      keysToTeams.set(key, owners);
    }

    candidates.push({
      name: team.name,
      teamSlug: slugIdentifier === null ? null : canonicalTeamSlug(slugIdentifier.value),
      slugConfidence: slugIdentifier === null ? null : slugIdentifier.confidence,
      identifiers,
      teamKeys,
      logoUrl: team.logoUrl,
    });
  });

  // One key claimed by two differently named teams is an identity collision:
  // the admin cannot resolve it from the page, so it is reported as an error.
  for (const [key, owners] of [...keysToTeams.entries()].sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (owners.size > 1) {
      diagnostics.push(
        diagnostic(
          "binding_candidate_duplicate_key",
          "error",
          "One identifier is claimed by two different teams; the group page is internally inconsistent",
          { path: "teams", value: key },
        ),
      );
    }
  }

  return { candidates, diagnostics: sortDiagnostics(diagnostics) };
}

/** Exact-name or exact-key lookup. Returns 0, 1 or many: the admin chooses. */
export function findCsiTeamCandidates(
  candidates: readonly CsiGroupTeamCandidate[],
  query: { name?: string; teamKey?: string },
): CsiGroupTeamCandidate[] {
  const name = query.name === undefined ? null : normalizeTeamName(query.name);
  const key = query.teamKey === undefined ? null : query.teamKey.trim();
  return candidates.filter(
    (candidate) =>
      (name !== null && normalizeTeamName(candidate.name) === name) ||
      (key !== null && candidate.teamKeys.includes(key)),
  );
}

export interface CsiLocalScope {
  /** Local Core season id. Resolved by the admin; never inferred from the source. */
  seasonId: string;
  /** Local Core competition id. */
  competitionId: string;
}

export interface CsiGroupBindingDraft {
  /** Group picked by the admin; validated and canonicalised like any selection. */
  selection: CsiSelectionDraft;
  local: CsiLocalScope;
  /** CSI team the admin picked from the candidate list of that same group page. */
  ourTeam: {
    namespace: CsiTeamIdNamespace;
    /** Raw value as published (never re-encoded by us). */
    value: string;
    /** Local MAPI team chosen by the admin. */
    localTeamId: string;
    /** Name as published, kept for audit only — never used to match. */
    teamName?: string | null;
  };
}

export interface CsiGroupBinding {
  schemaVersion: typeof CSI_BINDING_SCHEMA_VERSION;
  sourceId: string;
  /** Group identity: canonical URL with the opaque token, plus token-free key. */
  selection: CsiSourceSelection;
  local: CsiLocalScope;
  ourTeam: {
    namespace: CsiTeamIdNamespace;
    value: string;
    /** Matcher key (`namespace:canonical value`); the only key the importer reads. */
    teamKey: string;
    localTeamId: string;
    /** Only an administrator choice can make a binding; there is no `auto`. */
    resolution: "admin-confirmed";
    teamNameAtBinding: string | null;
  };
  /** Safe digest for logs and idempotency: no token, no URL. */
  fingerprint: string;
}

export interface CsiGroupBindingResult {
  binding: CsiGroupBinding;
  diagnostics: Diagnostic[];
}

function invalid(message: string, details: Record<string, unknown>): never {
  throw new IntegrationError("configuration_invalid", message, { details });
}

function requireText(value: string | null | undefined, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`Binding field ${field} is required`, { field });
  }
  return value.trim();
}

export function bindingFingerprint(input: {
  sourceId: string;
  groupKey: string;
  seasonSegment: string;
  competitionSegment: string;
  local: CsiLocalScope;
  ourTeam: { teamKey: string; localTeamId: string };
}): string {
  return `sha256:${sha256Hex(
    canonicalJson({
      sourceId: input.sourceId,
      groupKey: input.groupKey,
      seasonSegment: input.seasonSegment,
      competitionSegment: input.competitionSegment,
      seasonId: input.local.seasonId,
      competitionId: input.local.competitionId,
      teamKey: input.ourTeam.teamKey,
      localTeamId: input.ourTeam.localTeamId,
    }),
  )}`;
}

/**
 * Validates and normalises a persisted group + team binding.
 *
 * Fails closed (`configuration_invalid`) on anything structural; the caller
 * must not persist a binding it could not construct. Semantic doubts (an
 * identifier the page did not publish, a group page not in the discovery list)
 * are returned as diagnostics by `validateCsiGroupBinding`, not silently fixed.
 */
export function createCsiGroupBinding(
  draft: CsiGroupBindingDraft,
  policy: SourceUrlPolicy,
): CsiGroupBindingResult {
  if (!TEAM_NAMESPACES.includes(draft.ourTeam.namespace)) {
    invalid("Unknown team identifier namespace", { field: "ourTeam.namespace" });
  }
  const seasonId = requireText(draft.local.seasonId, "local.seasonId");
  const competitionId = requireText(draft.local.competitionId, "local.competitionId");
  const localTeamId = requireText(draft.ourTeam.localTeamId, "ourTeam.localTeamId");
  const rawValue = requireText(draft.ourTeam.value, "ourTeam.value");
  if (draft.ourTeam.namespace === "team-slug" && !TEAM_SLUG_VALUE.test(rawValue)) {
    invalid("A team-slug binding must carry an observed CSI slug, e.g. S276", {
      field: "ourTeam.value",
      value: rawValue,
    });
  }

  const { selection, diagnostics } = createCsiSourceSelection(draft.selection, policy);
  const teamKey = bindingKey(draft.ourTeam.namespace, rawValue);
  const binding: CsiGroupBinding = {
    schemaVersion: CSI_BINDING_SCHEMA_VERSION,
    sourceId: selection.sourceId,
    selection,
    local: { seasonId, competitionId },
    ourTeam: {
      namespace: draft.ourTeam.namespace,
      value: rawValue,
      teamKey,
      localTeamId,
      resolution: "admin-confirmed",
      teamNameAtBinding: draft.ourTeam.teamName?.trim() ?? null,
    },
    fingerprint: "",
  };
  binding.fingerprint = bindingFingerprint({
    sourceId: binding.sourceId,
    groupKey: selection.groupKey,
    seasonSegment: selection.seasonSegment,
    competitionSegment: selection.competitionSegment,
    local: binding.local,
    ourTeam: binding.ourTeam,
  });

  const extra: Diagnostic[] = [];
  if (binding.ourTeam.teamNameAtBinding === null) {
    extra.push(
      diagnostic(
        "binding_team_name_missing",
        "info",
        "No source team name recorded; the binding stays keyed by identifier only",
        { path: "ourTeam.teamName" },
      ),
    );
  }
  return { binding, diagnostics: sortDiagnostics([...diagnostics, ...extra]) };
}

export interface ValidateCsiGroupBindingOptions {
  /**
   * Teams parsed from the *same* group page the binding points at. When
   * supplied, the bound identifier must appear on exactly one of them: a key
   * the page does not publish, or one shared by two teams, is an error.
   */
  observedTeams?: readonly CsiTeamRef[];
  /** Groups offered by discovery. When supplied, the stored URL must be one of them. */
  discoveredGroups?: readonly GroupOption[];
}

/** Re-validates a stored binding before a sync or after a policy change. */
export function validateCsiGroupBinding(
  binding: CsiGroupBinding,
  policy: SourceUrlPolicy,
  options: ValidateCsiGroupBindingOptions = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (binding.schemaVersion !== CSI_BINDING_SCHEMA_VERSION) {
    diagnostics.push(
      diagnostic("binding_unsupported_schema", "error", "Unsupported binding schema version", {
        path: "schemaVersion",
        value: String(binding.schemaVersion),
      }),
    );
    return diagnostics;
  }

  diagnostics.push(...validateCsiSourceSelection(binding.selection, policy));

  if (binding.local.seasonId.trim().length === 0 || binding.local.competitionId.trim().length === 0) {
    diagnostics.push(
      diagnostic("binding_local_scope_missing", "error", "Binding has no local season/competition id", {
        path: "local",
      }),
    );
  }
  if (binding.ourTeam.resolution !== "admin-confirmed") {
    diagnostics.push(
      diagnostic("binding_not_admin_confirmed", "error", "Binding was not confirmed by an administrator", {
        path: "ourTeam.resolution",
      }),
    );
  }
  const expectedKey = bindingKey(binding.ourTeam.namespace, binding.ourTeam.value);
  if (expectedKey !== binding.ourTeam.teamKey) {
    diagnostics.push(
      diagnostic("binding_team_key_mismatch", "error", "Stored team key does not match the stored identifier", {
        path: "ourTeam.teamKey",
      }),
    );
  }

  if (options.discoveredGroups !== undefined) {
    const canonical = new Set(
      options.discoveredGroups.map((group) => group.href.replace(/&+$/, "")),
    );
    if (!canonical.has(binding.selection.groupUrl)) {
      diagnostics.push(
        diagnostic(
          "binding_group_not_discovered",
          "error",
          "Stored group URL is not one of the groups the live discovery offered",
          { path: "selection.groupUrl" },
        ),
      );
    }
  }

  if (options.observedTeams !== undefined) {
    const owners = options.observedTeams.filter((team) =>
      teamIdentifiers(team).some(
        (identifier) => bindingKey(identifier.namespace, identifier.value) === binding.ourTeam.teamKey,
      ),
    );
    if (owners.length === 0) {
      diagnostics.push(
        diagnostic(
          "binding_team_identifier_not_observed",
          "error",
          "Bound identifier does not appear on the group page",
          { path: "ourTeam.value", value: binding.ourTeam.value },
        ),
      );
    } else if (owners.length > 1) {
      diagnostics.push(
        diagnostic(
          "binding_team_identifier_ambiguous",
          "error",
          "Bound identifier is claimed by more than one team on the page",
          { path: "ourTeam.value", value: binding.ourTeam.value },
        ),
      );
    }
  }

  return sortDiagnostics(diagnostics);
}

export interface CsiGroupFilter {
  /** Season path segment, e.g. `26`. Exact match only. */
  seasonSegment?: string | null;
  /** Competition path segment, e.g. `C203`. Exact, case-insensitive. */
  competitionSegment?: string | null;
  /** Category label as published, compared case-insensitively. */
  category?: string | null;
  /** Group label as published, compared case-insensitively. */
  label?: string | null;
}

/**
 * Label comparison form. `normalizeText` is used, not `normalizeTeamName`: the
 * team form drops single-character tokens, which would collapse `Girone A` and
 * `Girone B` onto the same group and make a filter look decisive when it is not.
 */
function fold(value: string): string {
  return normalizeText(value);
}

function pathSegments(href: string): string[] | null {
  try {
    return new URL(href).pathname.split("/").filter((segment) => segment.length > 0);
  } catch {
    return null;
  }
}

/**
 * Narrows the discovered groups to the admin's season/competition choice.
 *
 * It filters, it never selects: a single remaining candidate is still returned
 * as a list with an explicit diagnostic, because binding requires the admin's
 * confirmation and the token must stay visible to them.
 */
export function filterCsiGroups(
  groups: readonly GroupOption[],
  filter: CsiGroupFilter,
): { groups: GroupOption[]; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const season = filter.seasonSegment?.trim() ?? null;
  const competition = filter.competitionSegment?.trim() ?? null;
  const category = filter.category === null || filter.category === undefined ? null : fold(filter.category);
  const label = filter.label === null || filter.label === undefined ? null : fold(filter.label);

  const matched = groups.filter((group) => {
    if (season === null && competition === null && category === null && label === null) return true;
    const segments = pathSegments(group.href);
    if (segments === null) return false;
    if (season !== null && !segments.includes(season)) return false;
    if (competition !== null && !segments.some((segment) => segment.toLowerCase() === competition.toLowerCase())) {
      return false;
    }
    if (category !== null && (group.category === null || fold(group.category) !== category)) return false;
    if (label !== null && fold(group.label) !== label) return false;
    return true;
  });

  if (matched.length === 0) {
    diagnostics.push(
      diagnostic(
        "binding_group_filter_empty",
        "warning",
        "No discovered group matches the requested season/competition",
        { path: "groups" },
      ),
    );
  } else if (matched.length === 1) {
    diagnostics.push(
      diagnostic(
        "binding_single_group_candidate",
        "info",
        "One group matches; the administrator still has to confirm the binding",
        { path: "groups" },
      ),
    );
  }
  return { groups: matched, diagnostics: sortDiagnostics(diagnostics) };
}

/**
 * Locator for a normal sync of a persisted binding.
 *
 * This is the "no repeated discovery" guarantee: the URL comes from the stored
 * selection, not from a fresh crawl. `runCsiSync()` re-validates it against the
 * source policy anyway.
 */
export function bindingToSyncLocator(binding: CsiGroupBinding): CsiLocator {
  return {
    sourceId: binding.selection.sourceId,
    seasonLabel: binding.selection.seasonLabel,
    seasonSegment: binding.selection.seasonSegment,
    regionSlug: binding.selection.regionSlug,
    committeeSlug: binding.selection.committeeSlug,
    disciplineSlug: binding.selection.disciplineSlug,
    competitionSegment: binding.selection.competitionSegment,
    groupLabel: binding.selection.groupLabel,
    url: binding.selection.groupUrl,
  };
}
