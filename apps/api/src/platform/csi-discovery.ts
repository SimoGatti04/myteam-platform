import {
  CSI_LIVE_HOST,
  CSI_PROFILE_LIVE_V1,
  CSI_SOURCE_POLICY,
  csiGroupKey,
  elementChildren,
  getAttribute,
  parseHtml,
  defaultCsiSourceConfig,
  parseCompetitionDiscovery,
  runCsiSync,
  validateSourceUrl,
  type DocumentClient,
  type Diagnostic,
} from "@myteam/integrations";
import { DomainError } from "./errors.js";

const INDEX_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;
const SEASON_SEGMENT = /^\d{2,4}$/;

function safePathSegment(segment: string): boolean {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded !== "." && decoded !== ".." && !/[\/\\\u0000-\u001f\u007f]/.test(decoded) && /^[A-Za-z0-9][A-Za-z0-9.-]{0,79}$/.test(decoded);
  } catch {
    return false;
  }
}
const SAFE_DIAGNOSTIC = (items: readonly Diagnostic[]) => items.map(({ code, severity, message, path }) => ({ code, severity, message, ...(path === undefined ? {} : { path }) }));

type DiscoveryClient = DocumentClient;

function safeSegment(value: unknown, field: string, pattern = INDEX_SEGMENT): string {
  const valid = typeof value === "string" && (pattern === INDEX_SEGMENT ? safePathSegment(value) : pattern.test(value));
  if (!valid) throw new DomainError(400, `invalid_${field}`);
  return value as string;
}

