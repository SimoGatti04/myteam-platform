/**
 * CSI real capture (capture-once) — writes UNMODIFIED public HTML responses plus
 * a per-request manifest into a private, git-ignored folder, then stops.
 * Offline replay lives in `test/csi-real-replay.test.ts`.
 *
 * Usage:
 *   node --import tsx packages/integrations/scripts/csi-real-capture.mts --live [--force]
 *
 * Fail-closed by default: CSI live acquisition is in HOLD and this script does
 * nothing without an explicit `--live`. Without it the run exits before the CSI
 * transport is even loaded or any client is created, and before any file is
 * written. `--force` only bypasses the local cache; it is not an authorization.
 *
 * Rules encoded here:
 * - discovery-driven: group links are only taken from an index actually parsed,
 *   the opaque `?j` is never invented or decoded;
 * - every request goes through the guarded client (HTTPS allowlist, DNS/public-IP
 *   guard, timeout, byte cap, redirect cap 0, rate limit) — no bypass, no retry loop;
 * - hard budget MAX_REQUESTS; a blocked page is recorded and the run continues;
 * - stdout prints only sanitized counts/digests: no HTML body, no `?j`, no names.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { parseCompetitionPage, snapshotFromParsed } from "../src/csi/parse.js";
import { createSnapshot } from "../src/csi/snapshot.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { seasonLabelFromSegment } from "../src/csi/normalize.js";
import type { CsiLocator } from "../src/types.js";
import { CSI_SOURCE_POLICY } from "../src/security/url-policy.js";
import { getAttribute, parseHtml, textContent, type DomElement } from "../src/html/dom.js";
import { selectAll } from "../src/html/selector.js";

const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/csi-real-local/", import.meta.url));
const MANIFEST_PATH = `${FIXTURE_DIR}manifest.json`;
const TIME_ZONE = "Europe/Rome";
const MAX_REQUESTS = 14;

/** Real public index seeds. Availability is verified, never assumed. */
const SEEDS = [
  { id: "index-calcio-a5-bergamo-26", url: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/" },
  { id: "index-calcio-a5-alessandria-26", url: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Piemonte/Alessandria/" },
];

export type CapturePageType = "index" | "group" | "match" | "team";

export interface CaptureEntry {
  id: string;
  pageType: CapturePageType;
  file: string;
  /** Full canonical request URL (private manifest only). */
  requestUrl: string;
  /** Path only, safe for logs. */
  requestPath: string;
  hasOpaqueQuery: boolean;
  /** Manifest id of the page this link was discovered on. */
  discoveredOn: string | null;
  fetchedAt: string;
  status: number;
  bytes: number;
  sha256: string;
  contentType: string | null;
  referenceDate: string;
  /** Locator captured with the page: replay must reuse it so the digest is reproducible. */
  locator: CsiLocator;
  discovery: { seasonSegment: string | null; seasons: number; groups: number; groupLinksWithQuery: number } | null;
  parsed: {
    competitionTitle: string | null;
    groupLabel: string | null;
    teams: number;
    matches: number;
    standings: number;
    standingsStatus: string | null;
    matchResultStates: Record<string, number>;
    snapshotDigest: string | null;
  } | null;
  structure: { matchDetailLinks: number; teamDetailLinks: number; images: number } | null;
  note?: string;
}

const sha256 = (body: string): string => createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
const safePath = (url: string): string => new URL(url).pathname;

/** Structural locator derived from the URL path only; no value is guessed. */
function buildLocator(url: string, groupLabel: string | null): CsiLocator {
  const segments = new URL(url).pathname.split("/").filter((part) => part.length > 0);
  const seasonSegment = segments[0] ?? null;
  return {
    sourceId: "csi-live",
    seasonLabel: seasonSegment === null ? "unknown" : seasonLabelFromSegment(seasonSegment, "start-year") ?? "unknown",
    seasonSegment,
    regionSlug: segments[2] ?? null,
    committeeSlug: segments[3] ?? null,
    disciplineSlug: segments[1] ?? null,
    competitionSegment: segments[4] ?? null,
    groupLabel,
    url,
  };
}

const sniffContentType = (body: string): string | null => {
  const head = body.slice(0, 512).trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "text/html";
  return null;
};

function loadManifest(): CaptureEntry[] {
  if (!existsSync(MANIFEST_PATH)) return [];
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as CaptureEntry[];
}

function saveManifest(entries: CaptureEntry[]): void {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

function resolveSameHost(raw: string | null, baseUrl: string): string | null {
  if (raw === null || raw.trim().length === 0) return null;
  let resolved: URL;
  try {
    resolved = new URL(raw.trim(), baseUrl);
  } catch {
    return null;
  }
  if (resolved.protocol !== "https:" || resolved.host !== CSI_SOURCE_POLICY.allowedHosts[0]) return null;
  return resolved.toString();
}

function firstLinks(document: ReturnType<typeof parseHtml>, selector: string, baseUrl: string, limit: number): string[] {
  const out: string[] = [];
  for (const node of selectAll(document, selector) as DomElement[]) {
    const href = resolveSameHost(getAttribute(node, "href"), baseUrl);
    if (href === null || out.includes(href)) continue;
    out.push(href);
    if (out.length >= limit) break;
  }
  return out;
}

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.error(
      "csi-real-capture: CSI live acquisition is disabled by default and remains on HOLD. " +
        "No request was made and no files were written. Re-run with an explicit --live flag " +
        "only after the owner has reopened CSI access.",
    );
    process.exitCode = 2;
    return;
  }
  const force = process.argv.includes("--force");
  const referenceDate = new Date().toISOString().slice(0, 10);
  const entries = loadManifest();
  const byUrl = new Map(entries.map((entry) => [entry.requestUrl, entry]));
  const usedLabels = new Set<string>();
  const errors: Array<{ id: string; path: string; reason: string }> = [];
  let requests = 0;
  const pendingDetails: Array<{ url: string; parentId: string }> = [];
  const pendingTeams: Array<{ url: string; parentId: string }> = [];

  // Loaded only after the live gate: importing the transport constructs the
  // browser-emulating client, which must not happen on a refused run.
  const { createCsiDocumentClient } = await import("../src/acquire/impit-transport.js");
  const client = createCsiDocumentClient({
    limits: { timeoutMs: 25_000, maxBytes: 2 * 1024 * 1024, maxRedirects: 0, requestsPerMinute: 4, cacheTtlMs: 0 },
  });

  async function capture(
    id: string,
    pageType: CapturePageType,
    url: string,
    discoveredOn: string | null,
    groupLabel: string | null = null,
  ): Promise<CaptureEntry | null> {
    const existing = byUrl.get(url);
    if (existing !== undefined && !force) return existing;
    if (requests >= MAX_REQUESTS) {
      errors.push({ id, path: safePath(url), reason: "budget_exhausted" });
      return null;
    }
    requests += 1;
    try {
      const document = await client.acquire(url, { forceRefresh: true });
      const file = `${id}.html`;
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(`${FIXTURE_DIR}${file}`, document.body, "utf8");
      const entry: CaptureEntry = {
        id,
        pageType,
        file,
        requestUrl: url,
        requestPath: safePath(url),
        hasOpaqueQuery: new URL(url).search.length > 1,
        discoveredOn,
        fetchedAt: document.fetchedAt,
        status: document.status,
        bytes: document.bytes,
        sha256: sha256(document.body),
        contentType: sniffContentType(document.body),
        referenceDate,
        locator: buildLocator(url, groupLabel),
        discovery: null,
        parsed: null,
        structure: null,
      };
      entries.push(entry);
      byUrl.set(url, entry);
      saveManifest(entries);
      return entry;
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      errors.push({ id, path: safePath(url), reason: cause ?? (error as { code?: string }).code ?? "capture_failed" });
      return null;
    }
  }

  for (const seed of SEEDS) {
    const index = await capture(seed.id, "index", seed.url, null);
    if (index === null) continue;
    const body = readFileSync(`${FIXTURE_DIR}${index.file}`, "utf8");
    const discovery = parseCompetitionDiscovery(body, { profile: CSI_PROFILE_LIVE_V1, baseUrl: index.requestUrl });
    const seasonSegment = new URL(index.requestUrl).pathname.split("/").filter(Boolean)[0] ?? null;
    index.discovery = {
      seasonSegment,
      seasons: discovery.seasons.length,
      groups: discovery.groups.length,
      groupLinksWithQuery: discovery.groups.filter((group) => group.href !== null && new URL(group.href).search.length > 1).length,
    };
    saveManifest(entries);
    if (discovery.groups.length === 0) {
      errors.push({ id: seed.id, path: index.requestPath, reason: "no_groups_discovered" });
      continue;
    }
    // Prefer a group label not used yet, so capture covers distinct gironi without targeting one.
    const ordered = discovery.groups.filter((group) => group.href !== null);
    const pick = ordered.find((group) => group.label !== null && !usedLabels.has(group.label)) ?? ordered[0];
    if (pick?.href === undefined || pick.href === null) continue;
    usedLabels.add(pick.label ?? "");
    const groupId = `group-${seed.id.replace(/^index-/, "")}-g${usedLabels.size}`;
    const group = await capture(groupId, "group", pick.href, index.id, pick.label ?? null);
    if (group === null) continue;

    const groupBody = readFileSync(`${FIXTURE_DIR}${group.file}`, "utf8");
    const parsed = parseCompetitionPage(groupBody, {
      profile: CSI_PROFILE_LIVE_V1,
      baseUrl: group.requestUrl,
      timeZone: TIME_ZONE,
      referenceDate: group.referenceDate,
      locator: group.locator,
    });
    const snapshot = createSnapshot(snapshotFromParsed(parsed, {
      profile: CSI_PROFILE_LIVE_V1,
      baseUrl: group.requestUrl,
      timeZone: TIME_ZONE,
      referenceDate: group.referenceDate,
      locator: group.locator,
    }, group.fetchedAt));
    const states: Record<string, number> = {};
    for (const match of parsed.matches) states[match.resultStatus] = (states[match.resultStatus] ?? 0) + 1;
    const document = parseHtml(groupBody);
    group.parsed = {
      competitionTitle: parsed.competitionTitle ?? null,
      groupLabel: parsed.groupLabel ?? null,
      teams: parsed.teams.length,
      matches: parsed.matches.length,
      standings: parsed.standings.length,
      standingsStatus: parsed.standingsStatus ?? null,
      matchResultStates: states,
      snapshotDigest: snapshot.digest,
    };
    group.structure = {
      matchDetailLinks: firstLinks(document, "a.btn-gara[href]", group.requestUrl, 1).length,
      teamDetailLinks: firstLinks(document, "td.team-col a[href]", group.requestUrl, 1).length,
      images: selectAll(document, "img[src]").length,
    };
    saveManifest(entries);

    // Two real detail pages per selected group, so both committees are exercised.
    for (const url of firstLinks(document, "a.btn-gara[href]", group.requestUrl, 2)) pendingDetails.push({ url, parentId: group.id });
    for (const url of firstLinks(document, "td.team-col a[href]", group.requestUrl, 2)) pendingTeams.push({ url, parentId: group.id });
  }

  // Follow at most 2 match detail and 2 team pages per selected group, one GET each.
  for (const [index, link] of pendingDetails.entries()) {
    await capture(`match-${index + 1}`, "match", link.url, link.parentId);
  }
  for (const [index, link] of pendingTeams.entries()) {
    await capture(`team-${index + 1}`, "team", link.url, link.parentId);
  }

  const summary = {
    fixtureDir: "fixtures/csi-real-local (private, gitignored)",
    requests,
    budget: MAX_REQUESTS,
    captured: entries.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.pageType] = (acc[entry.pageType] ?? 0) + 1;
      return acc;
    }, {}),
    pages: entries.map((entry) => ({ id: entry.id, type: entry.pageType, status: entry.status, bytes: entry.bytes, sha256: entry.sha256.slice(0, 16) })),
    coverage: {
      seasons: [...new Set(entries.filter((e) => e.pageType === "index" && e.status === 200).map((e) => new URL(e.requestUrl).pathname.split("/")[1] ?? "?"))],
      disciplines: [...new Set(entries.filter((e) => e.pageType === "index" && e.status === 200).map((e) => (new URL(e.requestUrl).pathname.split("/")[2] ?? "?").toLowerCase()))],
      groupLabels: [...new Set(entries.flatMap((e) => (e.parsed?.groupLabel === null || e.parsed?.groupLabel === undefined ? [] : [e.parsed.groupLabel])))].length,
      groupsParsed: entries.filter((e) => e.pageType === "group" && (e.parsed?.matches ?? 0) > 0).length,
      teamsInStandings: entries.reduce((total, e) => total + (e.parsed?.standings ?? 0), 0),
      matchDetailPages: entries.filter((e) => e.pageType === "match" && e.status === 200).length,
      teamDetailPages: entries.filter((e) => e.pageType === "team" && e.status === 200).length,
    },
    errors,
  };
  console.log(JSON.stringify(summary, null, 1));
}

await main();
