import type { CsiMatch, CsiTeamRef } from "../types.js";
import { normalizeTeamName } from "./normalize.js";

/**
 * Identifier handling for CSI.
 *
 * CSI identifiers observed in public links (`/S192/`, `/P2025203BA0102/`) are
 * treated as *opaque, observed* keys: they are used for provenance and
 * deduplication, never as the sole join key and never parsed for semantics.
 */
export const DEFAULT_TEAM_ID_PATTERN = "/(S\\d{1,8})\\b";
export const DEFAULT_MATCH_ID_PATTERN = "\\b(P\\d{6,24})\\b";

/**
 * Match identifier as printed in the live calendar. Real captures publish two
 * shapes for the same season:
 *
 * - `P2026208AA0103` (Bergamo, 2026/27): `P` + season digits + 2 letters + flight digits;
 * - `P262A1` (Alessandria, 2026/27): a much shorter code with 1 letter.
 *
 * One conservative pattern accepts both without accepting arbitrary text:
 * `P`, 3-10 digits, 1-2 uppercase letters, 1-6 trailing digits. Codes stay
 * opaque and are never parsed for semantics; a longer shape is preferred when
 * both would match, because the trailing group is greedy.
 */
export const LIVE_MATCH_ID_PATTERN = "\\b(P\\d{3,10}[A-Z]{1,2}\\d{1,6})\\b";

export function extractIdentifier(value: string, pattern: string): string | null {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    return null;
  }
  const match = regex.exec(value);
  if (match === null) return null;
  return match[1] ?? match[0];
}

/** True when an identifier carries a season-like prefix, e.g. `P2025…`. */
export function matchIdSeasonHint(matchId: string, pattern: string): string | null {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    return null;
  }
  const result = regex.exec(matchId);
  return result?.[1] ?? null;
}

/**
 * Canonical form of an observed team slug.
 *
 * CSI prints the same club both unpadded (`S276`, standings table) and padded
 * (`S0276`, sidebar team list) on the *same* page, next to the same crest file.
 * The numeric part is the identity; zero padding is formatting. Without this,
 * one club would appear as two teams and the importer would create a duplicate
 * adversary.
 */
export function canonicalTeamSlug(value: string): string {
  const trimmed = value.trim();
  const numbered = /^S0*(\d{1,9})$/i.exec(trimmed);
  if (numbered === null) return trimmed;
  const digits = numbered[1] ?? "0";
  return `S${digits.replace(/^0+(?=\d)/, "")}`;
}

export function normalizedTeamKey(team: CsiTeamRef): string {
  return team.csiTeamId === null
    ? `name:${normalizeTeamName(team.name)}`
    : canonicalTeamSlug(team.csiTeamId);
}

/**
 * Stable within a snapshot. Prefers the observed match id; otherwise falls back
 * to a composite of phase + matchday + teams, which is weaker and is flagged by
 * `idConfidence`.
 *
 * `phase` is part of the key: a page that publishes "Andata giornata N" and
 * "Ritorno giornata N" prints the same pair of teams twice under the same
 * matchday number, and those are two distinct fixtures (13/11 and 20/02), not a
 * duplicate. Dropping the phase silently deleted the return leg.
 */
export function matchKey(match: CsiMatch): string {
  if (match.csiMatchId !== null) return `id:${match.csiMatchId}`;
  return [
    "cmp",
    match.phase ?? "-",
    match.matchday === null ? "?" : String(match.matchday),
    normalizedTeamKey(match.home),
    normalizedTeamKey(match.away),
  ].join("|");
}
