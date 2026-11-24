/**
 * CSI Live — controlled hierarchical discovery audit (S2bis).
 *
 * Purpose: prove, from the SOURCE, how many committees / competitions / groups
 * a public CSI discipline index really publishes, and whether each published
 * group page carries its whole calendar and all its participants.
 *
 * Nothing here is hardcoded: committee, competition and group identities are
 * only whatever the previous page links to. The opaque `?j` token is taken from
 * those links and never decoded or invented.
 *
 * Usage (OFFLINE ONLY — this tool never requests CSI Web/HTML pages):
 *   node --import tsx packages/integrations/scripts/csi-discovery-audit.mts \
 *     [--season=26] [--discipline=Calcio-a-5] [--region=Lombardia|ALL] \
 *     [--through=committees|groups|calendars] [--reuse] [--json]
 *
 * Safety rules encoded here:
 * - a page missing from the local cache is reported as
 *   `OFFLINE_CACHE_MISS` and is NOT fetched (`src/csi/campaign-policy.ts`);
 * - `--live` is rejected: current project policy suspends new Web/HTML
 *   acquisitions; the mobile API has a separate guarded Core transport;
 * - every request goes through the guarded CSI client (HTTPS allowlist, public
 *   DNS guard, timeout, byte cap, redirect cap 0, token-bucket rate limit);
 * - the first restriction signal (403, 429, Retry-After, block/challenge page
 *   even with HTTP 200, transport error, anomalous answer) stops the WHOLE
 *   campaign: no retry, no next group, no next committee
 *   (`CAMPAIGN_STOPPED`, exit code 2);
 * - the budget counts every effective HTTP attempt, not every page read;
 * - pages are cached inside the git-ignored private fixture folder, so a second
 *   run performs no network I/O (`--reuse`);
 * - stdout carries counts, paths and public committee/competition labels only:
 *   no HTML body, no `?j`, no team names, no cookies.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createCsiDocumentClient } from "../src/acquire/impit-transport.js";
import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { resolveDiscoveryCampaignPolicy } from "../src/csi/campaign-policy.js";
import { parseTerritoryInventory } from "../src/csi/inventory.js";
import { parseCompetitionPage } from "../src/csi/parse.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { isPhasePlaceholderTeamName, seasonLabelFromSegment } from "../src/csi/normalize.js";
import type { CsiLocator } from "../src/types.js";
import { CSI_SOURCE_POLICY } from "../src/security/url-policy.js";
import { getAttribute, nextElementSibling, parseHtml, textContent } from "../src/html/dom.js";
import { selectAll } from "../src/html/selector.js";

const OUT_DIR = fileURLToPath(new URL("../fixtures/csi-real-local/discovery-audit/", import.meta.url));
const MANIFEST_PATH = `${OUT_DIR}manifest.json`;
const TIME_ZONE = "Europe/Rome";
const ALLOWED_HOST = CSI_SOURCE_POLICY.allowedHosts[0] ?? "live.centrosportivoitaliano.it";

type PageKind = "region" | "inventory" | "committee" | "group";

interface AuditEntry {
  id: string;
  /**
   * Stable identity of the captured page: SHA-256 (16 hex) of the request URL.
   * The opaque `?j` is inside the hash, never printed, and a report can be
   * matched to a capture without trusting ids that a run generated.
   */
  key: string;
  kind: PageKind;
  file: string;
  /** Full request URL (private manifest only; never printed). */
  requestUrl: string;
  /** Path without query — safe for logs. */
  requestPath: string;
  label: string | null;
  parentId: string | null;
  fetchedAt: string;
  status: number;
  bytes: number;
  sha256: string;
}

interface GroupCoverage {
  id: string;
  key: string;
  region: string;
  committee: string;
  label: string;
  category: string | null;
  path: string;
  teams: number;
  matches: number;
  standingsRows: number;
  matchdays: number[];
  matchesPerMatchday: Record<string, number>;
  giornataHeaders: number;
  /** Calendar cards the page prints vs matches the parser kept (a gap means dropped rows). */
  cardsPublished: number;
  droppedCards: number;
  /** Participant cards printed in the `Squadre iscritte` block, when present. */
  participantCards: number;
  /**
   * 1 when the page's own competition tree lists a group with THIS label whose
   * link is not the URL we fetched: the same group is reachable under two opaque
   * tokens, so a token-derived key would duplicate it.
   */
  selfLabelTokenMismatch: number;
  teamIdsPresent: number;
  kickoffPresent: number;
  venuePresent: number;
  matchIdPresent: number;
  logosPresent: number;
  statusCounts: Record<string, number>;
  standingsStatus: string | null;
  duplicateMatches: number;
  unknownTeamsInMatches: number;
  /** Bracket sides published as `1^ Andata` instead of a team name. */
  placeholderSides: number;
  /** Distinct team names appearing in the calendar, whatever the roster says. */
  distinctMatchSides: number;
  /** True when every calendar side is also a published participant. */
  participantCoverageComplete: boolean;
  diagnostics: Record<string, number>;
  warnings: number;
  errors: number;
}