function validateGroupUrl(value: unknown): { url: URL; seasonSegment: string; competitionSegment: string } {
  if (typeof value !== "string" || value.length > 2048) throw new DomainError(400, "invalid_group_url");
  let url: URL;
  try {
    url = validateSourceUrl(value, CSI_SOURCE_POLICY);
  } catch {
    throw new DomainError(400, "invalid_group_url");
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (![4, 5].includes(segments.length) || !SEASON_SEGMENT.test(segments[0]!) || segments.some((part) => !safePathSegment(part))) {
    throw new DomainError(400, "invalid_group_path");
  }
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  const pairs = rawQuery.split("&").filter(Boolean);
  if (pairs.length !== 1 || !pairs[0]!.startsWith("j=") || pairs[0]!.length <= 2) {
    throw new DomainError(400, "invalid_group_key");
  }
  return { url, seasonSegment: segments[0]!, competitionSegment: segments.at(-1)! };
}


function seasonLabel(segment: string): string {
  if (segment.length === 2) {
    const start = 2000 + Number(segment);
    return `${start}/${String((start + 1) % 100).padStart(2, "0")}`;
  }
  if (segment.length === 4) return `${segment}/${String((Number(segment) + 1) % 100).padStart(2, "0")}`;
  return segment;
}

function optionLabel(segment: string): string {
  return decodeURIComponent(segment).replaceAll("-", " ").replaceAll("%2E", ".");
}

/** Read only combinations explicitly published as canonical links by the CSI index. */
export async function discoverCsiContexts(_input: Record<string, never>, client: DiscoveryClient) {
  const root = `https://${CSI_LIVE_HOST}/`;
  try {
    const acquired = await client.acquire(root);
    if (acquired.status !== 200) throw new Error("index_unavailable");
    const responseUrl = validateSourceUrl(acquired.url, CSI_SOURCE_POLICY);
    if (responseUrl.pathname !== "/" || responseUrl.search !== "") throw new Error("unexpected_index_location");
    if (Buffer.byteLength(acquired.body, "utf8") > 2 * 1024 * 1024) throw new Error("index_too_large");

    const document = parseHtml(acquired.body);
    const contexts = new Map<string, { season: { label: string; value: string }; discipline: { label: string; value: string }; region: { label: string; value: string }; committee: { label: string; value: string } }>();
    const visit = (node: ReturnType<typeof parseHtml> | import("@myteam/integrations").DomElement): void => {
      for (const child of elementChildren(node)) {
        if (child.tag === "a") {
          const href = getAttribute(child, "href");
          if (href !== null) {
            try {
              const url = validateSourceUrl(new URL(href, root).toString(), CSI_SOURCE_POLICY);
              const segments = url.pathname.split("/").filter(Boolean);
              const pairs = url.search.slice(1).split("&").filter(Boolean);
              const nationalIndex = segments.length >= 3 && segments[2]!.toLowerCase() === "nazionale";
              const validContextPath = (nationalIndex && segments.length >= 3) || (!nationalIndex && [4, 5].includes(segments.length));
              if (validContextPath && SEASON_SEGMENT.test(segments[0]!) &&
                  segments.every(safePathSegment) && pairs.length === 1 && pairs[0]!.startsWith("j=") && pairs[0]!.length > 2) {
                const [season, discipline, region] = segments;
                const committee = nationalIndex ? "Nazionale" : segments[3]!;
                const key = JSON.stringify([season, discipline, region, committee]);
                contexts.set(key, {
                  season: { label: seasonLabel(season!), value: season! },
                  discipline: { label: optionLabel(discipline!), value: discipline! },
                  region: { label: optionLabel(region!), value: region! },
                  committee: { label: optionLabel(committee!), value: committee! },
                });
              }
            } catch { /* Ignore malformed or non-CSI links; never turn them into choices. */ }
          }
        }
        visit(child);
      }
    };
    visit(document);
    const result = [...contexts.values()];
    return { contexts: result, diagnostics: result.length ? [] : [{ code: "discovery_contexts_unavailable", severity: "warning", message: "The CSI index did not publish any usable season and competition context links" }] };
  } catch {
    return { contexts: [], diagnostics: [{ code: "discovery_contexts_unavailable", severity: "warning", message: "The CSI index could not be safely read; no context choices were inferred" }] };
  }
}

function nodeText(node: ReturnType<typeof parseHtml> | import("@myteam/integrations").DomElement): string {
  return node.children.map((child) => child.type === "text" ? child.value : nodeText(child)).join("");
}

/** Expand a provider-published context using its own official committee navigation. */
export async function discoverCsiCommittees(
  input: { seasonSegment: unknown; disciplineSlug: unknown; regionSlug: unknown; seedCommitteeSlug: unknown },
  client: DiscoveryClient,
) {
  const seasonSegment = safeSegment(input.seasonSegment, "season_segment", SEASON_SEGMENT);
  const disciplineSlug = safeSegment(input.disciplineSlug, "discipline_slug");
  const regionSlug = safeSegment(input.regionSlug, "region_slug");
  const seedCommitteeSlug = safeSegment(input.seedCommitteeSlug, "committee_slug");
  if (regionSlug.toLowerCase() === "nazionale") {
    return { committees: [{ label: "Nazionale", value: "Nazionale" }], diagnostics: [] };
  }
  const published = await discoverCsiContexts({}, client);
  if (!published.contexts.some((context) => context.season.value === seasonSegment && context.discipline.value === disciplineSlug && context.region.value === regionSlug && context.committee.value === seedCommitteeSlug)) {
    return { committees: [], diagnostics: [{ code: "discovery_committee_seed_unpublished", severity: "warning", message: "The seed committee was not present in the provider-published context list" }] };
  }
  const requestUrl = new URL(`${seasonSegment}/${disciplineSlug}/${regionSlug}/${seedCommitteeSlug}/`, `https://${CSI_LIVE_HOST}/`);
  try {
    const acquired = await client.acquire(requestUrl.toString());
    if (acquired.status !== 200) throw new Error("index_unavailable");
    const responseUrl = validateSourceUrl(acquired.url, CSI_SOURCE_POLICY);
    if (responseUrl.href !== requestUrl.href) throw new Error("unexpected_index_location");
    if (Buffer.byteLength(acquired.body, "utf8") > 2 * 1024 * 1024) throw new Error("index_too_large");
    const document = parseHtml(acquired.body);
    const committees = new Map<string, { label: string; value: string }>();
    const visit = (node: ReturnType<typeof parseHtml> | import("@myteam/integrations").DomElement): void => {
      for (const child of elementChildren(node)) {
        if (child.tag === "a" && (getAttribute(child, "class") ?? "").split(/\s+/).includes("nav-link")) {
          const href = getAttribute(child, "href");
          if (href) {
            try {
              const url = validateSourceUrl(new URL(href, responseUrl).toString(), CSI_SOURCE_POLICY);
              const segments = url.pathname.split("/").filter(Boolean);
              const query = url.search.slice(1).split("&").filter(Boolean);
              const isShortCommitteePath = segments.length === 3 && segments[0] === seasonSegment && segments[1] === regionSlug;
              const isFullCommitteePath = segments.length === 4 && segments[0] === seasonSegment && segments[1] === disciplineSlug && segments[2] === regionSlug;
              const slug = segments.at(-1);
              const label = nodeText(child).replace(/\s+/g, " ").trim();
              if ((isShortCommitteePath || isFullCommitteePath) && slug && safePathSegment(slug) && query.length === 1 && query[0]!.startsWith("j=") && query[0]!.length > 2 && label) {
                committees.set(slug, { label, value: slug });
              }
            } catch { /* Ignore untrusted or out-of-scope navigation links. */ }
          }
        }
        visit(child);
      }
    };
    visit(document);
    const result = [...committees.values()];
    if (!result.some((committee) => committee.value === seedCommitteeSlug)) {
      return { committees: [], diagnostics: [{ code: "discovery_committees_unavailable", severity: "warning", message: "The selected CSI index did not publish a complete committee navigation" }] };
    }
    return { committees: result, diagnostics: [] };
  } catch {
    return { committees: [], diagnostics: [{ code: "discovery_committees_unavailable", severity: "warning", message: "The selected CSI index could not be safely read; no committee choices were inferred" }] };
  }
}

export async function discoverCsiGroups(
  input: { seasonSegment: unknown; disciplineSlug: unknown; regionSlug: unknown; committeeSlug: unknown },
  client: DiscoveryClient,
) {
  const seasonSegment = safeSegment(input.seasonSegment, "season_segment", SEASON_SEGMENT);
  const disciplineSlug = safeSegment(input.disciplineSlug, "discipline_slug");
  const regionSlug = safeSegment(input.regionSlug, "region_slug");
  const committeeSlug = safeSegment(input.committeeSlug, "committee_slug");
  const isNational = regionSlug.toLowerCase() === "nazionale" && committeeSlug.toLowerCase() === "nazionale";
  const path = isNational ? `${seasonSegment}/${disciplineSlug}/${regionSlug}/` : `${seasonSegment}/${disciplineSlug}/${regionSlug}/${committeeSlug}/`;
  const url = new URL(path, `https://${CSI_LIVE_HOST}/`);
  try {
    const acquired = await client.acquire(url.toString());
    const parsed = parseCompetitionDiscovery(acquired.body, { profile: CSI_PROFILE_LIVE_V1, baseUrl: acquired.url });
    const groups = parsed.groups.flatMap((group) => {
      try {
        const checked = validateGroupUrl(group.href);
        const segments = checked.url.pathname.split("/").filter(Boolean);
        const expectedPrefix = isNational ? [seasonSegment, disciplineSlug, regionSlug] : [seasonSegment, disciplineSlug, regionSlug, committeeSlug];
        if (checked.seasonSegment !== seasonSegment || expectedPrefix.some((segment, i) => segments[i] !== segment) || segments.length !== expectedPrefix.length + 1) return [];
        return [{ label: group.label, category: group.category, groupUrl: checked.url.toString(), groupKey: csiGroupKey(checked.url.toString()), seasonSegment, competitionSegment: checked.competitionSegment }];
      } catch {
        return [];
      }
    });
    const diagnostics = SAFE_DIAGNOSTIC(parsed.diagnostics);
    if (groups.length < parsed.groups.length) diagnostics.push({ code: "discovery_group_links_rejected", severity: "warning", message: "One or more index links failed CSI URL or requested path-scope validation" });
    const seasons = parsed.seasons.flatMap((season) => {
      try {
        const href = validateSourceUrl(season.href, CSI_SOURCE_POLICY);
        const parts = href.pathname.split("/").filter(Boolean);
        if (parts.length !== 1 || !SEASON_SEGMENT.test(parts[0]!)) return [];
        return [{ label: season.label, segment: parts[0]!, href: href.toString() }];
      } catch {
        return [];
      }
    });
    return { groups, seasons, diagnostics };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(502, "csi_discovery_unavailable");
  }
}

export async function discoverCsiTeams(input: { groupUrl: unknown }, client: DiscoveryClient) {
  const checked = validateGroupUrl(input.groupUrl);
  const parts = checked.url.pathname.split("/").filter(Boolean);
  const config = defaultCsiSourceConfig();
  const locator = {
    sourceId: config.id,
    seasonLabel: checked.seasonSegment,
    seasonSegment: checked.seasonSegment,
    disciplineSlug: parts[1]!,
    regionSlug: parts[2]!,
    committeeSlug: parts.length === 5 ? parts[3]! : parts[2]!,
    competitionSegment: checked.competitionSegment,
    groupLabel: null,
    url: checked.url.toString(),
  };
  try {
    const result = await runCsiSync({ client, config, locator, profile: CSI_PROFILE_LIVE_V1, forceRefresh: true });
    if (!result.assessment.importable) throw new DomainError(422, "csi_group_page_unrecognised");
    if (result.snapshot.standings.length < 2 || result.snapshot.standings.length > 100) {
      throw new DomainError(422, "csi_standings_row_count_invalid");
    }
    const canonicalIdentityValue = (namespace: string, value: string): string => {
      const trimmed = value.trim();
      if (namespace !== "team-slug") return trimmed;
      const numbered = /^S0*(\d{1,9})$/i.exec(trimmed);
      return numbered ? `S${(numbered[1] ?? "0").replace(/^0+(?=\d)/, "")}` : trimmed;
    };
    const counts = new Map<string, number>();
    for (const team of result.snapshot.teams) {
      const keys = new Set((team.identifiers ?? []).map((identity) => `${identity.namespace}:${canonicalIdentityValue(identity.namespace, identity.value)}`));
      for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const diagnostics = SAFE_DIAGNOSTIC(result.snapshot.warnings);
    for (const [key, count] of counts) if (count > 1) diagnostics.push({ code: "team_identity_collision", severity: "warning", message: "A canonical provider identity is claimed by multiple teams; that identity was omitted" });
    const teams = result.snapshot.teams.flatMap((team) => {
      const candidates = (team.identifiers ?? [])
        .filter((identity) => (identity.namespace === "team-slug" || identity.namespace === "daily-composite" || identity.namespace === "crest-file") && identity.value.trim().length > 0)
        .filter((identity) => counts.get(`${identity.namespace}:${canonicalIdentityValue(identity.namespace, identity.value)}`) === 1)
        .sort((a, b) => {
          const namespaceOrder = { "team-slug": 0, "daily-composite": 1, "crest-file": 2 };
          return namespaceOrder[a.namespace] - namespaceOrder[b.namespace] || Number(b.confidence === "observed") - Number(a.confidence === "observed");
        });
      const identity = candidates[0];
      if (!identity) {
        diagnostics.push({ code: "team_identity_missing_or_ambiguous", severity: "warning", message: "Team omitted because it has no unique stable provider identity" });
        return [];
      }
      return [{ name: team.name, identity: { namespace: identity.namespace, value: canonicalIdentityValue(identity.namespace, identity.value), confidence: identity.confidence } }];
    });
    if (teams.length < result.snapshot.standings.length) diagnostics.push({ code: "team_roster_incomplete", severity: "warning", message: "Some standings rows have no unique team identity" });
    return {
      groupUrl: checked.url.toString(),
      groupKey: csiGroupKey(checked.url.toString()),
      seasonSegment: checked.seasonSegment,
      competitionSegment: checked.competitionSegment,
      expectedStandingsRows: result.snapshot.standings.length,
      teams,
      diagnostics,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(502, "csi_discovery_unavailable");
  }
}
