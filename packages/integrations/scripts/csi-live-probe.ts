/**
 * CSI Live probe — CSI-S3B acquisition evidence.
 *
 * Performs ONE ordinary HTTP GET per configured competition URL through the
 * same guarded client the adapter uses (allowlist, DNS check, timeout, size
 * cap, rate limit, retry/backoff), optionally reads robots.txt first, and
 * prints a JSON summary. It never writes HTML to disk and never prints page
 * content: only counts, digests, statuses and diagnostics.
 *
 * Usage:
 *   node --import tsx packages/integrations/scripts/csi-live-probe.ts <url> [--robots] [--quiet]
 *
 * A 200 response is evidence that the page is publicly readable; it is NOT a
 * licence to reuse the content.
 */
import { lookup } from "node:dns/promises";
import { createDocumentClient } from "../src/acquire/client.js";
import { runCsiSync } from "../src/csi/pipeline.js";
import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { CSI_SOURCE_POLICY, validateSourceUrl } from "../src/security/url-policy.js";
import { defaultCsiSourceConfig } from "../src/source-config.js";
import type { CsiLocator } from "../src/types.js";

const USER_AGENT = "myteam-platform-csi-probe/0.1 (research; +https://github.com/SimoGatti04/myteam-platform)";

interface RobotsResult {
  url: string;
  status: number | null;
  readable: boolean;
  fetchedBytes?: number;
  /** Rules that apply to our user agent. */
  disallow: string[];
  allow: string[];
  verdict: "allowed" | "disallowed" | "not-readable" | "none";
}

function parseRobots(body: string): { disallow: string[]; allow: string[] } {
  const disallow: string[] = [];
  const allow: string[] = [];
  let applies = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.split("#")[0]?.trim() ?? "";
    if (line.length === 0) continue;
    const [rawKey, ...rest] = line.split(":");
    const key = (rawKey ?? "").trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      applies = value === "*";
      continue;
    }
    if (!applies) continue;
    if (key === "disallow" && value.length > 0) disallow.push(value);
    if (key === "allow" && value.length > 0) allow.push(value);
  }
  return { disallow, allow };
}

function robotsVerdict(path: string, rules: { disallow: string[]; allow: string[] }): "allowed" | "disallowed" {
  const longest = (patterns: string[]): number =>
    patterns.filter((pattern) => path.startsWith(pattern)).reduce((max, pattern) => Math.max(max, pattern.length), -1);
  const disallowed = longest(rules.disallow);
  const allowed = longest(rules.allow);
  return allowed >= disallowed && disallowed >= 0 ? "allowed" : disallowed >= 0 ? "disallowed" : "allowed";
}

async function readRobots(target: URL): Promise<RobotsResult> {
  const url = new URL("/robots.txt", target).toString();
  const result: RobotsResult = { url, status: null, readable: false, disallow: [], allow: [], verdict: "none" };
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: { "user-agent": USER_AGENT, accept: "text/plain" },
      signal: AbortSignal.timeout(15_000),
    });
    result.status = response.status;
    const text = response.status === 200 ? (await response.text()).slice(0, 64_000) : "";
    result.fetchedBytes = text.length;
    if (response.status === 200) {
      const rules = parseRobots(text);
      result.readable = true;
      result.disallow = rules.disallow.slice(0, 40);
      result.allow = rules.allow.slice(0, 40);
      result.verdict = robotsVerdict(target.pathname, rules);
    } else {
      // RFC 9309: an unreadable robots.txt is not a blanket prohibition, but it
      // must be disclosed. A challenge/403 means "unknown", not "permitted".
      result.verdict = "not-readable";
    }
  } catch (error) {
    result.verdict = "not-readable";
    result.status = null;
    void error;
  }
  return result;
}

function locatorFor(url: string, config: ReturnType<typeof defaultCsiSourceConfig>): CsiLocator {
  const parsed = new URL(url);
  const parts = parsed.pathname.split("/").filter((part) => part.length > 0);
  return {
    sourceId: config.id,
    seasonLabel: String(parsed.pathname.split("/")[1] ?? ""),
    seasonSegment: parts[0] ?? null,
    regionSlug: parts[2] ?? null,
    committeeSlug: parts[3] ?? null,
    disciplineSlug: parts[1] ?? null,
    competitionSegment: parts[4] ?? null,
    groupLabel: null,
    url: parsed.toString(),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const withRobots = args.includes("--robots");
  const url = args.find((arg) => arg.startsWith("http"));
  if (url === undefined) {
    console.error("usage: csi-live-probe.ts <group-url> [--robots]");
    process.exitCode = 2;
    return;
  }

  validateSourceUrl(url, CSI_SOURCE_POLICY);
  const config = defaultCsiSourceConfig();
  const target = new URL(url);
  const robots = withRobots ? await readRobots(target) : null;

  const client = createDocumentClient({
    policy: CSI_SOURCE_POLICY,
    limits: config.limits,
    resolveHost: async (hostname: string) => {
      const addresses = await lookup(hostname, { all: true });
      return addresses.map((entry) => entry.address);
    },
  });

  const startedAt = new Date().toISOString();
  // Single fetch: the guarded client caches, so the sync below reuses this body.
  const document = await client.acquire(url);
  const result = await runCsiSync({
    client,
    config,
    locator: locatorFor(url, config),
    profile: CSI_PROFILE_LIVE_V1,
    now: new Date(),
  });

  const statusCounts: Record<string, number> = {};
  for (const match of result.snapshot.matches) {
    statusCounts[match.resultStatus] = (statusCounts[match.resultStatus] ?? 0) + 1;
  }
  const diagnostics: Record<string, number> = {};
  for (const entry of result.snapshot.warnings) {
    diagnostics[entry.code] = (diagnostics[entry.code] ?? 0) + 1;
  }
  const discovery = parseCompetitionDiscovery(await client.acquire(url).then((document) => document.body), {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: url,
  });

  const summary = {
    startedAt,
    robots,
    acquisition: {
      url: document.url,
      status: document.status,
      bytes: document.bytes,
      fetchedAt: document.fetchedAt,
      fromCache: document.fromCache,
    },
    syncReusedCache: result.acquisition.fromCache,
    snapshot: {
      digest: result.snapshot.digest,
      parserProfile: result.snapshot.parserProfile,
      competitionTitle: result.snapshot.competitionTitle,
      committee: result.parsed.committee,
      groupLabel: result.snapshot.locator.groupLabel,
      teams: result.snapshot.teams.length,
      teamsWithoutId: result.snapshot.teams.filter((team) => team.csiTeamId === null).length,
      matches: result.snapshot.matches.length,
      statusCounts,
      standingsRows: result.snapshot.standings.length,
      standingsStatus: result.snapshot.standingsStatus,
      provisionalRows: result.snapshot.standings.filter((row) => row.provisionalMarker === true).length,
      firstMatch: result.snapshot.matches[0] ?? null,
      lastMatch: result.snapshot.matches[result.snapshot.matches.length - 1] ?? null,
    },
    plan: {
      requiresConfirmation: result.plan.requiresConfirmation,
      conflicts: result.plan.conflicts,
      intents: result.plan.matches.length,
      publication: [...new Set(result.plan.matches.map((intent) => intent.publication))],
    },
    diagnostics,
    discovery: {
      seasons: discovery.seasons.map((season) => season.label),
      groups: discovery.groups.length,
      currentGroup: discovery.groups.find((group) => group.href === url)?.label ?? null,
      currentCategory: discovery.groups.find((group) => group.href === url)?.category ?? null,
    },
  };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

await main();