interface CommitteeCoverage {
  id: string;
  /** Region slug the committee belongs to, as published by the index. */
  region: string;
  label: string;
  path: string;
  /** Season options the page itself publishes (labels, newest first as printed). */
  seasons: string[];
  seasonSegments: string[];
  /**
   * `fetched` when the page was read; `unavailable` when it was not (budget or
   * block). An unavailable page has NO opinion about groups and must never be
   * counted as "publishes no calcio a 5".
   */
  status: "fetched" | "unavailable";
  categories: string[];
  groups: number;
  groupsWithOpaqueToken: number;
  groupsFetched: number;
  diagnostics: Record<string, number>;
}

interface AuditReport {
  generatedAt: string;
  target: { season: string; discipline: string; region: string; through: string };
  budget: { maxRequests: number; used: number; exhausted: boolean };
  requests: Array<{ id: string; path: string; status: number; bytes: number; ms: number; cached: boolean }>;
  /** Where the committee inventory came from, when the run enumerated it. */
  inventory?: { sourcePath: string; regions: number; committees: number };
  /** Per-region reconciliation (empty for single-committee runs). */
  regions: Array<{
    region: string;
    committees: number;
    committeesWithGroups: number;
    groups: number;
    groupsFetched: number;
    teams: number;
    matches: number;
  }>;
  committees: CommitteeCoverage[];
  groups: GroupCoverage[];
  totals: {
    regions: number;
    regionsWithGroups: number;
    committees: number;
    committeesWithGroups: number;
    committeesWithoutGroups: number;
    committeesNotEvaluated: number;
    categories: number;
    groups: number;
    groupsFetched: number;
    teams: number;
    matches: number;
    standingsRows: number;
    matchdays: number;
    duplicateMatches: number;
    unknownTeamsInMatches: number;
    placeholderSides: number;
    groupsWithoutParticipantCoverage: number;
    errors: number;
    warnings: number;
  };
  /** Present only when a source restriction signal halted the campaign. */
  stop?: { reason: string; detail: string; at: string };
  gaps: Array<{ scope: string; reason: string }>;
  notes: string[];
}

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const SEASON = arg("season", "26");
const DISCIPLINE = arg("discipline", "Calcio-a-5");
const REGION = arg("region", "Lombardia");
/** `--region=ALL` enumerates every committee the discipline index publishes. */
const NATIONAL = REGION.toUpperCase() === "ALL";
const THROUGH = arg("through", "calendars");
const LIVE = flag("live");
const REUSE = flag("reuse");
const AS_JSON = flag("json");

if (LIVE) {
  throw new Error("CSI_WEB_HTML_HOLD: this audit tool is offline-only; use the separately authorized guarded mobile API flow");
}

/** New CSI Web/HTML acquisition is suspended; audit only existing local captures. */
const POLICY = resolveDiscoveryCampaignPolicy({
  live: false,
  maxRequests: null,
  requestsPerMinute: null,
});
const MAX_REQUESTS = POLICY.mode === "live" ? POLICY.maxRequests : 0;
const RPM = POLICY.mode === "live" ? POLICY.requestsPerMinute : 1;

if (!["committees", "groups", "calendars"].includes(THROUGH)) {
  throw new Error(`--through must be committees|groups|calendars (got ${THROUGH})`);
}


const sha256 = (body: string): string => createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
/** Page identity: hash of the URL, so the opaque `?j` never reaches a report. */
const pageKey = (url: string): string => sha256(url).slice(0, 16);
const safePath = (url: string): string => new URL(url).pathname;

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

function loadManifest(): AuditEntry[] {
  if (!existsSync(MANIFEST_PATH)) return [];
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as AuditEntry[];
}

