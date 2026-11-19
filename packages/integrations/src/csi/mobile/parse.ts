import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import type {
  MobileField,
  MobileMatchFacts,
  MobileParseResult,
  MobileStandingRow,
  MobileTableInfo,
  MobileTeamDetailFacts,
  MobileTeamIdentity,
  MobileTeamRef,
} from "./types.js";

const MAX_ROWS = 1_000;
type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addDiagnostic(
  diagnostics: Diagnostic[],
  code: string,
  path: string,
  severity: "warning" | "error" = "warning",
): void {
  diagnostics.push(diagnostic(code, severity, code, { path }));
}

function stringField(
  record: RecordValue,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
  identity = false,
): MobileField<string> {
  if (!Object.hasOwn(record, key)) return { state: "missing" };
  const value = record[key];
  if (value === null) return { state: "null" };
  if (typeof value !== "string" || (identity && value.trim().length === 0)) {
    addDiagnostic(diagnostics, "mobile_field_invalid", path);
    return { state: "invalid" };
  }
  return { state: "present", value };
}

function identityField(
  record: RecordValue,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
): MobileField<MobileTeamIdentity> {
  const field = stringField(record, key, path, diagnostics, true);
  return field.state === "present"
    ? { state: "present", value: { namespace: "mobile-team-code", value: field.value } }
    : field;
}

function teamRef(record: RecordValue, prefix: "SQUADRA1" | "SQUADRA2", path: string, diagnostics: Diagnostic[]): MobileTeamRef {
  return {
    identity: identityField(record, prefix, `${path}.${prefix}`, diagnostics),
    name: stringField(record, `${prefix}_NOME`, `${path}.${prefix}_NOME`, diagnostics),
    logo: stringField(record, `${prefix}_LOGO`, `${path}.${prefix}_LOGO`, diagnostics),
  };
}

function parseMatchRecord(
  record: RecordValue,
  path: string,
  diagnostics: Diagnostic[],
): MobileMatchFacts {
  const matchCode = stringField(record, "INCONTRO", `${path}.INCONTRO`, diagnostics, true);
  if (matchCode.state === "missing" || matchCode.state === "null") {
    addDiagnostic(diagnostics, "mobile_match_code_missing", `${path}.INCONTRO`);
  }
  return {
    sourceSurface: "mobile-api",
    matchCode,
    home: teamRef(record, "SQUADRA1", path, diagnostics),
    away: teamRef(record, "SQUADRA2", path, diagnostics),
    calendarDateRaw: stringField(record, "DATA_CALENDARIO", `${path}.DATA_CALENDARIO`, diagnostics),
    effectiveDateRaw: stringField(record, "DATA_EFFETTIVA", `${path}.DATA_EFFETTIVA`, diagnostics),
    kickoffTimeRaw: stringField(record, "ORA_EFFETTIVA", `${path}.ORA_EFFETTIVA`, diagnostics),
    venueNameRaw: stringField(record, "CG_NOME", `${path}.CG_NOME`, diagnostics),
    venueAddressRaw: stringField(record, "CG_INDIRIZZO", `${path}.CG_INDIRIZZO`, diagnostics),
    venueLatitudeRaw: stringField(record, "CG_Latitudine", `${path}.CG_Latitudine`, diagnostics),
    venueLongitudeRaw: stringField(record, "CG_Longitudine", `${path}.CG_Longitudine`, diagnostics),
  };
}

function parseMatchArray(record: RecordValue, key: string, path: string, diagnostics: Diagnostic[]): MobileField<MobileMatchFacts[]> {
  if (!Object.hasOwn(record, key)) return { state: "missing" };
  const value = record[key];
  if (value === null) return { state: "null" };
  if (!Array.isArray(value)) {
    addDiagnostic(diagnostics, "mobile_array_invalid", path);
    return { state: "invalid" };
  }
  if (value.length > MAX_ROWS) {
    addDiagnostic(diagnostics, "mobile_array_limit_exceeded", path, "error");
    return { state: "invalid" };
  }

  const parsed: MobileMatchFacts[] = [];
  const counts = new Map<string, number>();
  let malformedRow = false;
  for (let index = 0; index < value.length; index += 1) {
    const rowPath = `${path}[${index}]`;
    const row = value[index];
    if (!isRecord(row)) {
      addDiagnostic(diagnostics, "mobile_row_invalid", rowPath, "error");
      malformedRow = true;
      continue;
    }
    const match = parseMatchRecord(row, rowPath, diagnostics);
    parsed.push(match);
    if (match.matchCode.state === "present") {
      counts.set(match.matchCode.value, (counts.get(match.matchCode.value) ?? 0) + 1);
    }
  }

  const duplicateIds = new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
  if (duplicateIds.size > 0) addDiagnostic(diagnostics, "mobile_duplicate_match_code", path, "error");
  if (malformedRow || duplicateIds.size > 0) return { state: "invalid" };
  return { state: "present", value: parsed };
}

/** Parse the observed E03 wrapper without interpreting dates, scores, or status. */
export function parseMobileMatchDetail(input: unknown): MobileParseResult<MobileMatchFacts> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input) || !isRecord(input.incontro)) {
    addDiagnostic(diagnostics, "mobile_match_shape_invalid", "incontro", "error");
    return { data: null, diagnostics };
  }
  return { data: parseMatchRecord(input.incontro, "incontro", diagnostics), diagnostics };
}

