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
 * Match identifier as printed in the live calendar (`P2026203AA0105`): the
 * provisional pattern alone stops at the first non-digit and never matches.
 * Still treated as opaque, never parsed for semantics.
 */
export const LIVE_MATCH_ID_PATTERN = "\\b(P\\d{4,10}[A-Z]{2}\\d{2,6})\\b";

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
 * to a composite of matchday + team names, which is weaker and is flagged by
 * `idConfidence`.
 */
export function matchKey(match: CsiMatch): string {
  if (match.csiMatchId !== null) return `id:${match.csiMatchId}`;
  return [
    "cmp",
    match.matchday === null ? "?" : String(match.matchday),
    normalizedTeamKey(match.home),
    normalizedTeamKey(match.away),
  ].join("|");
}
