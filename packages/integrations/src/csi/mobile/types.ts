/** Source-local facts from the offline-observed CSI mobile JSON surface. */
export type MobileField<T> =
  | { state: "present"; value: T }
  | { state: "missing" }
  | { state: "null" }
  | { state: "invalid" };

export interface MobileTeamIdentity {
  namespace: "mobile-team-code";
  value: string;
}

export interface MobileTeamRef {
  identity: MobileField<MobileTeamIdentity>;
  name: MobileField<string>;
  logo: MobileField<string>;
}

export interface MobileMatchFacts {
  sourceSurface: "mobile-api";
  matchCode: MobileField<string>;
  home: MobileTeamRef;
  away: MobileTeamRef;
  calendarDateRaw: MobileField<string>;
  effectiveDateRaw: MobileField<string>;
  kickoffTimeRaw: MobileField<string>;
  venueNameRaw: MobileField<string>;
  venueAddressRaw: MobileField<string>;
  venueLatitudeRaw: MobileField<string>;
  venueLongitudeRaw: MobileField<string>;
  /**
   * Final result, present only when the source flags the official result as
   * inserted *and* both final scores are valid integers. Provisional/"ufficioso"
   * scores are not promoted.
   */
  officialResult: { homeScore: number; awayScore: number } | null;
  /** Read-only score shown to Admin even when CSI has not officially validated it. */
  reportedResult: { homeScore: number; awayScore: number } | null;
  resultOfficiality: "confirmed" | "unconfirmed" | "unknown";
}

export interface MobileTableInfo {
  label: string;
  value: string;
}

export interface MobileTeamDetailFacts {
  sourceSurface: "mobile-api";
  /** E05 does not attest the selected team's own mobile code. */
  identity: MobileField<MobileTeamIdentity>;
  name: MobileField<string>;
  logo: MobileField<string>;
  matches: MobileField<MobileMatchFacts[]>;
  tableInfo: MobileField<MobileTableInfo[]>;
}

export interface MobileStandingRow {
  sourceSurface: "mobile-api";
  identity: MobileField<MobileTeamIdentity>;
  name: MobileField<string>;
  clubName: MobileField<string>;
  logo: MobileField<string>;
  played: MobileField<number>;
  goalsFor: MobileField<number>;
  goalsAgainst: MobileField<number>;
  draws: MobileField<number>;
  losses: MobileField<number>;
  points: MobileField<number>;
  wins: MobileField<number>;
  /** No rank field was attested in the observed shape. */
  rank?: never;
}

export interface MobileParseResult<T> {
  data: T | null;
  diagnostics: import("../../diagnostics.js").Diagnostic[];
}

/**
 * One entry of the observed E02 `giornate_list` object.
 *
 * The dynamic key and `INCONTRO_AR` are preserved verbatim. They remain opaque
 * here; only the provider normalizer may interpret the observed `NN[A|R]` pair
 * when both fields agree. Dates remain raw source strings.
 */
export interface MobileMatchdayFacts {
  sourceSurface: "mobile-api";
  matchdayKey: string;
  /** Observed sibling field `INCONTRO_AR`; used only as corroborating evidence. */
  matchdayCodeRaw: MobileField<string>;
  calendarDateRaw: MobileField<string>;
  matches: MobileField<MobileMatchFacts[]>;
}

/** Group coordinates carried by an observation; opaque provider identifiers. */
export interface MobileScopeRef {
  sourceSurface: "mobile-api";
  gruppo: string;
  campionato: string;
  girone: string;
  comitato: string;
}

/**
 * Provenance-tagged snapshot of facts observed on the mobile surface.
 *
 * Source fields that are absent, null, or invalid stay distinct during
 * normalization. The adapter does not invent a value the source did not give.
 */
export interface MobileCsiSnapshot {
  sourceSurface: "mobile-api";
  scope: MobileScopeRef;
  fetchedAt: string;
  matchdays: MobileMatchdayFacts[];
  standings: MobileStandingRow[];
  officiality: "unknown";
}