function parseTableInfo(record: RecordValue, diagnostics: Diagnostic[]): MobileField<MobileTableInfo[]> {
  const path = "squadra.tabella_info";
  if (!Object.hasOwn(record, "tabella_info")) return { state: "missing" };
  const value = record.tabella_info;
  if (value === null) return { state: "null" };
  if (!Array.isArray(value)) {
    addDiagnostic(diagnostics, "mobile_array_invalid", path);
    return { state: "invalid" };
  }
  if (value.length > MAX_ROWS) {
    addDiagnostic(diagnostics, "mobile_array_limit_exceeded", path, "error");
    return { state: "invalid" };
  }
  const result: MobileTableInfo[] = [];
  let malformedItem = false;
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(item) || typeof item.label !== "string" || typeof item.value !== "string") {
      addDiagnostic(diagnostics, "mobile_table_info_invalid", itemPath, "error");
      malformedItem = true;
      return;
    }
    result.push({ label: item.label, value: item.value });
  });
  return malformedItem ? { state: "invalid" } : { state: "present", value: result };
}

/** Parse observed E05 fields only; the response does not attest the team's own code. */
export function parseMobileTeamDetail(input: unknown): MobileParseResult<MobileTeamDetailFacts> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input) || !isRecord(input.squadra)) {
    addDiagnostic(diagnostics, "mobile_team_shape_invalid", "squadra", "error");
    return { data: null, diagnostics };
  }
  const record = input.squadra;
  const matches = parseMatchArray(record, "incontri_list", "squadra.incontri_list", diagnostics);
  const tableInfo = parseTableInfo(record, diagnostics);
  if (matches.state === "invalid" || tableInfo.state === "invalid") {
    return { data: null, diagnostics };
  }
  return {
    data: {
      sourceSurface: "mobile-api",
      identity: { state: "missing" },
      name: stringField(record, "NOME", "squadra.NOME", diagnostics),
      logo: stringField(record, "LOGO", "squadra.LOGO", diagnostics),
      matches,
      tableInfo,
    },
    diagnostics,
  };
}

function nonNegativeIntegerField(
  record: RecordValue,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
): MobileField<number> {
  const text = stringField(record, key, path, diagnostics);
  if (text.state === "missing" || text.state === "null") {
    addDiagnostic(diagnostics, "mobile_stat_missing", path);
    return text;
  }
  if (text.state !== "present") return text;
  if (!/^\d+$/.test(text.value)) {
    addDiagnostic(diagnostics, "mobile_integer_invalid", path);
    return { state: "invalid" };
  }
  const value = Number(text.value);
  if (!Number.isSafeInteger(value)) {
    addDiagnostic(diagnostics, "mobile_integer_invalid", path);
    return { state: "invalid" };
  }
  return { state: "present", value };
}

/** Parse E06 rows. Rank is intentionally not inferred from order or points. */
export function parseMobileStandingRows(input: unknown): MobileParseResult<MobileStandingRow[]> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input) || !Array.isArray(input.classifica_list)) {
    addDiagnostic(diagnostics, "mobile_standings_shape_invalid", "classifica_list", "error");
    return { data: null, diagnostics };
  }
  if (input.classifica_list.length > MAX_ROWS) {
    addDiagnostic(diagnostics, "mobile_array_limit_exceeded", "classifica_list", "error");
    return { data: null, diagnostics };
  }

  const parsed: MobileStandingRow[] = [];
  const idCounts = new Map<string, number>();
  let malformedRow = false;
  input.classifica_list.forEach((value, index) => {
    const path = `classifica_list[${index}]`;
    if (!isRecord(value)) {
      addDiagnostic(diagnostics, "mobile_row_invalid", path, "error");
      malformedRow = true;
      return;
    }
    const identity = identityField(value, "CODICE", `${path}.CODICE`, diagnostics);
    if (identity.state === "present") {
      idCounts.set(identity.value.value, (idCounts.get(identity.value.value) ?? 0) + 1);
    }
    parsed.push({
      sourceSurface: "mobile-api",
      identity,
      name: stringField(value, "NOME", `${path}.NOME`, diagnostics),
      clubName: stringField(value, "SOCIETA", `${path}.SOCIETA`, diagnostics),
      logo: stringField(value, "LOGO", `${path}.LOGO`, diagnostics),
      played: nonNegativeIntegerField(value, "GIOCATE", `${path}.GIOCATE`, diagnostics),
      goalsFor: nonNegativeIntegerField(value, "GOLFATTI", `${path}.GOLFATTI`, diagnostics),
      goalsAgainst: nonNegativeIntegerField(value, "GOLSUBITI", `${path}.GOLSUBITI`, diagnostics),
      draws: nonNegativeIntegerField(value, "PAREGG", `${path}.PAREGG`, diagnostics),
      losses: nonNegativeIntegerField(value, "PERSE", `${path}.PERSE`, diagnostics),
      points: nonNegativeIntegerField(value, "PUNTI", `${path}.PUNTI`, diagnostics),
      wins: nonNegativeIntegerField(value, "VINTE", `${path}.VINTE`, diagnostics),
    });
  });

  const duplicates = new Set([...idCounts].filter(([, count]) => count > 1).map(([id]) => id));
  if (duplicates.size > 0) {
    addDiagnostic(diagnostics, "mobile_duplicate_team_code", "classifica_list", "error");
  }
  if (malformedRow || duplicates.size > 0) return { data: null, diagnostics };
  return { data: parsed, diagnostics };
}