function saveManifest(entries: AuditEntry[]): void {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

/** Same host, HTTPS, absolute. Anything else is not a navigable public link. */
function resolveSameHost(raw: string | null, baseUrl: string): string | null {
  if (raw === null || raw.trim().length === 0) return null;
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    if (resolved.protocol !== "https:" || resolved.host !== ALLOWED_HOST) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Committee links on a region index are exactly `<season>/<region>/<committee>`
 * paths. The rule is structural, so no committee name is embedded in code.
 */
function committeeLinks(html: string, baseUrl: string): Array<{ label: string; href: string }> {
  const document = parseHtml(html);
  const out: Array<{ label: string; href: string }> = [];
  const seen = new Set<string>();
  for (const anchor of selectAll(document, "a[href]")) {
    const href = resolveSameHost(getAttribute(anchor, "href"), baseUrl);
    if (href === null) continue;
    const segments = new URL(href).pathname.split("/").filter((part) => part.length > 0);
    if (segments.length !== 3) continue;
    if (segments[0] !== SEASON || segments[1] !== REGION) continue;
    const label = textContent(anchor).trim();
    if (label.length === 0 || seen.has(href)) continue;
    seen.add(href);
    out.push({ label, href });
  }
  return out;
}

async function main(): Promise<void> {
  const referenceDate = new Date().toISOString().slice(0, 10);
  const entries = loadManifest();
  // Entries written before the capture key existed carry no `key`; derive it so
  // a report group can always be traced back to the exact capture it came from.
  let keysBackfilled = false;
  for (const entry of entries) {
    if (entry.key === undefined || entry.key === "") {
      entry.key = pageKey(entry.requestUrl);
      keysBackfilled = true;
    }
  }
  if (keysBackfilled) saveManifest(entries);
  const byUrl = new Map(entries.map((entry) => [entry.requestUrl, entry]));
  const requests: AuditReport["requests"] = [];
  const gaps: AuditReport["gaps"] = [];
  const notes: string[] = [];
  let used = 0;
  let exhausted = false;
  let skippedByBudget = 0;
  let offlineMisses = 0;

  /**
   * The budget counts *effective* HTTP attempts, not pages: every request the
   * client really puts on the wire is charged here (a URL refused by the policy
   * or a name that does not resolve is not a request). With redirects at 0 and
   * no retries, that is one attempt per page — and if the client ever grows
   * another hop, the budget follows it instead of under-counting.
   */
  const client = createCsiDocumentClient({
    limits: { timeoutMs: 25_000, maxBytes: 2 * 1024 * 1024, maxRedirects: 0, requestsPerMinute: RPM, cacheTtlMs: 0 },
    onRequest: () => {
      used += 1;
    },
  });

  /**
   * Reuse rule: a group page is identified by its full URL (several groups share
   * a path and differ only by the opaque token), while region / inventory /
   * committee pages have exactly one document per path — the token is not a
   * stable identity there, so the path is the safe cache key.
   */
  function cached(kind: PageKind, url: string): AuditEntry | undefined {
    if (!REUSE) return undefined;
    if (kind === "group") return byUrl.get(url);
    const path = safePath(url);
    const candidates = entries.filter((entry) => entry.kind === kind && entry.requestPath === path);
    if (candidates.length === 0) return undefined;
    // Several captures may exist for one path (older runs used another id
    // scheme); the newest wins so a resumed batch never refetches what it has.
    return candidates.reduce((best, entry) => (entry.fetchedAt >= best.fetchedAt ? entry : best));
  }

  async function fetchPage(id: string, kind: PageKind, url: string, label: string | null, parentId: string | null): Promise<{ entry: AuditEntry; body: string } | null> {
    const existing = cached(kind, url);
    if (existing !== undefined && existsSync(`${OUT_DIR}${existing.file}`)) {
      return { entry: existing, body: readFileSync(`${OUT_DIR}${existing.file}`, "utf8") };
    }
    // Offline mode (the default): a page that is not in the cache is reported
    // as missing. The network is not touched, and this is not a source signal,
    // so it never trips the circuit breaker.
    if (POLICY.mode === "offline") {
      offlineMisses += 1;
      return null;
    }
    if (used >= MAX_REQUESTS) {
      exhausted = true;
      skippedByBudget += 1;
      return null;
    }
    const started = Date.now();
    try {
      const document = await client.acquire(url, { forceRefresh: true });
      const file = `${id}.html`;
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(`${OUT_DIR}${file}`, document.body, "utf8");
      const entry: AuditEntry = {
        id,
        key: pageKey(url),
        kind,
        file,
        requestUrl: url,
        requestPath: safePath(url),
        label,
        parentId,
        fetchedAt: document.fetchedAt,
        status: document.status,
        bytes: document.bytes,
        sha256: sha256(document.body),
      };
      const index = entries.findIndex((item) => item.id === id);
      if (index >= 0) entries[index] = entry;
      else entries.push(entry);
      byUrl.set(url, entry);
      saveManifest(entries);
      requests.push({ id, path: entry.requestPath, status: document.status, bytes: document.bytes, ms: Date.now() - started, cached: false });
      return { entry, body: document.body };
    } catch (error) {
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : null;
      const cause = (error as { cause?: { code?: unknown } }).cause?.code;
      const reason = error instanceof Error ? error.message : String(error);
      const detail = [code, typeof cause === "string" ? cause : null].filter((part) => part !== null).join("/");
      gaps.push({ scope: `${kind}:${safePath(url)}`, reason: `BLOCKED: ${reason}${detail.length > 0 ? ` [${detail}]` : ""}` });
      requests.push({ id, path: safePath(url), status: 0, bytes: 0, ms: Date.now() - started, cached: false });
      return null;
    }
  }

  const emptyTotals = {
    regions: 0, regionsWithGroups: 0, committees: 0, committeesWithGroups: 0, committeesWithoutGroups: 0,
    committeesNotEvaluated: 0, categories: 0, groups: 0, groupsFetched: 0, teams: 0, matches: 0,
    standingsRows: 0, matchdays: 0, duplicateMatches: 0, unknownTeamsInMatches: 0, placeholderSides: 0, errors: 0, warnings: 0,
  };

  /** The inventory of committees, always taken from a page the source publishes. */
  let committees: Array<{ region: string; label: string; href: string }> = [];
  let inventoryInfo: AuditReport["inventory"];
  let parentId: string | null = null;

  if (NATIONAL) {
    // The discipline index publishes the whole committee tree, region by region.
    const indexUrl = `https://${ALLOWED_HOST}/${SEASON}/${DISCIPLINE}/`;
    const index = await fetchPage(`s${SEASON}-inventory-${DISCIPLINE}`.toLowerCase(), "inventory", indexUrl, `${SEASON} ${DISCIPLINE}`, null);
    if (index === null) {
      report({ generatedAt: new Date().toISOString(), target: { season: SEASON, discipline: DISCIPLINE, region: REGION, through: THROUGH },
        budget: { maxRequests: MAX_REQUESTS, used, exhausted }, requests, regions: [], committees: [], groups: [],
        totals: emptyTotals, gaps: [...gaps, { scope: "inventory", reason: "DISCIPLINE_INDEX_UNAVAILABLE" }], notes });
      process.exitCode = 2;
      return;
    }
    parentId = index.entry.id;
    const inventory = parseTerritoryInventory(index.body, {
      baseUrl: indexUrl,
      host: ALLOWED_HOST,
      season: SEASON,
      discipline: DISCIPLINE,
    });
    for (const entry of inventory.diagnostics) {
      notes.push(`INVENTORY_${entry.code}: ${entry.message}${entry.value === undefined ? "" : ` (${entry.value})`}`);
    }
    committees = inventory.committees.map((item) => ({
      region: item.region,
      label: item.label.length > 0 ? item.label : item.committee,
      href: item.href,
    }));
    inventoryInfo = {
      sourcePath: safePath(indexUrl),
      regions: inventory.regions.length,
      committees: inventory.committees.length,
    };
    notes.push(
      `INVENTORY_SOURCE: ${safePath(indexUrl)} regions=${inventory.regions.length} committees=${inventory.committees.length}`,
    );
    if (committees.length === 0) gaps.push({ scope: "inventory", reason: "NO_COMMITTEES_PUBLISHED" });
  } else {
    const regionUrl = `https://${ALLOWED_HOST}/${SEASON}/${DISCIPLINE}/${REGION}/`;
    const region = await fetchPage(`s${SEASON}-region-${DISCIPLINE}-${REGION}`.toLowerCase(), "region", regionUrl, `${REGION} ${DISCIPLINE}`, null);
    if (region === null) {
      report({ generatedAt: new Date().toISOString(), target: { season: SEASON, discipline: DISCIPLINE, region: REGION, through: THROUGH },
        budget: { maxRequests: MAX_REQUESTS, used, exhausted }, requests, regions: [], committees: [], groups: [],
        totals: emptyTotals, gaps: [...gaps, { scope: "region", reason: "REGION_INDEX_UNAVAILABLE" }], notes });
      process.exitCode = 2;
      return;
    }
    parentId = region.entry.id;
    committees = committeeLinks(region.body, regionUrl).map((item) => ({
      region: REGION,
      label: item.label,
      href: item.href,
    }));
    if (committees.length === 0) {
      gaps.push({ scope: "region", reason: "NO_COMMITTEE_LINKS_PUBLISHED" });
    }
  }

  const committeeCoverage: CommitteeCoverage[] = [];
  const groupCoverage: GroupCoverage[] = [];

  for (const [committeeIndex, committee] of committees.entries()) {
    const committeeSlug = new URL(committee.href).pathname.split("/").filter(Boolean)[2] ?? "?";
    const id = `s${SEASON}-${committee.region}-committee-${String(committeeIndex + 1).padStart(2, "0")}-${committeeSlug}`.toLowerCase();
    const page = await fetchPage(id, "committee", committee.href, committee.label, parentId);
    const coverage: CommitteeCoverage = {
      id, region: committee.region, label: committee.label, path: safePath(committee.href), status: "unavailable",
      seasons: [], seasonSegments: [], categories: [], groups: 0, groupsWithOpaqueToken: 0, groupsFetched: 0, diagnostics: {},
    };
    committeeCoverage.push(coverage);
    if (page === null) {
      if (client.stopReason() !== null) break;
      continue;
    }
    coverage.status = "fetched";
    if (THROUGH === "committees") continue;

    // A committee page publishes every sport it runs; the discipline is not in
    // its path, so it is stated explicitly instead of guessed from the URL.
    const discovery = parseCompetitionDiscovery(page.body, {
      profile: CSI_PROFILE_LIVE_V1,
      baseUrl: committee.href,
      disciplineLabel: DISCIPLINE.replace(/-/g, " "),
    });
    for (const item of discovery.diagnostics) coverage.diagnostics[item.code] = (coverage.diagnostics[item.code] ?? 0) + 1;
    coverage.seasons = discovery.seasons.map((season) => season.label);
    coverage.seasonSegments = discovery.seasons.map((season) => season.segment).filter((segment): segment is string => segment !== null);
    coverage.groups = discovery.groups.length;
    coverage.groupsWithOpaqueToken = discovery.groups.filter((group) => group.token !== null).length;
    coverage.categories = [...new Set(discovery.groups.map((group) => group.category ?? "?"))].sort();
    if (discovery.groups.length === 0) {
      notes.push(`NO_FOOTBALL5_PUBLISHED: ${safePath(committee.href)} publishes no Calcio a 5 group`);
      continue;
    }
    // Every published link must carry the opaque token: two groups of the same
    // competition segment are told apart only by it.
    if (coverage.groupsWithOpaqueToken !== coverage.groups) {
      gaps.push({ scope: safePath(committee.href), reason: `GROUP_LINK_WITHOUT_OPAQUE_TOKEN: ${coverage.groups - coverage.groupsWithOpaqueToken}` });
    }
    if (THROUGH === "groups") continue;

    for (const [groupIndex, group] of discovery.groups.entries()) {
      const groupId = `${id}-g${String(groupIndex + 1).padStart(2, "0")}`;
      const groupPage = await fetchPage(groupId, "group", group.href, group.label, page.entry.id);
      if (groupPage === null) {
        // A restriction signal is terminal for the whole campaign: no next
        // group, no next committee, no second try.
        if (client.stopReason() !== null) break;
        continue;
      }
      coverage.groupsFetched += 1;
      groupCoverage.push(coverGroup(groupId, committee.region, committee.label, group.label, group.category, group.href, groupPage.body, DISCIPLINE.replace(/-/g, " ")));
    }
    if (client.stopReason() !== null) break;
  }

  const totals = {
    regions: new Set(committeeCoverage.map((item) => item.region)).size,
    regionsWithGroups: new Set(
      committeeCoverage.filter((item) => item.status === "fetched" && item.groups > 0).map((item) => item.region),
    ).size,
    committees: committeeCoverage.length,
    committeesNotEvaluated: committeeCoverage.filter((item) => item.status === "unavailable").length,
    // With `--through=committees` no committee page is parsed for groups, so the
    // "empty" counters must stay at zero instead of claiming twelve empties.
    committeesWithGroups:
      THROUGH === "committees"
        ? 0
        : committeeCoverage.filter((item) => item.status === "fetched" && item.groups > 0).length,
    committeesWithoutGroups:
      THROUGH === "committees"
        ? 0
        : committeeCoverage.filter((item) => item.status === "fetched" && item.groups === 0).length,
    categories: new Set(committeeCoverage.flatMap((item) => item.categories)).size,
    groups: committeeCoverage.reduce((sum, item) => sum + item.groups, 0),
    groupsFetched: groupCoverage.length,
    teams: groupCoverage.reduce((sum, item) => sum + item.teams, 0),
    matches: groupCoverage.reduce((sum, item) => sum + item.matches, 0),
    standingsRows: groupCoverage.reduce((sum, item) => sum + item.standingsRows, 0),
    matchdays: groupCoverage.reduce((sum, item) => sum + item.matchdays.length, 0),
    duplicateMatches: groupCoverage.reduce((sum, item) => sum + item.duplicateMatches, 0),
    unknownTeamsInMatches: groupCoverage.reduce((sum, item) => sum + item.unknownTeamsInMatches, 0),
    placeholderSides: groupCoverage.reduce((sum, item) => sum + item.placeholderSides, 0),
    groupsWithoutParticipantCoverage: groupCoverage.filter((item) => !item.participantCoverageComplete).length,
    errors: groupCoverage.reduce((sum, item) => sum + item.errors, 0),
    warnings: groupCoverage.reduce((sum, item) => sum + item.warnings, 0),
  };

  for (const group of groupCoverage) {
    if (!group.participantCoverageComplete) {
      notes.push(
        `PARTICIPANTS_NOT_PUBLISHED: ${group.committee}/${group.label} matchSides=${group.distinctMatchSides} participants=${group.teams} (the page prints calendar sides the roster block does not list; team identity for these groups can only come from the calendar)`,
      );
    }
    if (group.placeholderSides > 0) {
      notes.push(
        `PLACEHOLDER_SIDES: ${group.committee}/${group.label} n=${group.placeholderSides} (source publishes a phase label such as "1^ Andata" instead of a team name)`,
      );
    }
    if (group.droppedCards > 0) {
      gaps.push({ scope: `${group.committee}/${group.label}`, reason: `DROPPED_CALENDAR_CARDS: ${group.droppedCards}` });
    }
    if (group.duplicateMatches > 0) {
      gaps.push({ scope: `${group.committee}/${group.label}`, reason: `DUPLICATE_MATCH_KEYS: ${group.duplicateMatches}` });
    }
    if (group.selfLabelTokenMismatch > 0) {
      gaps.push({
        scope: `${group.committee}/${group.label}`,
        reason: "SELF_LABEL_TOKEN_MISMATCH: the page lists this group under a different opaque token (token is not a stable group identity)",
      });
    }
  }

  // Per-region reconciliation: a region whose committees were never read must
  // never look like a region that publishes no Calcio a 5.
  const regionNames = [...new Set(committeeCoverage.map((item) => item.region))];
  const regions = regionNames.map((region) => {
    const committeesOfRegion = committeeCoverage.filter((item) => item.region === region);
    const groupsOfRegion = groupCoverage.filter((item) => item.region === region);
    return {
      region,
      committees: committeesOfRegion.length,
      committeesWithGroups:
        THROUGH === "committees"
          ? 0
          : committeesOfRegion.filter((item) => item.status === "fetched" && item.groups > 0).length,
      groups: committeesOfRegion.reduce((sum, item) => sum + item.groups, 0),
      groupsFetched: groupsOfRegion.length,
      teams: groupsOfRegion.reduce((sum, item) => sum + item.teams, 0),
      matches: groupsOfRegion.reduce((sum, item) => sum + item.matches, 0),
    };
  });

  for (const item of committeeCoverage) {
    if (item.status === "unavailable") {
      gaps.push({ scope: `committee:${item.path}`, reason: "COMMITTEE_PAGE_NOT_EVALUATED: no group/team claim is made for it" });
    }
  }

  if (offlineMisses > 0) {
    gaps.push({
      scope: "offline",
      reason: `OFFLINE_CACHE_MISS: ${offlineMisses} page(s) not in the local capture cache and never requested (this utility is offline-only while CSI Web/HTML acquisition is on hold)`,
    });
  }

  // A halted campaign is reported as such and fails the run: it is never
  // rounded up to "fewer groups published".
  const stop = client.stopReason();
  if (stop !== null) {
    gaps.push({
      scope: "campaign",
      reason: `CAMPAIGN_STOPPED: ${stop.reason} — ${stop.detail} (no further request was issued)`,
    });
  }

  // Only a `calendars` run claims to read group pages. A `groups`/`committees`
  // run stops at the discovery level on purpose, and must not be reported as an
  // incomplete calendar walk (that would look like a source failure).
  if (THROUGH === "calendars" && totals.groupsFetched !== totals.groups) {
    gaps.push({
      scope: "groups",
      reason: `NOT_FETCHED: ${totals.groups - totals.groupsFetched}/${totals.groups}${exhausted ? ` (budget stopped the run after ${used} request(s); ${skippedByBudget} page(s) skipped deliberately)` : ""}`,
    });
  }

  report({
    generatedAt: new Date().toISOString(),
    target: { season: SEASON, discipline: DISCIPLINE, region: REGION, through: THROUGH },
    budget: { maxRequests: MAX_REQUESTS, used, exhausted },
    ...(inventoryInfo === undefined ? {} : { inventory: inventoryInfo }),
    ...(stop === null ? {} : { stop }),
    requests,
    regions,
    committees: committeeCoverage,
    groups: groupCoverage,
    totals,
    gaps,
    notes,
  });
  if (
    exhausted ||
    stop !== null ||
    offlineMisses > 0 ||
    gaps.some((item) => item.reason.startsWith("NOT_FETCHED"))
  ) {
    process.exitCode = 2;
  }
}

function coverGroup(
  id: string,
  region: string,
  committee: string,
  label: string,
  category: string | null,
  url: string,
  body: string,
  disciplineLabel: string,
): GroupCoverage {
  const parsed = parseCompetitionPage(body, {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: url,
    timeZone: TIME_ZONE,
    referenceDate: new Date().toISOString().slice(0, 10),
    locator: buildLocator(url, label),
  });
  const diagnostics: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const item of parsed.diagnostics) {
    diagnostics[item.code] = (diagnostics[item.code] ?? 0) + 1;
    if (item.severity === "error") errors += 1;
    if (item.severity === "warning") warnings += 1;
  }
  const known = new Set(parsed.teams.map((team) => team.name.trim().toLowerCase()));
  let unknownTeamsInMatches = 0;
  let placeholderSides = 0;
  for (const match of parsed.matches) {
    for (const side of [match.home, match.away]) {
      const name = side.name.trim();
      if (known.has(name.toLowerCase())) continue;
      if (isPhasePlaceholderTeamName(name)) {
        placeholderSides += 1;
        continue;
      }
      unknownTeamsInMatches += 1;
    }
  }
  const sides = new Set<string>();
  for (const match of parsed.matches) {
    for (const side of [match.home, match.away]) sides.add(side.name.trim().toLowerCase());
  }
  const distinctMatchSides = sides.size;
  const participantCoverageComplete = unknownTeamsInMatches === 0;
  const perDay: Record<string, number> = {};
  for (const match of parsed.matches) {
    const key = String(match.matchday ?? "?");
    perDay[key] = (perDay[key] ?? 0) + 1;
  }
  const statusCounts: Record<string, number> = {};
  for (const match of parsed.matches) statusCounts[match.resultStatus] = (statusCounts[match.resultStatus] ?? 0) + 1;
  const own = parseCompetitionDiscovery(body, { profile: CSI_PROFILE_LIVE_V1, baseUrl: url, disciplineLabel });
  const sameLabel = own.groups.filter((group) => group.label === label);
  const selfLabelTokenMismatch =
    sameLabel.length > 0 && !sameLabel.some((group) => group.href === url) ? 1 : 0;
  const document = parseHtml(body);
  const giornataHeaders = selectAll(document, "div.label-giornata").length;
  const cardsPublished = selectAll(document, "div.row-card").length;

  // Participant cards of the "Squadre iscritte" block (heading-parent list).
  let participantCards = 0;
  for (const heading of selectAll(document, "h6.card-title")) {
    if (!textContent(heading).toLowerCase().includes("squadre iscritte")) continue;
    const sibling = nextElementSibling(heading);
    if (sibling !== null) participantCards = selectAll(sibling, "li.list-group-item").length;
    break;
  }


  return {
    id,
    key: pageKey(url),
    region,
    committee,
    label,
    category,
    path: safePath(url),
    teams: parsed.teams.length,
    matches: parsed.matches.length,
    standingsRows: parsed.standings.length,
    matchdays: [...new Set(parsed.matches.map((match) => match.matchday).filter((day): day is number => day !== null))].sort((a, b) => a - b),
    matchesPerMatchday: perDay,
    giornataHeaders,
    cardsPublished,
    droppedCards: Math.max(0, cardsPublished - parsed.matches.length),
    participantCards,
    selfLabelTokenMismatch,
    teamIdsPresent: parsed.matches.filter((match) => match.home.csiTeamId !== null && match.away.csiTeamId !== null).length,
    kickoffPresent: parsed.matches.filter((match) => match.kickoff !== null).length,
    venuePresent: parsed.matches.filter((match) => match.venue !== null).length,
    matchIdPresent: parsed.matches.filter((match) => match.csiMatchId !== null).length,
    logosPresent: parsed.teams.filter((team) => team.logoUrl !== null).length,
    statusCounts,
    standingsStatus: parsed.standingsStatus,
    duplicateMatches: diagnostics.duplicate_match_identifier ?? 0,
    unknownTeamsInMatches,
    placeholderSides,
    distinctMatchSides,
    participantCoverageComplete,
    diagnostics,
    warnings,
    errors,
  };
}

function report(result: AuditReport): void {
  // The machine-readable report is the offline replay's input, so it is written
  // next to the captures (private, git-ignored) on every run.
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    const name = `report-${result.target.season}-${result.target.region}-${result.target.through}.json`.toLowerCase();
    writeFileSync(`${OUT_DIR}${name}`, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  } catch {
    // A read-only filesystem must not stop the audit from printing its summary.
  }
  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const line = (text: string): void => {
    process.stdout.write(`${text}\n`);
  };
  line(`CSI discovery audit — ${result.target.discipline} ${result.target.season} / ${result.target.region} (through=${result.target.through})`);
  line(`requests: ${result.budget.used}/${result.budget.maxRequests}${result.budget.exhausted ? " BUDGET_EXHAUSTED" : ""}`);
  line("");
  line("committee                     | path                                    | seasons | cats | groups | fetched");
  for (const committee of result.committees) {
    line(
      `${(committee.status === "unavailable" ? `${committee.label} (N/A)` : committee.label).padEnd(28).slice(0, 28)} | ${committee.path.padEnd(38).slice(0, 38)} | ${String(committee.seasons.length).padStart(7)} | ${String(committee.categories.length).padStart(4)} | ${String(committee.groups).padStart(6)} | ${String(committee.groupsFetched).padStart(7)}`,
    );
  }
  line("");
  if (result.inventory !== undefined) {
    line(
      `INVENTORY ${result.inventory.sourcePath} regions=${result.inventory.regions} committees=${result.inventory.committees}`,
    );
  }
  if (result.regions.length > 1 || NATIONAL) {
    line("region                        | committees | withCa5 | groups | fetched | teams | games");
    for (const region of result.regions) {
      line(
        `${region.region.padEnd(29).slice(0, 29)} | ${String(region.committees).padStart(10)} | ${String(region.committeesWithGroups).padStart(7)} | ${String(region.groups).padStart(6)} | ${String(region.groupsFetched).padStart(7)} | ${String(region.teams).padStart(5)} | ${String(region.matches).padStart(5)}`,
      );
    }
    line("");
  }
  if (result.groups.length > 0) {
    line("group                                | teams | games | days | standings | kickoff | venue | ids | logos");
    for (const group of result.groups) {
      line(
        `${(`${group.committee}/${group.label}`).padEnd(36).slice(0, 36)} | ${String(group.teams).padStart(5)} | ${String(group.matches).padStart(5)} | ${String(group.matchdays.length).padStart(4)} | ${String(group.standingsRows).padStart(9)} | ${String(group.kickoffPresent).padStart(7)} | ${String(group.venuePresent).padStart(5)} | ${String(group.matchIdPresent).padStart(3)} | ${String(group.logosPresent).padStart(5)}`,
      );
    }
    line("");
  }
  line(
    `TOTALS committees=${result.totals.committees} withGroups=${result.totals.committeesWithGroups} empty=${result.totals.committeesWithoutGroups} categories=${result.totals.categories} groups=${result.totals.groups} fetched=${result.totals.groupsFetched}`,
  );
  line(
    `       teams=${result.totals.teams} matches=${result.totals.matches} standings=${result.totals.standingsRows} matchdays=${result.totals.matchdays} duplicates=${result.totals.duplicateMatches} unknownTeamsInMatches=${result.totals.unknownTeamsInMatches} errors=${result.totals.errors} warnings=${result.totals.warnings}`,
  );
  for (const note of result.notes) line(`NOTE ${note}`);
  for (const gap of result.gaps) line(`GAP  ${gap.scope} — ${gap.reason}`);
}

await main();
