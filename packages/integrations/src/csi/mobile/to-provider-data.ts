/** Convert a complete, already-parsed CSI mobile group into Core import data. */
import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import { isUsableCsiCrestUrl } from "../core-mapping.js";
import { mobileSourceReference, type MobileSourceScope } from "./identity.js";
import type { MobileMatchdayFacts } from "./types.js";
import type { MobileParticipant } from "./discovery.js";

export const CSI_MOBILE_NORMALIZATION_VERSION = "csi-mobile/v5";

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
  /** Core status attested by the source; a complete reported score marks it completed. */
  readonly status?: "scheduled" | "completed";
  readonly matchdayPhase?: "andata" | "ritorno";
  readonly matchdayNumber?: number;
  /** Display/schedule date: effective match date first, round calendar date as fallback. */
  readonly scheduledDate?: string;
  readonly scheduledTime?: string;
  /** Venue name attested by the source (`CG_NOME`). */
  readonly venue?: string;
  readonly playedOn: string | null;
  readonly officiality: "confirmed" | "unconfirmed" | "unknown";
  readonly score: {
    readonly homeRef: string;
    readonly awayRef: string;
    readonly homeScore: number;
    readonly awayScore: number;
  } | null;
  readonly manifest: {
    readonly score: "complete" | "unsupported";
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
  readonly participants: Array<{ ref: string; displayName: string; clubName?: string | null; logoRef?: string }>;
  readonly matches: Array<{
    ref: string;
    homeRef: string;
    awayRef: string;
    matchdayPhase?: "andata" | "ritorno";
    matchdayNumber?: number;
    scheduledDate?: string;
    scheduledTime?: string;
    venue?: string;
    providerResult?: {
      homeScore: number;
      awayScore: number;
      officiality: "confirmed" | "unconfirmed" | "unknown";
    };
    /**
     * Technical Core status. A date alone is scheduled; an official result is
     * completed. No other status is inferred from the source.
     */
    status: "scheduled" | "completed" | "unknown";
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
  readonly officiality: { byMatch: Record<string, "unknown" | "confirmed" | "unconfirmed"> };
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
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MATCHDAY_KEY_RE = /^(\d{1,3})([AR])$/i;

interface AttestedMatchday {
  readonly phase: "andata" | "ritorno";
  readonly number: number;
}

/** Require the key and its sibling phase field to attest the same round. */
function attestedMatchday(matchday: MobileMatchdayFacts): AttestedMatchday | null {
  const key = MATCHDAY_KEY_RE.exec(matchday.matchdayKey.trim());
  if (!key || matchday.matchdayCodeRaw.state !== "present") return null;
  const keyPhase = key[2]?.toUpperCase();
  const codePhase = matchday.matchdayCodeRaw.value.trim().toUpperCase();
  if (keyPhase !== codePhase || (keyPhase !== "A" && keyPhase !== "R")) return null;
  const number = Number(key[1]);
  if (!Number.isInteger(number) || number < 1 || number > 999) return null;
  return { phase: keyPhase === "A" ? "andata" : "ritorno", number };
}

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

/** Normalize the mobile matchday response into the Core import and fact contracts. */
export function mobileFactsToProviderNormalizedData(input: MobileFactsToProviderInput): MobileFactsToProviderResult {
  const diagnostics: Diagnostic[] = [];
  const sourceReference = mobileSourceReference(input.scope);
  const participants: MobileProviderNormalizedData["participants"] = [];
  const participantByRef = new Map<string, MobileParticipant>();
  const matchLogoByRef = new Map<string, string>();
  let valid = true;

  // E02 carries the same crest as E06 on live CSI responses. Keep it as a
  // fallback for older snapshots where the classification row omits LOGO.
  for (const matchday of input.matchdays) {
    if (matchday.matches.state !== "present") continue;
    for (const match of matchday.matches.value) {
      for (const team of [match.home, match.away]) {
        const ref = team.identity.state === "present" ? team.identity.value.value.trim() : "";
        const logo = team.logo.state === "present" ? team.logo.value.trim() : "";
        if (ref && logo && !matchLogoByRef.has(ref) && isUsableCsiCrestUrl(logo)) {
          matchLogoByRef.set(ref, logo);
        }
      }
    }
  }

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
    const sourceLogoRef = participant.logoUrl?.trim() ?? "";
    const fallbackLogoRef = matchLogoByRef.get(participant.code) ?? "";
    const logoRef = sourceLogoRef && isUsableCsiCrestUrl(sourceLogoRef) ? sourceLogoRef : fallbackLogoRef;
    if (sourceLogoRef && !isUsableCsiCrestUrl(sourceLogoRef)) {
      add(diagnostics, "mobile_team_logo_rejected", `participants[${index}].logoUrl`);
    }
    participants.push({
      ref: participant.code,
      displayName: participant.name,
      ...(participant.club === null ? {} : { clubName: participant.club }),
      ...(logoRef ? { logoRef } : {}),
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
  const officialityByMatch: Record<string, "unknown" | "confirmed" | "unconfirmed"> = {};
  const seenMatchRefs = new Set<string>();
  let officialResults = 0;
  for (const [dayIndex, matchday] of input.matchdays.entries()) {
    if (matchday.matches.state !== "present") {
      add(diagnostics, "mobile_matchday_matches_unavailable", `matchdays[${dayIndex}].matches`, "error");
      valid = false;
      continue;
    }
    const matchdayIdentity = attestedMatchday(matchday);
    const matchdayLooksStructured = MATCHDAY_KEY_RE.test(matchday.matchdayKey.trim())
      || matchday.matchdayCodeRaw.state === "present";
    if (matchdayIdentity === null && matchdayLooksStructured) {
      add(diagnostics, "mobile_matchday_not_attested", `matchdays[${dayIndex}]`);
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
        ...(matchdayIdentity === null ? {} : {
          matchdayPhase: matchdayIdentity.phase,
          matchdayNumber: matchdayIdentity.number,
        }),
      };
      // The row's effective date/time is the played or rescheduled kickoff.
      // Keep the round date only as a fallback; a date without a time remains
      // date-only and is never converted to midnight.
      const effectiveDateRaw = match.effectiveDateRaw.state === "present"
        ? match.effectiveDateRaw.value.trim()
        : "";
      const rowCalendarDate = match.calendarDateRaw.state === "present"
        ? match.calendarDateRaw.value.trim()
        : "";
      const matchdayCalendarDate = matchday.calendarDateRaw.state === "present"
        ? matchday.calendarDateRaw.value.trim()
        : "";
      const calendarDateRaw = rowCalendarDate || matchdayCalendarDate;
      const effectivePresent = effectiveDateRaw !== "";
      const effectiveDate = effectivePresent ? dateOnly(effectiveDateRaw) : null;
      const calendarDate = calendarDateRaw ? dateOnly(calendarDateRaw) : null;
      let scheduledDate: string | null = null;
      if (effectivePresent) {
        // An effective date that is present but unreadable is authoritative input
        // that contradicts the source. Do not silently replace it with the round
        // calendar date, and do not attach its time to a different day.
        if (effectiveDate === null) {
          add(diagnostics, "mobile_effective_date_unparsed", `${path}.effectiveDateRaw`, "error");
          valid = false;
        } else {
          scheduledDate = effectiveDate;
        }
      } else {
        scheduledDate = calendarDate;
        if (calendarDateRaw && calendarDate === null) {
          // The round calendar is complete by contract: an unparseable fallback
          // must fail closed instead of importing a partial calendar silently.
          add(diagnostics, "mobile_calendar_date_unparsed", path, "error");
          valid = false;
        }
      }
      if (scheduledDate !== null) entry.scheduledDate = scheduledDate;
      if (match.reportedResult !== null) {
        entry.status = "completed";
      } else if (scheduledDate !== null) {
        entry.status = "scheduled";
      }
      const kickoffTimeRaw = match.kickoffTimeRaw.state === "present" ? match.kickoffTimeRaw.value.trim() : "";
      const scheduledTime = kickoffTimeRaw && TIME_RE.test(kickoffTimeRaw) ? kickoffTimeRaw : null;
      if (kickoffTimeRaw && scheduledTime === null) {
        add(diagnostics, "mobile_effective_time_unparsed", `${path}.kickoffTimeRaw`);
      } else if (scheduledTime !== null && scheduledDate !== null) {
        entry.scheduledTime = scheduledTime;
      } else if (scheduledTime !== null) {
        add(diagnostics, "mobile_effective_time_without_date", `${path}.kickoffTimeRaw`);
      }
      if (match.reportedResult !== null) {
        entry.providerResult = { ...match.reportedResult, officiality: match.resultOfficiality };
      }
      const venueNameRaw = match.venueNameRaw.state === "present" ? match.venueNameRaw.value.trim() : null;
      const venueAddressRaw = match.venueAddressRaw.state === "present" ? match.venueAddressRaw.value.trim() : null;
      if (venueNameRaw !== null && venueNameRaw.length > 240) {
        add(diagnostics, "mobile_venue_unparsed", `${path}.venueNameRaw`);
      }
      if ((venueNameRaw === null || venueNameRaw.length === 0) && venueAddressRaw !== null && venueAddressRaw.length > 0) {
        add(diagnostics, "mobile_venue_ambiguous", `${path}.venueNameRaw`);
      }
      const venue = [venueNameRaw, venueAddressRaw]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(" — ");
      if (venue.length > 240) add(diagnostics, "mobile_venue_unparsed", `${path}.venueNameRaw`);
      const venueValue = venue.length > 0 && venue.length <= 240 ? venue : null;
      if (venueValue !== null) entry.venue = venueValue;
      matches.push(entry);
      const playedOn = effectiveDate;
      if (match.officialResult !== null) {
        officialResults += 1;
      }
      const resultOfficiality = match.resultOfficiality;
      officialityByMatch[ref] = resultOfficiality;
      // A complete snapshot carries schedule facts for every match. Numeric
      // reported scores are applied with officiality preserved in provenance.
      facts.push({
        matchRef: ref,
        ...(entry.status === "unknown" ? {} : { status: entry.status }),
        ...(matchdayIdentity === null ? {} : {
          matchdayPhase: matchdayIdentity.phase,
          matchdayNumber: matchdayIdentity.number,
        }),
        ...(scheduledDate === null ? {} : { scheduledDate }),
        ...(scheduledTime === null || scheduledDate === null ? {} : { scheduledTime }),
        ...(venueValue === null ? {} : { venue: venueValue }),
        playedOn,
        officiality: resultOfficiality === "confirmed" ? "confirmed" : resultOfficiality === "unconfirmed" ? "unconfirmed" : "unknown",
        score: match.reportedResult === null ? null : {
          homeRef, awayRef,
          homeScore: match.reportedResult.homeScore,
          awayScore: match.reportedResult.awayScore,
        },
        manifest: {
          score: match.reportedResult === null ? "unsupported" : "complete",
          goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported",
        },
        events: { goal: [], yellow_card: [], red_card: [] },
      });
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
