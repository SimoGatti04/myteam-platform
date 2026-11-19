import type { Diagnostic } from "./diagnostics.js";

/**
 * Domain model of a CSI competition snapshot.
 *
 * These types are intentionally provider-shaped: they describe what the source
 * publishes, not the local database model. Mapping to platform entities happens
 * in `import-plan.ts` and is subject to ADR-0008 source hierarchy.
 */

/**
 * Result status exactly as far as the source allows it to be asserted.
 *
 * The live CSI portal labels a score only through a CSS class and publishes a
 * page-wide disclaimer ("i dati sono da ritenersi ufficiosi sino ad avvenuta
 * omologazione"). It never states, per match, that a result is homologated.
 * The vocabulary therefore separates what is *said* from what is *inferred*:
 *
 * - `scheduled`  — no score yet and the kickoff is not in the past;
 * - `provisional`— a score exists and the source marks it as such (red class);
 * - `unmarked`   — a score exists and the source adds no marker. **Not**
 *                  `official`: absence of a marker is not an assertion;
 * - `official`   — reserved for a source that explicitly asserts homologation.
 *                  The live profile has no selector for it and never emits it;
 * - `postponed` / `cancelled` — explicit source wording, when present;
 * - `unknown`    — no score and no future kickoff to justify `scheduled`.
 *
 * Consumers must publish `official` only. Anything else is blocked by ADR-0008
 * source hierarchy until an administrator decides otherwise.
 */
export type CsiResultStatus =
  | "scheduled"
  | "provisional"
  | "unmarked"
  | "official"
  | "postponed"
  | "cancelled"
  | "unknown";

/** Every status the parser can emit, in documentation order. */
export const RESULT_STATUS_VOCABULARY: readonly CsiResultStatus[] = [
  "scheduled",
  "provisional",
  "unmarked",
  "official",
  "postponed",
  "cancelled",
  "unknown",
];

/** Statuses that a consumer may publish without an administrative decision. */
export const PUBLISHABLE_RESULT_STATUSES: readonly CsiResultStatus[] = ["official"];

export function isPublishableResultStatus(status: CsiResultStatus): boolean {
  return PUBLISHABLE_RESULT_STATUSES.includes(status);
}

export type IdConfidence = "observed" | "derived";

/**
 * Namespace an observed identifier belongs to. Namespaces are **not**
 * interchangeable: the portal publishes them on different page types and never
 * shows two of them for the same team, so no key may be translated into
 * another without an administrator's explicit binding (see
 * `docs/spikes/csi-s3c-integration-preparation.md`).
 */
export type CsiTeamIdNamespace =
  /** Team slug in a competition URL, e.g. `/S276/`. */
  | "team-slug"
  /** Composite key in daily-results cards, e.g. `015|38`. */
  | "daily-composite"
  /** Crest file name on the static host, e.g. `02402482_2026….jpg`. */
  | "crest-file";

export interface CsiTeamIdentifier {
  namespace: CsiTeamIdNamespace;
  /** Raw value as printed, never parsed for meaning. */
  value: string;
  /**
   * `observed` when the identifier is attached to the team on the same element
   * the reader used; `derived` when it comes from another block of the same
   * page (for example the standings table).
   */
  confidence: IdConfidence;
  /** Where it was read, for audit purposes. */
  source: "team-link" | "standings-row" | "crest-src" | "daily-card";
}

export interface CsiTeamRef {
  /** Identifier observed in the source (e.g. `/S192/`). Null when the page has none. */
  csiTeamId: string | null;
  name: string;
  /** Absolute URL when the source publishes a crest; never fetched automatically. */
  logoUrl: string | null;
  /**
   * How `csiTeamId` was obtained: printed next to the team itself (`observed`)
   * or inferred from the standings table on the same page (`derived`). Omitted
   * when no identifier is known.
   */
  idSource?: IdConfidence;
  /**
   * Every identifier read for this team, each with its own namespace and
   * provenance. Kept side by side instead of merged: merging is a decision the
   * importer must make explicit, never a parser's inference.
   */
  identifiers?: readonly CsiTeamIdentifier[];
}

/** Team as published on a dedicated match-detail page. */
export interface CsiDetailTeamRef {
  /** CSI team code from the team link path (e.g. `S0366`), when published. */
  csiTeamId: string | null;
  name: string | null;
  /** Crest URL exactly as published (absolute HTTPS), never a derived identity. */
  logoUrl: string | null;
}

/**
 * Typed facts from a dedicated match-detail page. Only fields the page really
 * publishes are filled; anything absent stays null with a diagnostic. The status
 * is never promoted to `official` here: CSI publishes no per-match homologation
 * label, so a scored match is reported as `unmarked`.
 */
