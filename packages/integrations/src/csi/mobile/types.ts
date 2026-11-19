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
