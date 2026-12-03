/**
 * Partial snapshot assembly for the mobile surface.
 *
 * This is provider-local data with explicit provenance, not a Core DTO. Nothing
 * is promoted to rank, score, match status or officiality: those facts are not
 * attested by the observed shapes.
 */
import { IntegrationError } from "../../errors.js";
import type { MobileCsiSnapshot, MobileMatchdayFacts, MobileScopeRef, MobileStandingRow } from "./types.js";

export interface MobileSnapshotInput {
  scope: Omit<MobileScopeRef, "sourceSurface">;
  fetchedAt: string;
  matchdays: MobileMatchdayFacts[];
  standings?: MobileStandingRow[];
}

function requireText(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new IntegrationError("missing_required_data", `CSI mobile snapshot requires ${field}`, {
      details: { field },
    });
  }
  return value;
}

export function buildMobileSnapshot(input: MobileSnapshotInput): MobileCsiSnapshot {
  const fetchedAt = requireText(input.fetchedAt, "fetchedAt");
  if (Number.isNaN(Date.parse(fetchedAt))) {
    throw new IntegrationError("configuration_invalid", "CSI mobile snapshot fetchedAt is not a date");
  }
  if (!Array.isArray(input.matchdays)) {
    throw new IntegrationError("missing_required_data", "CSI mobile snapshot requires parsed matchdays");
  }
  const keys = new Set<string>();
  for (const matchday of input.matchdays) {
    if (keys.has(matchday.matchdayKey)) {
      throw new IntegrationError("missing_required_data", "CSI mobile snapshot has duplicated matchday keys");
    }
    keys.add(matchday.matchdayKey);
  }
  return {
    sourceSurface: "mobile-api",
    scope: {
      sourceSurface: "mobile-api",
      gruppo: requireText(input.scope.gruppo, "gruppo"),
      campionato: requireText(input.scope.campionato, "campionato"),
      girone: requireText(input.scope.girone, "girone"),
      comitato: requireText(input.scope.comitato, "comitato"),
    },
    fetchedAt,
    matchdays: input.matchdays,
    standings: input.standings ?? [],
    officiality: "unknown",
  };
}
