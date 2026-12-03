/**
 * G6 browser-QA fixture: a deterministic, fully offline provider adapter.
 *
 * Only the browser test harness composes this adapter (`QA_PROVIDER_FIXTURE=1`).
 * It never opens a socket and never reaches a real provider: discovery and
 * snapshots are static fixtures, so the Admin import path can be exercised in a
 * real browser with zero provider traffic. Participants are returned only in
 * the acquired snapshot, where the Admin UI lets D2 select the opaque ref.
 */
import {
  createCsiMobileHoldTransport,
  createCsiMobileProviderAdapter,
  createProviderRegistry,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderDiscoveryRequest,
  type ProviderSnapshotRequest,
} from "../../packages/integrations/src/index.js";

export const FIXTURE_PROVIDER_ID = "stub-mobile";

const ACQUIRED_AT = "2026-11-20T09:00:00.000Z";

const fixtureItems = [
  { ref: "committee-1", displayName: "Comitato Fixture", kind: "committee", hasChildren: true },
  { ref: "group-1", displayName: "Girone 1", kind: "group", hasChildren: false },
];

export function createFixtureProviderAdapter(): ProviderAdapter {
  return {
    id: FIXTURE_PROVIDER_ID,
    capabilities: () => ({
      discoveryKinds: ["committee", "group"],
      categories: ["league"],
      attributes: ["score"],
    }),
    discover: async (_context: ProviderContext, request: ProviderDiscoveryRequest) => ({
      providerId: FIXTURE_PROVIDER_ID,
      items: request.parentRef === "committee-1" ? [fixtureItems[1]!] : fixtureItems,
      stale: false,
      diagnostics: [],
    }),
    snapshot: async (_context: ProviderContext, request: ProviderSnapshotRequest) => ({
      providerId: FIXTURE_PROVIDER_ID,
      externalReferences: [request.scopeRef],
      acquiredAt: ACQUIRED_AT,
      status: "available",
      diagnostics: [],
      validAcquisition: true,
      officiality: "confirmed",
      categories: ["league"],
      attributes: ["score"],
      normalizedData: {
        competition: { name: "Campionato Fixture E2E", category: "league", isOfficial: true },
        participants: [
          { ref: "team-a", displayName: "MIA" },
          { ref: "team-b", displayName: "Loro" },
          { ref: "team-c", displayName: "Terzi" },
        ],
        matches: [
          { ref: "m1", homeRef: "team-a", awayRef: "team-b", scheduledDate: "2026-11-25", scheduledTime: "18:30" },
          { ref: "m2", homeRef: "team-b", awayRef: "team-c" },
        ],
        officiality: { byMatch: { m1: "confirmed" } },
        facts: [{
          matchRef: "m1",
          playedAtUtc: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          officiality: "confirmed",
          score: { team: 2, opponent: 1 },
          manifest: { score: "complete", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
        }],
      },
    }),
  };
}

/** Boot composition used by the browser harness: the real HOLD provider plus the offline fixture. */
export function createFixtureProviderRegistry() {
  return createProviderRegistry([
    createCsiMobileProviderAdapter(createCsiMobileHoldTransport()),
    createFixtureProviderAdapter(),
  ]);
}
