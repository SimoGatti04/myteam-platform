/** Convert a complete, already-parsed CSI mobile group into Core import data. */
import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import { mobileSourceReference, type MobileSourceScope } from "./identity.js";
import type { MobileMatchdayFacts } from "./types.js";
import type { MobileParticipant } from "./discovery.js";

export type ProviderCompetitionCategory = "league" | "cup" | "tournament" | "friendly" | "other";
export type MobileCoverage = "complete" | "incomplete" | "unknown";

export interface MobileFactsToProviderInput {
  readonly scope: MobileSourceScope;
  readonly competition: {
    readonly name: string;
    readonly category: ProviderCompetitionCategory;
    /** Supplied by an explicit, approved mapping; never inferred from CSI labels. */
    readonly isOfficial: boolean;
  };
  readonly participants: readonly MobileParticipant[];
  readonly matchdays: readonly MobileMatchdayFacts[];
  readonly coverage: {
    readonly participants: MobileCoverage;
    readonly calendar: MobileCoverage;
  };
  readonly observedAt: string;
}

export interface MobileProviderNormalizedData {
  readonly competition: MobileFactsToProviderInput["competition"];
  readonly participants: Array<{ ref: string; displayName: string; clubName?: string | null }>;
  readonly matches: Array<{
    ref: string;
    homeRef: string;
    awayRef: string;
    scheduledDate?: string;
  }>;
  readonly sourceReference: string;
  readonly provenance: {
    providerId: "csi-mobile";
    sourceSurface: "mobile-api";
    observedAt: string;
    parserVersion: "csi-mobile/v1";
  };
  readonly manifest: {
    participants: MobileCoverage;
    calendar: MobileCoverage;
    score: "unsupported";
    goal: "unsupported";
    yellow_card: "unsupported";
    red_card: "unsupported";
  };
  readonly officiality: { byMatch: Record<string, "unknown"> };
}

export interface MobileFactsToProviderResult {
  readonly normalizedData: MobileProviderNormalizedData;
  readonly validAcquisition: boolean;
  readonly officiality: "unknown";
  readonly diagnostics: Diagnostic[];
  readonly stats: { participants: number; matchdays: number; matches: number; officialResultsDeferred: number };
}

const DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function dateOnly(value: string): string | null {
  const match = DATE_RE.exec(value.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function add(diagnostics: Diagnostic[], code: string, path: string, severity: Diagnostic["severity"] = "warning"): void {
  diagnostics.push(diagnostic(code, severity, code, { path }));
}

/**
 * Normalize only the Core import contract. Official home/away scores are kept
 * out of `facts` until the provider-apply contract can represent their side
 * orientation for third-party matches as well as the selected team.
 */
export function mobileFactsToProviderNormalizedData(input: MobileFactsToProviderInput): MobileFactsToProviderResult {
  const diagnostics: Diagnostic[] = [];
  const sourceReference = mobileSourceReference(input.scope);
  const participants: MobileProviderNormalizedData["participants"] = [];
  const participantByRef = new Map<string, MobileParticipant>();
  let valid = true;

  if (!input.competition.name.trim()) {
    add(diagnostics, "mobile_competition_name_missing", "competition.name", "error");
    valid = false;
  }
  if (!input.observedAt.trim() || Number.isNaN(Date.parse(input.observedAt))) {
    add(diagnostics, "mobile_observed_at_invalid", "observedAt", "error");
    valid = false;
  }
  for (const [index, participant] of input.participants.entries()) {
    if (!participant.code.trim() || !participant.name.trim() || participantByRef.has(participant.code)) {
      add(diagnostics, "mobile_participant_invalid_or_duplicate", `participants[${index}]`, "error");
      valid = false;
      continue;
    }
    participantByRef.set(participant.code, participant);
    participants.push({
      ref: participant.code,
      displayName: participant.name,
      ...(participant.club === null ? {} : { clubName: participant.club }),
    });
  }
  if (participants.length < 2) {
    add(diagnostics, "mobile_participants_incomplete", "participants", "error");
    valid = false;
  }
  if (input.coverage.participants !== "complete") {
    add(diagnostics, "mobile_participant_coverage_incomplete", "participants", "error");
    valid = false;
  }
  if (input.coverage.calendar !== "complete") {
    add(diagnostics, "mobile_calendar_coverage_incomplete", "matchdays", "error");
    valid = false;
  }

  const matches: MobileProviderNormalizedData["matches"] = [];
  const seenMatchRefs = new Set<string>();
  let officialResultsDeferred = 0;
  for (const [dayIndex, matchday] of input.matchdays.entries()) {
    if (matchday.matches.state !== "present") {
      add(diagnostics, "mobile_matchday_matches_unavailable", `matchdays[${dayIndex}].matches`, "error");
      valid = false;
      continue;
    }
    for (const [matchIndex, match] of matchday.matches.value.entries()) {
      const path = `matchdays[${dayIndex}].matches[${matchIndex}]`;
      const ref = match.matchCode.state === "present" ? match.matchCode.value : null;
      const homeRef = match.home.identity.state === "present" ? match.home.identity.value.value : null;
      const awayRef = match.away.identity.state === "present" ? match.away.identity.value.value : null;
      if (!ref?.trim() || seenMatchRefs.has(ref) || !homeRef || !awayRef || homeRef === awayRef
        || !participantByRef.has(homeRef) || !participantByRef.has(awayRef)) {
        add(diagnostics, "mobile_match_identity_or_participant_invalid", path, "error");
        valid = false;
        continue;
      }
      seenMatchRefs.add(ref);
      // Core currently infers scheduled/to_be_scheduled when source status is
      // absent. The mobile response has no attested status field, so do not
      // mark this snapshot importable until that implicit inference is resolved.
      add(diagnostics, "mobile_match_status_not_attested", `${path}.status`, "error");
      valid = false;
      const entry: MobileProviderNormalizedData["matches"][number] = { ref, homeRef, awayRef };
      const scheduledDate = match.calendarDateRaw.state === "present" ? dateOnly(match.calendarDateRaw.value) : null;
      if (scheduledDate !== null) entry.scheduledDate = scheduledDate;
      else if (match.calendarDateRaw.state === "present" && match.calendarDateRaw.value.trim() !== "") {
        add(diagnostics, "mobile_calendar_date_unparsed", path);
      }
      matches.push(entry);
      if (match.effectiveDateRaw.state === "present" || match.kickoffTimeRaw.state === "present"
        || match.venueNameRaw.state === "present" || match.venueAddressRaw.state === "present") {
        add(diagnostics, "mobile_effective_match_fields_not_persisted", path);
      }
      if (match.officialResult !== null) {
        officialResultsDeferred += 1;
        add(diagnostics, "mobile_official_score_deferred_orientation_contract", `${path}.officialResult`);
      }
    }
  }

  const byMatch = Object.fromEntries(matches.map((match) => [match.ref, "unknown" as const]));
  return {
    normalizedData: {
      competition: { ...input.competition },
      participants,
      matches,
      sourceReference,
      provenance: {
        providerId: "csi-mobile",
        sourceSurface: "mobile-api",
        observedAt: input.observedAt,
        parserVersion: "csi-mobile/v1",
      },
      manifest: {
        participants: input.coverage.participants,
        calendar: input.coverage.calendar,
        score: "unsupported",
        goal: "unsupported",
        yellow_card: "unsupported",
        red_card: "unsupported",
      },
      officiality: { byMatch },
    },
    validAcquisition: valid,
    officiality: "unknown",
    diagnostics,
    stats: {
      participants: participants.length,
      matchdays: input.matchdays.length,
      matches: matches.length,
      officialResultsDeferred,
    },
  };
}