export interface CsiMatchDetail {
  /** Canonical URL the facts were read from. */
  sourceReference: string;
  /** Match code exactly as printed on the page (without the URL `P` prefix). */
  publishedMatchCode: string | null;
  /** CSI match id, only when the page code and the URL segment agree. */
  csiMatchId: string | null;
  home: CsiDetailTeamRef;
  away: CsiDetailTeamRef;
  score: CsiScore | null;
  kickoff: CsiKickoff | null;
  /** Venue exactly as published next to the venue label. */
  venue: string | null;
  resultStatus: CsiResultStatus;
  statusHints: string[];
  diagnostics: Diagnostic[];
}

/**
 * Season overview numbers the team page prints verbatim in its
 * "Panoramica squadra" block. Each value is `null` when the caption is not
 * published; nothing is zero-filled or derived from a different source.
 */
export interface CsiTeamOverview {
  points: number | null;
  position: number | null;
  played: number | null;
  won: number | null;
  drawn: number | null;
  lost: number | null;
  goalsFor: number | null;
  goalsAgainst: number | null;
  goalsForPerMatch: number | null;
  goalsAgainstPerMatch: number | null;
}

/**
 * Facts from a dedicated team-detail page. Only what the page publishes is
 * filled. Real captures show the card block is *partially* published: some
 * committees omit the colours row, some omit the usual kick-off time, some omit
 * the home venue. Those absences are reported as diagnostics, never filled.
 * No roster, staff, shirt numbers or player statistics are modelled because the
 * sampled pages publish none.
 */
export interface CsiTeamDetail {
  sourceReference: string;
  csiTeamId: string | null;
  name: string | null;
  /** Region/committee line printed under the club name, e.g. `Lombardia`. */
  committeeLabel: string | null;
  /** Cover image published by the page; not asserted to be a crest. */
  coverImageUrl: string | null;
  /** Club crest from the shield block, when the page publishes one. */
  crestUrl: string | null;
  /** "Colori:" row verbatim, e.g. `Rosso Blu`. */
  colours: string | null;
  /** "Giorno e Ora:" row verbatim, e.g. `Sabato 15:30`. */
  usualSlot: string | null;
  /** "Campionato:" row verbatim, e.g. `Calcio A 5 Maschile / CALCIO A 5 SPECIAL`. */
  championship: string | null;
  /** "Società sportiva:" row verbatim. */
  club: string | null;
  /** Home venue printed under "Campo da gioco", when published. */
  venue: string | null;
  /** Season overview block; `null` when the page does not print it at all. */
  overview: CsiTeamOverview | null;
  diagnostics: Diagnostic[];
}

export interface CsiKickoff {
  /** `YYYY-MM-DD` as published. */
  date: string;
  /** `HH:MM` as published, null when the source only gives a date. */
  time: string | null;
  /** IANA zone used to build `iso`. */
  timeZone: string;
  /** ISO-8601 with offset, derived from date + time + zone. Null if not derivable. */
  iso: string | null;
}

export interface CsiScore {
  home: number;
  away: number;
}

/**
 * Phase of the round-robin calendar, as published in the calendar heading
 * ("Andata giornata 6" / "Ritorno giornata 6"). Only reported when the source
 * labels it; the same `matchday` number therefore occurs twice per season.
 */
export type CsiMatchPhase = "andata" | "ritorno";

export interface CsiMatch {
  /** Source match id (`P…`) when published; null otherwise. */
  csiMatchId: string | null;
  idConfidence: IdConfidence;
  matchday: number | null;
  /** Publication phase when the source labels the matchday. */
  phase?: CsiMatchPhase | null;
  kickoff: CsiKickoff | null;
  venue: string | null;
  home: CsiTeamRef;
  away: CsiTeamRef;
  score: CsiScore | null;
  resultStatus: CsiResultStatus;
  /** Raw class/attribute hints used to derive the status, for auditing. */
  statusHints: string[];
}

export interface CsiStandingRow {
  position: number | null;
  /**
   * True when the source styles the points cell as provisional (observed marker
   * on the live page: provisional points use the same "unofficial" class as the
   * provisional result). It is a source marker, not a homologation statement.
   */
  provisionalMarker?: boolean;
  team: CsiTeamRef;
  points: number | null;
  played: number | null;
  won: number | null;
  drawn: number | null;
  lost: number | null;
  goalsFor: number | null;
  goalsAgainst: number | null;
  goalDifference: number | null;
}

