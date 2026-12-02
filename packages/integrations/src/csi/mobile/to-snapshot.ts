/**
 * Map observed mobile `mobile-api` facts onto the provider snapshot shape used by
 * the Core provider snapshot and automatic-apply pipeline.
 *
 * Only attested fields are mapped:
 * - teams: opaque mobile team code (namespaced `mobile:`), published name;
 * - matches: only our team's matches, kickoff from published `DD/MM/YYYY` +
 *   `HH:MM` in a caller-supplied time zone;
 * - result: only when the source flags the official result as inserted and both
 *   final scores are valid integers;
 * - calendarStatus is always `unmarked` (the source publishes no calendar
 *   officiality marker);
 * - standings stay null: the mobile classification publishes no rank, so no
 *   ranked table is produced.
 */
import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import { mobileSourceReference } from "./identity.js";
import { isUsableCsiCrestUrl } from "../crest.js";
import type { MobileMatchdayFacts } from "./types.js";

export interface MobileSnapshotScope {
  gruppo: string;
  campionato: string;
  girone: string;
  comitato: string;
}

export interface MobileToSnapshotInput {
  matchdays: readonly MobileMatchdayFacts[];
  scope: MobileSnapshotScope;
  /** Mobile team code of our team (`SQUADRA1`/`SQUADRA2` value). */
  ourTeamCode: string;
  seasonId: string;
  competitionId: string;
  observedAt: string;
  /** IANA zone used to interpret published wall-clock dates. */
  timeZone: string;
}

export interface SnapshotTeam {
  externalId: string;
  name: string;
  crestUrl: string | null;
}

export interface SnapshotMatch {
  externalId: string;
  opponentExternalId: string;
  calendarStatus: "unmarked";
  scheduledAt: string | null;
  status: "scheduled" | "to_be_scheduled" | "completed";
  result: { teamScore: number; opponentScore: number; status: "official" } | null;
}

export interface SnapshotOutput {
  schemaVersion: 1;
  sourceId: "csi";
  parserVersion: string;
  sourceReference: string;
  observedAt: string;
  seasonId: string;
  competitionId: string;
  teams: SnapshotTeam[];
  matches: SnapshotMatch[];
  standings: null;
}

export interface MobileSnapshotResult {
  snapshot: SnapshotOutput | null;
  diagnostics: Diagnostic[];
  stats: { matchdays: number; matches: number; ourMatches: number; officialResults: number };
}

const PARSER_VERSION = "csi-mobile-api/1";
const DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;

function add(diagnostics: Diagnostic[], code: string, path: string, severity: "warning" | "error" = "warning"): void {
  diagnostics.push(diagnostic(code, severity, code, { path }));
}

function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour) % 24,
    Number(values.minute),
    Number(values.second),
  );
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/** Interpret a published wall-clock date/time in `timeZone`, returning ISO UTC. */
export function publishedDateTimeToIso(dateRaw: string, timeRaw: string, timeZone: string): string | null {
  const dateMatch = DATE_RE.exec(dateRaw.trim());
  const timeMatch = TIME_RE.exec(timeRaw.trim());
  if (dateMatch === null || timeMatch === null) return null;
  const day = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const year = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour > 23 || minute > 59) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  const wallClock = Date.UTC(year, month - 1, day, hour, minute);
  let offset = zoneOffsetMinutes(new Date(wallClock), timeZone);
  let instant = wallClock - offset * 60_000;
  const corrected = zoneOffsetMinutes(new Date(instant), timeZone);
  if (corrected !== offset) {
    offset = corrected;
    instant = wallClock - offset * 60_000;
  }
  return new Date(instant).toISOString();
}

function intText(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value === "string" && /^\d{1,3}$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
  return null;
}

