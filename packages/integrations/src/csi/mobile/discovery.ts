/**
 * Pure parsers for the observed discovery cascade of the CSI mobile surface.
 *
 * Only shapes attested in the captured trace are parsed:
 * - `umcomitato_list[]` → `{ID, TACSICodiceComitato, Text, Type}`;
 * - `filtri_list` → `list_sport[]`, `list_campionato[]`, `list_girone[]`,
 *   `filtri`, `testata_campionato`, `login_error`;
 * - `classifica_list[]` → `{CODICE, NOME, SOCIETA, …}`.
 *
 * No value is invented: absent fields stay absent, malformed entries are
 * reported instead of being coerced, and a non-zero `login_error` fails the
 * whole parse. Names are never used as identity; the provider code is.
 */
import { diagnostic, type Diagnostic } from "../../diagnostics.js";
import type { MobileParseResult } from "./types.js";
import type { MobileDiscoveryScope } from "./params.js";

const MAX_OPTIONS = 2_000;

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function code(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return null;
}

function addDiagnostic(diagnostics: Diagnostic[], codeName: string, path: string, severity: "warning" | "error" = "warning"): void {
  diagnostics.push(diagnostic(codeName, severity, codeName, { path }));
}

/** One published option: opaque provider id plus the provider-published label. */
export interface MobileOption {
  id: string;
  label: string;
}

export interface MobileFilterLists {
  sports: MobileOption[];
  competitions: MobileOption[];
  groups: MobileOption[];
  /** Selection echo published by the provider; scalar values only. */
  filters: Record<string, string | null>;
  /** Championship header labels, when the provider publishes them. */
  competitionHeader: Record<string, string> | null;
}

function parseOptions(value: unknown, path: string, diagnostics: Diagnostic[]): MobileOption[] {
  if (value === undefined) {
    // E47-E50 always publish all three lists (empty arrays allowed, absence not).
    addDiagnostic(diagnostics, "mobile_list_missing", path, "error");
    return [];
  }
  if (!Array.isArray(value)) {
    addDiagnostic(diagnostics, "mobile_list_invalid", path, "error");
    return [];
  }
  if (value.length > MAX_OPTIONS) {
    addDiagnostic(diagnostics, "mobile_list_too_large", path, "error");
    return [];
  }
  const byId = new Map<string, MobileOption>();
  value.forEach((entry, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      addDiagnostic(diagnostics, "mobile_option_invalid", itemPath, "error");
      return;
    }
    const id = code(entry.ID);
    const label = text(entry.Text);
    if (id === null || label === null) {
      addDiagnostic(diagnostics, "mobile_option_invalid", itemPath, "error");
      return;
    }
    if (byId.has(id)) {
      addDiagnostic(diagnostics, "mobile_option_duplicate_id", itemPath);
      return;
    }
    byId.set(id, { id, label });
  });
  return [...byId.values()];
}

function scalarRecord(value: unknown, path: string, diagnostics: Diagnostic[]): Record<string, string | null> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    addDiagnostic(diagnostics, "mobile_object_invalid", path, "error");
    return null;
  }
  const out: Record<string, string | null> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") out[key] = raw;
    else if (raw === null) out[key] = null;
    else addDiagnostic(diagnostics, "mobile_object_value_ignored", `${path}.${key}`);
  }
  return out;
}

function stringRecord(value: unknown, path: string, diagnostics: Diagnostic[]): Record<string, string> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    addDiagnostic(diagnostics, "mobile_object_invalid", path, "error");
    return null;
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const label = text(raw);
    if (label !== null) out[key] = label;
    else addDiagnostic(diagnostics, "mobile_object_value_ignored", `${path}.${key}`);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** True when the payload reports an application-level login failure. */
function loginFailed(input: RecordValue): boolean {
  const value = input.login_error;
  if (value === undefined || value === null) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string" && value.trim() !== "" ) return value.trim() !== "0";
  return true;
}

