import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { normalizeTeamName } from "./normalize.js";
import { CSI_SOURCE_POLICY, validateSourceUrl } from "../security/url-policy.js";
import { csiGroupKey } from "./selection.js";
import type {
  CsiMatch,
  CsiResultStatus,
  CsiSnapshot,
  CsiStandingRow,
  CsiTeamIdNamespace,
  CsiTeamRef,
} from "../types.js";

export type CoreSourceStatus = "official" | "provisional" | "unmarked" | "unknown";
export type CoreCalendarStatus = CoreSourceStatus;
export type CoreMatchStatus = "scheduled" | "to_be_scheduled" | "postponed" | "cancelled" | "completed";

const CSI_CREST_HOSTS = [
  "static.centrosportivoitaliano.it",
  "cdncsi.csi-net.it",
  "tesseramento.csi-net.it",
] as const;
const CSI_CREST_POLICY = { ...CSI_SOURCE_POLICY, allowedHosts: [...CSI_SOURCE_POLICY.allowedHosts, ...CSI_CREST_HOSTS] };
export function isSafeCsiCrestUrl(value: string): boolean {
  if (value.length > 1000) return false;
  try { validateSourceUrl(value, CSI_CREST_POLICY); return true; } catch { return false; }
}

/**
 * A crest is usable only when it is an allowlisted CSI asset and is not the
 * provider's generic team placeholder. The placeholder is part of the source
 * payload, not a missing field, so it must be dropped before persistence.
 */
export function isUsableCsiCrestUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || !isSafeCsiCrestUrl(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.toLowerCase();
    return !pathname.endsWith('/sport_team_icon.png');
  } catch {
    return false;
  }
}

/** Structural mirror of contracts/src/csi-ingestion.ts; keep this DTO dependency-free. */
export interface CoreCsiSnapshotV1 {
  schemaVersion: 1;
  sourceId: "csi";
  parserVersion: string;
  sourceReference: string;
  observedAt: string;
  seasonId: string;
  competitionId: string;
  teams: Array<{ externalId: string; name: string; crestUrl?: string | null }>;
  matches: Array<{
    externalId: string;
    opponentExternalId: string;
    calendarStatus: CoreCalendarStatus;
    scheduledAt: string | null;
    venue?: string | null;
    status: CoreMatchStatus;
    result: null | {
      teamScore: number;
      opponentScore: number;
      status: CoreSourceStatus;
    };
  }>;
  standings: null | {
    status: CoreSourceStatus;
    rows: Array<{
      isOurTeam: boolean;
      opponentExternalId: string | null;
      rank: number;
      points: number;
      played: number;
      wins: number;
      draws: number;
      losses: number;
      goalsFor: number;
      goalsAgainst: number;
    }>;
  };
}

export interface CsiCoreMappingBindings {
  /** Explicit admin binding: source season path segment → Core season UUID. */
  season: { id: string; seasonSegment: string };
  /** Explicit admin binding: source competition/group → Core competition UUID. */
  competition: { id: string; competitionSegment: string; groupKey: string; expectedStandingsRows: number };
  /** Exact provider identity of the club represented by this MAPI instance. */
  ourTeam: { namespace: CsiTeamIdNamespace; value: string; confidence: "observed" | "derived" };
}

export type CsiCoreMappingResult =
  | { status: "mapped" | "review"; snapshot: CoreCsiSnapshotV1; diagnostics: Diagnostic[] }
  | { status: "rejected"; snapshot: null; diagnostics: Diagnostic[] };

