/**
 * Read-only access to the gitignored real CSI capture used by QA replay tests.
 *
 * Nothing here writes fixtures; no network is involved. When the capture is
 * absent (CI, other machines) the callers skip explicitly instead of inventing
 * HTML, so a skip can never be mistaken for a PASS.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CsiLocator, DocumentClient } from "@myteam/integrations";

export interface RealFixtureEntry {
  id: string;
  pageType: string;
  file: string;
  requestUrl: string;
  requestPath: string;
  hasOpaqueQuery: boolean;
  status: number;
  bytes: number;
  fetchedAt: string;
  locator: {
    seasonLabel: string | null;
    seasonSegment: string | null;
    competitionSegment: string | null;
    groupLabel: string | null;
    url: string;
  };
  parsed: null | { teams: number; matches: number; standings: number; standingsStatus: string };
}

const DIR = fileURLToPath(new URL("../../../../packages/integrations/fixtures/csi-real-local/", import.meta.url));

export function realFixturesAvailable(): boolean {
  return existsSync(join(DIR, "manifest.json"));
}

export function loadManifest(): RealFixtureEntry[] {
  return JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as RealFixtureEntry[];
}

function bodyOf(entry: RealFixtureEntry): string {
  return readFileSync(join(DIR, entry.file), "utf8");
}

/** Real group captures with an opaque `?j` locator and at least `minTeams` rows. */
export function realGroupFixtures(minTeams = 2): RealFixtureEntry[] {
  return loadManifest().filter(
    (entry) =>
      entry.pageType === "group" &&
      entry.hasOpaqueQuery === true &&
      entry.locator.seasonSegment !== null &&
      entry.parsed !== null &&
      entry.parsed.teams >= minTeams,
  );
}

/** Two groups from different seasons/competitions, taken from the capture order. */
export function disparateRealGroups(): [RealFixtureEntry, RealFixtureEntry] {
  const groups = realGroupFixtures();
  const first = groups.find((entry) => entry.parsed!.teams >= 5) ?? groups[0];
  const second = groups.find(
    (entry) =>
      first !== undefined &&
      entry.id !== first.id &&
      (entry.locator.seasonSegment !== first.locator.seasonSegment || entry.requestPath !== first.requestPath),
  );
  if (first === undefined || second === undefined) throw new Error("real capture lacks two disparate group pages");
  return [first, second];
}

/**
 * Path segment identifying the competition: recorded in the manifest when the
 * capture wizard saved it, otherwise derived from the captured path itself
 * (never hardcoded). The opaque `?j` value is never rewritten.
 */
export function competitionSegmentFor(entry: RealFixtureEntry): string {
  if (entry.locator.competitionSegment !== null) return entry.locator.competitionSegment;
  const segment = entry.requestPath.split("/").filter((part) => part.length > 0).pop();
  if (segment === undefined) throw new Error(`fixture ${entry.id} has no competition path segment`);
  return segment;
}

/** Exact locator recorded in the capture. */
export function locatorFor(entry: RealFixtureEntry): CsiLocator {
  const seasonSegment = entry.locator.seasonSegment;
  const seasonLabel = entry.locator.seasonLabel;
  if (seasonSegment === null || seasonLabel === null) throw new Error(`fixture ${entry.id} has no season label/segment`);
  return {
    sourceId: "csi-live",
    seasonLabel,
    seasonSegment,
    regionSlug: null,
    committeeSlug: null,
    disciplineSlug: null,
    competitionSegment: competitionSegmentFor(entry),
    groupLabel: entry.locator.groupLabel,
    url: new URL(entry.requestUrl).toString(),
  };
}

export interface StubCapture {
  client: DocumentClient;
  requested: string[];
}

/**
 * DocumentClient that only serves URLs present in the captured manifest.
 * Any other URL is refused, so a test cannot silently hit a different page.
 */
export function stubDocumentClient(entries: readonly RealFixtureEntry[]): StubCapture {
  const byUrl = new Map(entries.map((entry) => [new URL(entry.requestUrl).toString(), entry]));
  const requested: string[] = [];
  const client: DocumentClient = {
    async acquire(url: string) {
      requested.push(url);
      const entry = byUrl.get(new URL(url).toString());
      if (entry === undefined) throw new Error("requested URL is not part of the captured manifest");
      const body = bodyOf(entry);
      return {
        url: new URL(entry.requestUrl).toString(),
        status: entry.status,
        body,
        bytes: Buffer.byteLength(body),
        fetchedAt: entry.fetchedAt,
        fromCache: false,
        etag: null,
      };
    },
    stopReason() { return null; },
    clearCache() {},
  };
  return { client, requested };
}