/**
 * Parse one `filtri_list` response.
 *
 * A malformed option is an error (the cascade must never present a partial
 * level as complete); duplicate ids are dropped with a warning.
 */
export function parseMobileFilterLists(input: unknown): MobileParseResult<MobileFilterLists> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input)) {
    addDiagnostic(diagnostics, "mobile_payload_invalid", "$", "error");
    return { data: null, diagnostics };
  }
  if (loginFailed(input)) {
    addDiagnostic(diagnostics, "mobile_login_error", "$.login_error", "error");
    return { data: null, diagnostics };
  }
  const sports = parseOptions(input.list_sport, "$.list_sport", diagnostics);
  const competitions = parseOptions(input.list_campionato, "$.list_campionato", diagnostics);
  const groups = parseOptions(input.list_girone, "$.list_girone", diagnostics);
  const filters = scalarRecord(input.filtri, "$.filtri", diagnostics) ?? {};
  const competitionHeader = stringRecord(input.testata_campionato, "$.testata_campionato", diagnostics);
  if (diagnostics.some((item) => item.severity === "error")) return { data: null, diagnostics };
  return { data: { sports, competitions, groups, filters, competitionHeader }, diagnostics };
}

export interface MobileParticipant {
  /** `CODICE` — the provider team code, also used by the calendar. */
  code: string;
  /** `NOME` — published team name. */
  name: string;
  /** `SOCIETA` — publishing club, when present. */
  club: string | null;
  /** CSI-published crest URL, when the response includes one. */
  logoUrl?: string | null;
}

export interface MobileParticipants {
  teams: MobileParticipant[];
  observedCount: number;
}

/**
 * Parse one `classifica` response into participants.
 *
 * The mobile classification publishes no rank, so none is produced. Rows
 * without `CODICE`/`NOME` are reported, not repaired; an empty or fully invalid
 * list is an error rather than an empty catalog.
 */
export function parseMobileParticipantRows(input: unknown): MobileParseResult<MobileParticipants> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input)) {
    addDiagnostic(diagnostics, "mobile_payload_invalid", "$", "error");
    return { data: null, diagnostics };
  }
  if (loginFailed(input)) {
    addDiagnostic(diagnostics, "mobile_login_error", "$.login_error", "error");
    return { data: null, diagnostics };
  }
  const rows = input.classifica_list;
  if (!Array.isArray(rows)) {
    addDiagnostic(diagnostics, "mobile_classifica_missing", "$.classifica_list", "error");
    return { data: null, diagnostics };
  }
  if (rows.length > MAX_OPTIONS) {
    addDiagnostic(diagnostics, "mobile_classifica_too_large", "$.classifica_list", "error");
    return { data: null, diagnostics };
  }
  const byCode = new Map<string, MobileParticipant>();
  rows.forEach((row, index) => {
    const path = `$.classifica_list[${index}]`;
    if (!isRecord(row)) {
      addDiagnostic(diagnostics, "mobile_standing_row_invalid", path, "error");
      return;
    }
    const teamCode = code(row.CODICE);
    const name = text(row.NOME);
    if (teamCode === null || name === null) {
      addDiagnostic(diagnostics, "mobile_standing_row_invalid", path, "error");
      return;
    }
    if (byCode.has(teamCode)) {
      addDiagnostic(diagnostics, "mobile_standing_duplicate_code", path, "error");
      return;
    }
    const logoUrl = text(row.LOGO);
    byCode.set(teamCode, {
      code: teamCode,
      name,
      club: text(row.SOCIETA),
      ...(logoUrl === null ? {} : { logoUrl }),
    });
  });
  if (diagnostics.some((item) => item.severity === "error")) return { data: null, diagnostics };
  const teams = [...byCode.values()];
  if (teams.length === 0) {
    addDiagnostic(diagnostics, "mobile_participants_empty", "$.classifica_list", "error");
    return { data: null, diagnostics };
  }
  return { data: { teams, observedCount: teams.length }, diagnostics };
}

export interface MobileCommitteeEntry {
  internalId: number;
  code: string;
  label: string;
  type: string;
}