interface TeamIdentity {
  externalId: string;
  namespace: CsiTeamIdNamespace;
  value: string;
  confidence: "observed" | "derived";
  name: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXPLICIT_OFFICIAL_HINT = /^(?:score|row):(?:omologat[oa]|ufficial[ei])$/i;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function addIssue(issues: Diagnostic[], code: string, severity: "info" | "warning" | "error", message: string, path?: string): void {
  issues.push(diagnostic(code, severity, message, path === undefined ? {} : { path }));
}

function parseIdentity(team: CsiTeamRef, path: string, issues: Diagnostic[]): TeamIdentity | null {
  const candidates = (team.identifiers ?? []).filter((item) => item.namespace === "team-slug");
  const distinct = new Map(candidates.map((item) => [`${item.value}\u0000${item.confidence}`, item]));
  if (distinct.size > 1) {
    addIssue(issues, "team_identity_ambiguous", "error", "Team has conflicting namespaced source identities", path);
    return null;
  }
  const candidate = [...distinct.values()][0];
  const value = candidate?.value ?? team.csiTeamId;
  const confidence = candidate?.confidence ?? team.idSource;
  if (!value || !confidence) {
    addIssue(issues, "team_identity_missing", "error", "Team lacks a namespaced source identifier and confidence", path);
    return null;
  }
  if (team.csiTeamId !== null && team.csiTeamId !== value) {
    addIssue(issues, "team_identity_collision", "error", "Identifier list conflicts with the parser team ID", path);
    return null;
  }
  if (confidence !== "observed" && confidence !== "derived") {
    addIssue(issues, "team_identity_confidence_invalid", "error", "Team identity confidence is unsupported", path);
    return null;
  }
  const externalId = `team-slug:${value}`;
  if (externalId.length > 160) {
    addIssue(issues, "team_external_id_too_long", "error", "Namespaced team identifier exceeds Core limit", path);
    return null;
  }
  if (!team.name.trim() || team.name.length > 120) {
    addIssue(issues, "team_name_invalid", "error", "Team name is empty or exceeds Core limit", path);
    return null;
  }
  return { externalId, namespace: "team-slug", value, confidence, name: team.name };
}

function sourceTeamFor(ref: CsiTeamRef, bySourceId: Map<string, TeamIdentity>, byName: Map<string, TeamIdentity>, path: string, issues: Diagnostic[]): TeamIdentity | null {
  if (ref.csiTeamId) {
    const found = bySourceId.get(ref.csiTeamId);
    if (found) return found;
    addIssue(issues, "match_team_unbound", "error", "Match team ID is absent from the bound roster", path);
    return null;
  }
  const key = normalizeTeamName(ref.name);
  const found = byName.get(key);
  if (found) {
    addIssue(issues, "match_team_id_missing", "error", "Match team has no source ID; name-only association is not accepted", path);
    return null;
  }
  addIssue(issues, "match_team_unbound", "error", "Match team cannot be resolved to the roster", path);
  return null;
}

function explicitOfficial(match: CsiMatch): boolean {
  return match.resultStatus === "official" &&
    !match.statusHints.includes("doc:faq-colour-convention") &&
    match.statusHints.some((hint) => EXPLICIT_OFFICIAL_HINT.test(hint));
}

function mapResultStatus(status: CsiResultStatus, match: CsiMatch, issues: Diagnostic[], path: string): CoreSourceStatus | null {
  if (status === "official") {
    if (explicitOfficial(match)) return "official";
    addIssue(issues, "official_result_without_explicit_marker", "warning", "Official parser label lacks a direct homologation marker; downgraded to unmarked", path);
    return "unmarked";
  }
  if (status === "provisional" || status === "unmarked" || status === "unknown") return status;
  return null;
}

function mapMatch(match: CsiMatch, index: number, ourTeamId: string, bySourceId: Map<string, TeamIdentity>, byName: Map<string, TeamIdentity>, issues: Diagnostic[]): CoreCsiSnapshotV1["matches"][number] | null {
  const path = `matches[${index}]`;
  const home = sourceTeamFor(match.home, bySourceId, byName, `${path}.home`, issues);
  const away = sourceTeamFor(match.away, bySourceId, byName, `${path}.away`, issues);
  if (!home || !away) return null;
  const isHome = home.externalId === ourTeamId;
  const isAway = away.externalId === ourTeamId;
  if (isHome && isAway) {
    addIssue(issues, "match_self_opponent", "error", "Both match sides resolve to the bound MAPI team", path);
    return null;
  }
  if (!isHome && !isAway) return null;

  if (!match.csiMatchId || match.idConfidence !== "observed") {
    addIssue(issues, "match_identity_missing", "error", "MAPI match lacks an observed CSI match ID", path);
    return null;
  }
  const externalId = `csi-match:${match.csiMatchId}`;
  if (externalId.length > 160) {
    addIssue(issues, "match_external_id_too_long", "error", "Namespaced match identifier exceeds Core limit", path);
    return null;
  }

  const opponentExternalId = isHome ? away.externalId : home.externalId;
  const teamScore = match.score === null ? null : isHome ? match.score.home : match.score.away;
  const opponentScore = match.score === null ? null : isHome ? match.score.away : match.score.home;
  let status: CoreMatchStatus;
  let result: CoreCsiSnapshotV1["matches"][number]["result"] = null;
  const kickoffIso = match.kickoff?.iso ?? null;
  const kickoffIsValid = kickoffIso !== null && RFC3339.test(kickoffIso) && Number.isFinite(Date.parse(kickoffIso));
  if (kickoffIso !== null && !kickoffIsValid) {
    addIssue(issues, "match_kickoff_invalid", "error", "Kickoff timestamp is not a valid RFC3339 date-time", `${path}.scheduledAt`);
    return null;
  }
  const scheduledAt = match.kickoff !== null && match.kickoff.time !== null && kickoffIsValid ? kickoffIso : null;

  if (match.score !== null) {
    if ([match.score.home, match.score.away].some((score) => !Number.isInteger(score) || score < 0 || score > 99)) {
      addIssue(issues, "match_score_invalid", "error", "Score is outside Core bounds", `${path}.result`);
      return null;
    }
    const resultStatus = mapResultStatus(match.resultStatus, match, issues, `${path}.result.status`);
    if (resultStatus === null) {
      addIssue(issues, "match_score_status_conflict", "error", "Scored match has a non-result source status", path);
      return null;
    }
    status = "completed";
    result = { teamScore: teamScore!, opponentScore: opponentScore!, status: resultStatus };
  } else if (match.resultStatus === "postponed" || match.resultStatus === "cancelled") {
    status = match.resultStatus;
  } else if (match.resultStatus === "scheduled") {
    status = scheduledAt === null ? "to_be_scheduled" : "scheduled";
  } else {
    addIssue(issues, "match_schedule_ambiguous", "error", "Unscored match lacks a complete, supported schedule/status", path);
    return null;
  }

  // This is provenance, not an integrity ambiguity: calendarStatus remains
  // unmarked, and the diagnostic must not block an otherwise coherent mapping.
  addIssue(issues, "calendar_authority_unmarked", "info", "Calendar authority is not independently asserted; calendarStatus remains unmarked", `${path}.calendarStatus`);
  if (match.resultStatus === "provisional" || match.resultStatus === "unmarked" || match.resultStatus === "unknown") {
    addIssue(issues, "match_result_not_official", "info", `Result source status is ${match.resultStatus}; status remains unchanged`, `${path}.result.status`);
  }

  let venue = match.venue?.trim() || null;
  if (venue && venue.length > 240) {
    addIssue(issues, "match_venue_too_long", "info", "Published venue exceeds the Core field limit and was omitted", `${path}.venue`);
    venue = null;
  }
  return {
    externalId,
    opponentExternalId,
    calendarStatus: "unmarked",
    scheduledAt,
    venue,
    status,
    result,
  };
}

function mapStandings(rows: CsiStandingRow[], status: CsiSnapshot["standingsStatus"], expectedStandingsRows: number, ourTeamId: string, bySourceId: Map<string, TeamIdentity>, byName: Map<string, TeamIdentity>, issues: Diagnostic[]): CoreCsiSnapshotV1["standings"] {
  if (status === "absent") {
    if (rows.length > 0) addIssue(issues, "standings_status_conflict", "error", "Standings are marked absent but contain rows", "standings");
    return null;
  }
  if (rows.length < 2 || rows.length > 100 || rows.length !== expectedStandingsRows) {
    addIssue(issues, "standings_incomplete", "error", "Core requires a complete standings table of 2–100 teams", "standings");
    return null;
  }
  const output: NonNullable<CoreCsiSnapshotV1["standings"]>["rows"] = [];
  for (const [index, row] of rows.entries()) {
    const path = `standings.rows[${index}]`;
    const team = sourceTeamFor(row.team, bySourceId, byName, `${path}.team`, issues);
    const numeric = [row.position, row.points, row.played, row.won, row.drawn, row.lost, row.goalsFor, row.goalsAgainst];
    if (!team || numeric.some((value) => value === null || !Number.isInteger(value) || value < 0) || row.position! < 1) {
      addIssue(issues, "standings_row_incomplete", "error", "Standing identity/rank/statistics are incomplete or outside Core bounds", path);
      continue;
    }
    output.push({
      isOurTeam: team.externalId === ourTeamId,
      opponentExternalId: team.externalId === ourTeamId ? null : team.externalId,
      rank: row.position!,
      points: row.points!,
      played: row.played!,
      wins: row.won!,
      draws: row.drawn!,
      losses: row.lost!,
      goalsFor: row.goalsFor!,
      goalsAgainst: row.goalsAgainst!,
    });
  }
  if (output.length !== rows.length || output.filter((row) => row.isOurTeam).length !== 1 || output.some((row, index) => index > 0 && row.rank < output[index - 1]!.rank)) {
    addIssue(issues, "standings_identity_or_order_invalid", "error", "Standings require every team, one MAPI team, and nondecreasing ranks", "standings");
    return null;
  }
  if (status === "unknown" || status === "provisional") {
    addIssue(issues, "standings_not_official", "info", `Standings source status is ${status}; the mapped status remains unchanged`, "standings.status");
  }
  // S9A carries provisional markers, but no independent direct homologation evidence. Never upgrade a parser label to official.
  const mappedStatus: CoreSourceStatus = status === "official"
    ? "unmarked"
    : rows.some((row) => row.provisionalMarker) && status !== "unknown"
      ? "provisional"
      : status;
  if (status === "official") {
    addIssue(issues, "official_standings_without_explicit_marker", "warning", "Standings lack a direct homologation marker; downgraded to unmarked", "standings.status");
  }
  return { status: mappedStatus, rows: output };
}

/**
 * Pure, fail-closed shape mapper. It does not authenticate provenance or make
 * this client-shaped DTO trusted: invoke only on a fresh snapshot produced by
 * the server-side CSI acquisition/parser after server verification.
 */
export function mapCsiSnapshotToCore(snapshot: CsiSnapshot, bindings: CsiCoreMappingBindings): CsiCoreMappingResult {
  const issues: Diagnostic[] = [];
  if (snapshot.schemaVersion !== 1 || snapshot.sourceId !== "csi-live") addIssue(issues, "provider_snapshot_invalid", "error", "Unsupported CSI snapshot source/schema");
  if (!UUID.test(bindings.season.id) || !UUID.test(bindings.competition.id) || !Number.isInteger(bindings.competition.expectedStandingsRows) || bindings.competition.expectedStandingsRows < 2 || bindings.competition.expectedStandingsRows > 100) addIssue(issues, "scope_binding_invalid", "error", "Season and competition require explicit Core UUID bindings");
  if (snapshot.locator.seasonSegment !== bindings.season.seasonSegment || snapshot.locator.competitionSegment !== bindings.competition.competitionSegment) {
    addIssue(issues, "scope_binding_mismatch", "error", "Source season/competition locator does not match admin bindings");
  }
  let sourceReference = "";
  let actualGroupKey = "";
  try {
    validateSourceUrl(snapshot.locator.url, CSI_SOURCE_POLICY);
    sourceReference = snapshot.locator.url;
    actualGroupKey = csiGroupKey(sourceReference);
  } catch {
    addIssue(issues, "source_reference_rejected", "error", "Source URL is outside the CSI HTTPS host policy", "sourceReference");
  }
  if (actualGroupKey && actualGroupKey !== bindings.competition.groupKey) addIssue(issues, "group_binding_mismatch", "error", "Opaque source group URL does not match its admin binding");
  if (!sourceReference || sourceReference.length > 1000) addIssue(issues, "source_reference_invalid", "error", "Source URL is missing or exceeds the Core DTO limit", "sourceReference");
  const observedAt = snapshot.fetchedAt;
  if (!RFC3339.test(observedAt) || !Number.isFinite(Date.parse(observedAt)) || !observedAt.endsWith("Z")) addIssue(issues, "observed_at_invalid", "error", "fetchedAt must be a valid UTC timestamp", "observedAt");
  const parserVersion = `${snapshot.parserProfile.id}@${snapshot.parserProfile.version}`;
  if (!snapshot.parserProfile.id || !snapshot.parserProfile.version || parserVersion.length > 80) addIssue(issues, "parser_version_invalid", "error", "Parser profile id/version is missing or too long", "parserVersion");
  if (snapshot.teams.length > 100 || snapshot.matches.length > 200) addIssue(issues, "snapshot_limit_exceeded", "error", "Provider snapshot exceeds Core item limits");

  for (const warning of snapshot.warnings) {
    if (warning.severity === "error") addIssue(issues, "parser_error", "error", "Parser reported a structural error", warning.path);
    else if (warning.code === "calendar_incomplete") addIssue(issues, "calendar_incomplete", "warning", "Parser detected a partial calendar; retain this preview for review only", warning.path);
  }

  const identities: TeamIdentity[] = [];
  snapshot.teams.forEach((team, index) => {
    const identity = parseIdentity(team, `teams[${index}]`, issues);
    if (identity) identities.push(identity);
  });
  const bySourceId = new Map<string, TeamIdentity>();
  const byName = new Map<string, TeamIdentity>();
  for (const identity of identities) {
    const previousId = bySourceId.get(identity.value);
    const nameKey = normalizeTeamName(identity.name);
    const previousName = byName.get(nameKey);
    if (previousId && (previousId.name !== identity.name || previousId.externalId !== identity.externalId)) {
      addIssue(issues, "team_source_id_collision", "error", "One source team ID resolves to conflicting roster rows", "teams");
    }
    if (previousName && previousName.externalId !== identity.externalId) {
      addIssue(issues, "team_name_collision", "error", "One normalized team name resolves to multiple source IDs", "teams");
    }
    if (previousId) {
      addIssue(issues, "team_external_id_collision", "error", "Duplicate provider team identity would duplicate a Core externalId", "teams");
    }
    bySourceId.set(identity.value, identity);
    byName.set(nameKey, identity);
  }
  const ourTeam = identities.find((team) => team.namespace === bindings.ourTeam.namespace && team.value === bindings.ourTeam.value && team.confidence === bindings.ourTeam.confidence);
  if (!ourTeam) addIssue(issues, "our_team_binding_unresolved", "error", "Admin-bound team namespace/value/confidence does not match the parsed roster", "ourTeam");

  const matches: CoreCsiSnapshotV1["matches"] = [];
  snapshot.matches.forEach((match, index) => {
    const mapped = mapMatch(match, index, ourTeam?.externalId ?? "", bySourceId, byName, issues);
    if (mapped) matches.push(mapped);
  });
  if (new Set(matches.map((match) => match.externalId)).size !== matches.length) addIssue(issues, "match_external_id_collision", "error", "Namespaced match IDs collide", "matches");
  if (identities.length > 100) addIssue(issues, "team_limit_exceeded", "error", "Core accepts at most 100 teams", "teams");
  if (identities.length !== bindings.competition.expectedStandingsRows) addIssue(issues, "team_roster_incomplete", "error", "Parsed team roster does not match the admin-bound competition size", "teams");
  if (matches.length > 200) addIssue(issues, "match_limit_exceeded", "error", "Core accepts at most 200 matches", "matches");

  const standings = mapStandings(snapshot.standings, snapshot.standingsStatus, bindings.competition.expectedStandingsRows, ourTeam?.externalId ?? "", bySourceId, byName, issues);
  if (issues.some((item) => item.severity === "error")) return { status: "rejected", snapshot: null, diagnostics: issues };

  const output: CoreCsiSnapshotV1 = {
    schemaVersion: 1,
    sourceId: "csi",
    parserVersion,
    sourceReference,
    observedAt,
    seasonId: bindings.season.id,
    competitionId: bindings.competition.id,
    teams: identities.map(({ externalId, name, value }) => {
      const sourceTeam = snapshot.teams.find((team) =>
        (team.identifiers ?? []).some((item) => item.namespace === "team-slug" && item.value === value)
        || team.csiTeamId === value,
      );
      let crestUrl: string | null = null;
      if (sourceTeam?.logoUrl) {
        if (isUsableCsiCrestUrl(sourceTeam.logoUrl)) crestUrl = sourceTeam.logoUrl;
        else addIssue(issues, "team_crest_url_rejected", "info", "Published team crest URL is outside the bounded CSI image-host policy", `teams.${externalId}.crestUrl`);
      }
      return { externalId, name, crestUrl };
    }),
    matches,
    standings,
  };
  return {
    status: issues.some((item) => item.severity === "warning") ? "review" : "mapped",
    snapshot: output,
    diagnostics: issues,
  };
}