/** Locator of a competition/group page. All fields are source data, none is team-specific. */
export interface CsiLocator {
  /** Configured source instance id, e.g. `csi-live`. */
  sourceId: string;
  /** Season label as published, e.g. `2025/26`. */
  seasonLabel: string;
  /** Source path segment for the season, e.g. `25`. */
  seasonSegment: string | null;
  regionSlug: string | null;
  committeeSlug: string | null;
  disciplineSlug: string | null;
  /** Opaque competition segment observed in URLs, e.g. `C203`. Not a stable API id. */
  competitionSegment: string | null;
  /** Group label as published, e.g. `Dilettanti A 5 Gruppo C / B`. */
  groupLabel: string | null;
  /** Canonical page URL used for acquisition. */
  url: string;
}

/**
 * Status of the standings table as a whole. Same rule as results: the live
 * source marks nothing, so it stays `unknown` and is never published as
 * official without an administrative decision.
 */
export type CsiStandingsStatus = "official" | "provisional" | "unknown" | "absent";

export interface CsiSnapshot {
  schemaVersion: 1;
  /** Deterministic content digest (sha256 hex, prefixed `sha256:`). */
  digest: string;
  sourceId: string;
  /** Acquisition timestamp (ISO-8601, UTC). */
  fetchedAt: string;
  locator: CsiLocator;
  competitionTitle: string | null;
  teams: CsiTeamRef[];
  matches: CsiMatch[];
  standings: CsiStandingRow[];
  standingsStatus: CsiStandingsStatus;
  parserProfile: { id: string; version: string };
  warnings: Diagnostic[];
}

/**
 * Persisted source configuration. Produced by the admin wizard and stored by
 * Core; the prototype only validates and normalises it.
 */
export interface CsiSourceConfig {
  id: string;
  enabled: boolean;
  /** Allowlisted host policy for this source. */
  allowedHosts: string[];
  /** Base URL (https, allowlisted). */
  baseUrl: string;
  /** Season segment convention used to build the human label. */
  seasonLabelConvention: "start-year" | "end-year" | "explicit";
  /** Optional explicit segment → label mapping for seasons not following the convention. */
  seasonLabelOverrides: Record<string, string>;
  /** IANA zone used to interpret published dates/times. */
  timeZone: string;
  /** Conservative acquisition limits. */
  limits: {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    requestsPerMinute: number;
    cacheTtlMs: number;
  };
}

/**
 * Persisted selection of a CSI group. Produced by the admin wizard and stored by
 * Core; the integration module only validates and normalises it.
 *
 * The opaque `?j=` token is part of {@link groupUrl} and is treated as data, not
 * as a secret: it disambiguates groups sharing the same `C…` segment. It is
 * never decoded, reconstructed or logged. {@link groupKey} gives a stable,
 * token-free identity so keys and logs do not leak it.
 */
export interface CsiSourceSelection {
  schemaVersion: 1;
  sourceId: string;
  /** Season label as published, e.g. `2026/27`. */
  seasonLabel: string;
  /** Season path segment, e.g. `26`. */
  seasonSegment: string;
  regionSlug: string | null;
  committeeSlug: string | null;
  /** Numeric committee code when observed (`data-cc`), e.g. `024`. */
  committeeCode: string | null;
  disciplineSlug: string | null;
  /** Discipline code when observed (`data-att`), e.g. `CAC`. */
  disciplineCode: string | null;
  /** Competition path segment, e.g. `C203`. Equals the numeric competition id. */
  competitionSegment: string;
  competitionId: string | null;
  /** Group label as published; groups sharing `C…` are told apart by the URL. */
  groupLabel: string | null;
  /** Full canonical group URL, including the opaque `?j=` parameter. */
  groupUrl: string;
  /** `sha256:` of the canonical URL: stable identity that never exposes the token. */
  groupKey: string;
  /** IANA zone used to interpret published dates/times. */
  timeZone: string;
}

/**
 * Provenance attached to every imported snapshot. Core persists it alongside
 * the records so any value can be traced back to the acquisition that produced
 * it.
 */
export interface CsiImportProvenance {
  sourceId: string;
  sourceLabel: string;
  /** Canonical URL actually acquired, with the opaque group token removed. */
  sourceUrl: string;
  /** Token-free identity of the group URL. */
  groupKey: string;
  fetchedAt: string;
  /** Deterministic content digest of the snapshot. */
  snapshotDigest: string;
  parserProfile: { id: string; version: string };
  /** Result status vocabulary produced by that parser. */
  resultStatusVocabulary: readonly CsiResultStatus[];
}