/**
 * Parse one `umcomitato_list` response.
 *
 * Kept for the future explicitly-authorised refresh: the observed operation is
 * an authenticated POST, so nothing here is used for runtime acquisition.
 */
export function parseMobileCommitteeList(input: unknown): MobileParseResult<MobileCommitteeEntry[]> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input)) {
    addDiagnostic(diagnostics, "mobile_payload_invalid", "$", "error");
    return { data: null, diagnostics };
  }
  if (loginFailed(input)) {
    addDiagnostic(diagnostics, "mobile_login_error", "$.login_error", "error");
    return { data: null, diagnostics };
  }
  const rows = input.umcomitato_list;
  if (!Array.isArray(rows)) {
    addDiagnostic(diagnostics, "mobile_committees_missing", "$.umcomitato_list", "error");
    return { data: null, diagnostics };
  }
  const byCode = new Map<string, MobileCommitteeEntry>();
  rows.forEach((row, index) => {
    const path = `$.umcomitato_list[${index}]`;
    if (!isRecord(row)) {
      addDiagnostic(diagnostics, "mobile_committee_invalid", path, "error");
      return;
    }
    const rawId = typeof row.ID === "number" ? row.ID : Number(typeof row.ID === "string" ? row.ID.trim() : Number.NaN);
    const committeeCode = code(row.TACSICodiceComitato);
    const label = text(row.Text);
    if (!Number.isSafeInteger(rawId) || rawId <= 0 || committeeCode === null || label === null) {
      addDiagnostic(diagnostics, "mobile_committee_invalid", path, "error");
      return;
    }
    if (byCode.has(committeeCode)) {
      addDiagnostic(diagnostics, "mobile_committee_duplicate_code", path);
      return;
    }
    byCode.set(committeeCode, { internalId: rawId, code: committeeCode, label, type: text(row.Type) ?? "" });
  });
  if (diagnostics.some((item) => item.severity === "error")) return { data: null, diagnostics };
  if (byCode.size === 0) {
    addDiagnostic(diagnostics, "mobile_committees_empty", "$.umcomitato_list", "error");
    return { data: null, diagnostics };
  }
  return { data: [...byCode.values()], diagnostics };
}

/**
 * Provider selection echo (`filtri`) of one discovery response.
 *
 * A selected level that the provider does not echo back exactly is a scope
 * mismatch, never a silently accepted answer for a different competition.
 * Unselected levels are not constrained: the capture shows them null/empty.
 */
export function parseMobileScopeEcho(input: unknown): MobileParseResult<Record<string, string | null>> {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(input)) {
    addDiagnostic(diagnostics, "mobile_payload_invalid", "$", "error");
    return { data: null, diagnostics };
  }
  if (loginFailed(input)) {
    addDiagnostic(diagnostics, "mobile_login_error", "$.login_error", "error");
    return { data: null, diagnostics };
  }
  const filters = scalarRecord(input.filtri, "$.filtri", diagnostics);
  if (filters === null) {
    addDiagnostic(diagnostics, "mobile_filtri_missing", "$.filtri", "error");
    return { data: null, diagnostics };
  }
  if (diagnostics.some((item) => item.severity === "error")) return { data: null, diagnostics };
  return { data: filters, diagnostics };
}

/** Returns the first selected level whose echo differs, or `null` when it matches. */
export function mobileScopeEchoMismatch(
  echo: Record<string, string | null>,
  scope: MobileDiscoveryScope,
): string | null {
  const expected: ReadonlyArray<readonly [string, string | undefined]> = [
    ["TACSICodiceComitato", scope.comitato],
    ["CODGRUPPO", scope.gruppo],
    ["CODICE_CAMPIONATO", scope.campionato],
    ["GIRONE", scope.girone],
  ];
  for (const [key, wanted] of expected) {
    if (wanted === undefined) continue;
    const published = echo[key];
    if (typeof published !== "string" || published !== wanted) return key;
  }
  return null;
}
