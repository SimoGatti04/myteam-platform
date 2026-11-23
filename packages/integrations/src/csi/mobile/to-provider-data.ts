/** Convert a complete, already-parsed CSI mobile group into Core import data. */
import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import { mobileSourceReference, type MobileSourceScope } from "./identity.js";
import type { MobileMatchdayFacts } from "./types.js";
import type { MobileParticipant } from "./discovery.js";

export const CSI_MOBILE_NORMALIZATION_VERSION = "csi-mobile/v1";

export type MobileCoverage = "complete" | "incomplete" | "unknown";

export interface MobileFactsToProviderInput {
  readonly scope: MobileSourceScope;
  /** Optional source label for the Admin to confirm; never a final competition value. */
  readonly suggestedCompetitionName?: string;
  readonly participants: readonly MobileParticipant[];
  readonly matchdays: readonly MobileMatchdayFacts[];
  readonly coverage: {
    readonly participants: MobileCoverage;
    readonly calendar: MobileCoverage;
  };
  readonly observedAt: string;
}

export interface MobileProviderFact {
  readonly matchRef: string;
  /** Calendar date attested by the source, date-only. */
  readonly scheduledDate?: string;
  /** Venue name attested by the source (`CG_NOME`). */
  readonly venue?: string;
  readonly playedOn: string | null;
  readonly officiality: "confirmed";
  readonly score: {
    readonly homeRef: string;
    readonly awayRef: string;
    readonly homeScore: number;
    readonly awayScore: number;
  };
  readonly manifest: {
    readonly score: "complete";
    readonly goal: "unsupported";
    readonly yellow_card: "unsupported";
    readonly red_card: "unsupported";
  };
  readonly events: {
    readonly goal: readonly never[];
    readonly yellow_card: readonly never[];
    readonly red_card: readonly never[];
  };
}

export interface MobileProviderNormalizedData {
  readonly suggestedCompetitionName?: string;
  readonly participants: Array<{ ref: string; displayName: string; clubName?: string | null }>;
  readonly matches: Array<{
    ref: string;
    homeRef: string;
    awayRef: string;
    scheduledDate?: string;
    venue?: string;
    /** The mobile response has no attested status; Core persists this technical value. */
    status: "unknown";
  }>;
  readonly sourceReference: string;
  readonly provenance: {
    providerId: "csi-mobile";
    sourceSurface: "mobile-api";
    observedAt: string;
    parserVersion: typeof CSI_MOBILE_NORMALIZATION_VERSION;
  };
  readonly manifest: {
    participants: MobileCoverage;
    calendar: MobileCoverage;
    score: "complete" | "incomplete" | "unsupported";
    goal: "unsupported";
    yellow_card: "unsupported";
    red_card: "unsupported";
  };
  readonly officiality: { byMatch: Record<string, "unknown" | "confirmed"> };
  readonly facts?: readonly MobileProviderFact[];
}

export interface MobileFactsToProviderResult {
  readonly normalizedData: MobileProviderNormalizedData;
  readonly validAcquisition: boolean;
  readonly officiality: "unknown";
  readonly diagnostics: Diagnostic[];
  readonly stats: { participants: number; matchdays: number; matches: number; officialResults: number };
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

  const suggestedCompetitionName = input.suggestedCompetitionName?.trim();
  if (suggestedCompetitionName && suggestedCompetitionName.length > 120) {
    add(diagnostics, "mobile_competition_name_suggestion_too_long", "suggestedCompetitionName");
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
  const facts: MobileProviderFact[] = [];
  const officialityByMatch: Record<string, "unknown" | "confirmed"> = {};
  const seenMatchRefs = new Set<string>();
  let officialResults = 0;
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
      officialityByMatch[ref] = "unknown";
      const entry: MobileProviderNormalizedData["matches"][number] = {
        ref, homeRef, awayRef, status: "unknown",
      };
      const scheduledDate = match.calendarDateRaw.state === "present" ? dateOnly(match.calendarDateRaw.value) : null;
      if (scheduledDate !== null) entry.scheduledDate = scheduledDate;
      else if (match.calendarDateRaw.state === "present" && match.calendarDateRaw.value.trim() !== "") {
        // A value that claims a calendar date but cannot be parsed contradicts the
        // "calendar complete" manifest: fail closed instead of importing a partial
        // calendar silently.
        add(diagnostics, "mobile_calendar_date_unparsed", path, "error");
        valid = false;
      }
      const venueRaw = match.venueNameRaw.state === "present" ? match.venueNameRaw.value.trim() : null;
      if (venueRaw !== null && (venueRaw.length === 0 || venueRaw.length > 240)) {
        add(diagnostics, "mobile_venue_unparsed", `${path}.venueNameRaw`);
      }
      if ((venueRaw === null || venueRaw.length === 0) && match.venueAddressRaw.state === "present") {
        add(diagnostics, "mobile_venue_ambiguous", `${path}.venueNameRaw`);
      }
      const venue = venueRaw !== null && venueRaw.length > 0 && venueRaw.length <= 240 ? venueRaw : null;
      if (venue !== null) entry.venue = venue;
      matches.push(entry);
      if (match.kickoffTimeRaw.state === "present") {
        // `ORA_EFFETTIVA` is an effective kickoff time without an attested
        // timezone: it cannot become `scheduledTime` or a certain instant.
        add(diagnostics, "mobile_effective_kickoff_time_not_persisted", `${path}.kickoffTimeRaw`);
      }
      const playedOn = match.effectiveDateRaw.state === "present" ? dateOnly(match.effectiveDateRaw.value) : null;
      if (match.officialResult !== null) {
        officialResults += 1;
        officialityByMatch[ref] = "confirmed";
        if (playedOn === null) {
          // The score is attested but the effective date is not usable for the
          // forward-only cutoff: the apply records a per-match conflict.
          add(diagnostics, "mobile_effective_date_missing_for_official_result", `${path}.effectiveDateRaw`);
        }
        facts.push({
          matchRef: ref,
          ...(scheduledDate === null ? {} : { scheduledDate }),
          ...(venue === null ? {} : { venue }),
          playedOn,
          officiality: "confirmed",
          score: {
            homeRef, awayRef,
            homeScore: match.officialResult.homeScore,
            awayScore: match.officialResult.awayScore,
          },
          manifest: { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
          events: { goal: [], yellow_card: [], red_card: [] },
        });
      } else if (match.effectiveDateRaw.state === "present" && match.effectiveDateRaw.value.trim() !== ""
        && playedOn === null) {
        add(diagnostics, "mobile_effective_date_unparsed", `${path}.effectiveDateRaw`);
      }
    }
  }

  return {
    normalizedData: {
      ...(suggestedCompetitionName && suggestedCompetitionName.length <= 120 ? { suggestedCompetitionName } : {}),
      participants,
      matches,
      sourceReference,
      provenance: {
        providerId: "csi-mobile",
        sourceSurface: "mobile-api",
        observedAt: input.observedAt,
        parserVersion: CSI_MOBILE_NORMALIZATION_VERSION,
      },
      manifest: {
        participants: input.coverage.participants,
        calendar: input.coverage.calendar,
        score: facts.length > 0 ? "incomplete" : "unsupported",
        goal: "unsupported",
        yellow_card: "unsupported",
        red_card: "unsupported",
      },
      officiality: { byMatch: officialityByMatch },
      ...(facts.length > 0 ? { facts } : {}),
    },
    validAcquisition: valid,
    officiality: "unknown",
    diagnostics,
    stats: {
      participants: participants.length,
      matchdays: input.matchdays.length,
      matches: matches.length,
      officialResults,
    },
  };
}