function fieldValue(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Convert parsed mobile matchdays into the provider snapshot shape.
 *
 * Returns `snapshot: null` when the data cannot honestly produce one (our team
 * not found, no match attributable to it, or a duplicated match code).
 */
export function mobileMatchdaysToSnapshot(input: MobileToSnapshotInput): MobileSnapshotResult {
  const diagnostics: Diagnostic[] = [];
  const ourTeam = input.ourTeamCode.trim();
  if (ourTeam.length === 0) {
    add(diagnostics, "mobile_our_team_code_missing", "ourTeamCode", "error");
    return { snapshot: null, diagnostics, stats: { matchdays: 0, matches: 0, ourMatches: 0, officialResults: 0 } };
  }
  const teams = new Map<string, SnapshotTeam>();
  const matches: SnapshotMatch[] = [];
  const seenCodes = new Set<string>();
  let totalMatches = 0;
  let officialResults = 0;
  let duplicate = false;

  for (const matchday of input.matchdays) {
    if (matchday.matches.state !== "present") continue;
    for (const match of matchday.matches.value) {
      totalMatches += 1;
      if (match.matchCode.state !== "present") {
        add(diagnostics, "mobile_match_code_missing", `giornate_list[${matchday.matchdayKey}]`);
        continue;
      }
      if (seenCodes.has(match.matchCode.value)) {
        duplicate = true;
        add(diagnostics, "mobile_duplicate_match_code", `giornate_list[${matchday.matchdayKey}]`, "error");
        continue;
      }
      seenCodes.add(match.matchCode.value);
      const home = match.home.identity.state === "present" ? match.home.identity.value.value : null;
      const away = match.away.identity.state === "present" ? match.away.identity.value.value : null;
      if (home === null || away === null || (home !== ourTeam && away !== ourTeam)) continue;
      const isHome = home === ourTeam;
      const opponentCode = isHome ? away : home;
      const opponentName = isHome
        ? match.away.name.state === "present" ? match.away.name.value : null
        : match.home.name.state === "present" ? match.home.name.value : null;
      if (opponentName === null) {
        add(diagnostics, "mobile_opponent_name_missing", `giornate_list[${matchday.matchdayKey}]`, "error");
        continue;
      }
      const opponentLogo = isHome
        ? (match.away.logo.state === "present" ? match.away.logo.value.trim() : null)
        : (match.home.logo.state === "present" ? match.home.logo.value.trim() : null);
      if (!teams.has(opponentCode)) {
        teams.set(opponentCode, {
          externalId: `mobile:${opponentCode}`,
          name: opponentName,
          crestUrl: opponentLogo && isUsableCsiCrestUrl(opponentLogo) ? opponentLogo : null,
        });
      }
      const dateRaw = match.effectiveDateRaw.state === "present"
        ? match.effectiveDateRaw.value
        : match.calendarDateRaw.state === "present" ? match.calendarDateRaw.value : null;
      const timeRaw = match.kickoffTimeRaw.state === "present" ? match.kickoffTimeRaw.value : null;
      const scheduledAt = dateRaw !== null && timeRaw !== null
        ? publishedDateTimeToIso(dateRaw, timeRaw, input.timeZone)
        : null;
      if (dateRaw !== null && scheduledAt === null) {
        add(diagnostics, "mobile_kickoff_unparsed", `giornate_list[${matchday.matchdayKey}]`);
      }
      const official = match.officialResult;
      let result: SnapshotMatch["result"] = null;
      if (official !== null) {
        const homeScore = official.homeScore;
        const awayScore = official.awayScore;
        result = {
          teamScore: isHome ? homeScore : awayScore,
          opponentScore: isHome ? awayScore : homeScore,
          status: "official",
        };
        officialResults += 1;
      }
      matches.push({
        externalId: match.matchCode.value,
        opponentExternalId: `mobile:${opponentCode}`,
        calendarStatus: "unmarked",
        scheduledAt,
        status: result !== null ? "completed" : scheduledAt !== null ? "scheduled" : "to_be_scheduled",
        result,
      });
    }
  }

  if (duplicate) {
    return { snapshot: null, diagnostics, stats: { matchdays: input.matchdays.length, matches: totalMatches, ourMatches: matches.length, officialResults } };
  }
  if (matches.length === 0) {
    add(diagnostics, "mobile_our_matches_missing", "giornate_list", "error");
    return { snapshot: null, diagnostics, stats: { matchdays: input.matchdays.length, matches: totalMatches, ourMatches: 0, officialResults: 0 } };
  }

  return {
    snapshot: {
      schemaVersion: 1,
      sourceId: "csi",
      parserVersion: PARSER_VERSION,
      sourceReference: mobileSourceReference(input.scope),
      observedAt: input.observedAt,
      seasonId: input.seasonId,
      competitionId: input.competitionId,
      teams: [...teams.values()],
      matches,
      standings: null,
    },
    diagnostics,
    stats: { matchdays: input.matchdays.length, matches: totalMatches, ourMatches: matches.length, officialResults },
  };
}
