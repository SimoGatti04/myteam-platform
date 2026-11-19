import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { getAttribute, parseHtml, textContent, type DomDocument, type DomElement } from "../html/dom.js";
import { selectAll, selectOne } from "../html/selector.js";
import type { CsiExtractionProfile } from "./profile.js";

export interface DiscoveryOption {
  label: string;
  /** Source value (season segment, committee code, …) when published. */
  value: string | null;
  /** Absolute link when the option is a link. */
  href: string | null;
}

export interface DiscoveryResult {
  options: DiscoveryOption[];
  diagnostics: Diagnostic[];
}

/**
 * Best-effort discovery of selectable options (seasons, committees, groups)
 * from a public index page. Options are *candidates*: the administrator picks,
 * nothing is auto-selected.
 */
export function parseDiscoveryOptions(
  html: string,
  options: { profile: CsiExtractionProfile; baseUrl: string },
): DiscoveryResult {
  const document = parseHtml(html);
  const diagnostics: Diagnostic[] = [];
  const items = selectAll(document, options.profile.discovery.itemSelector);

  if (items.length === 0) {
    diagnostics.push(
      diagnostic("discovery_no_options", "warning", "No selectable options matched the extraction profile"),
    );
    return { options: [], diagnostics };
  }

  const seen = new Set<string>();
  const result: DiscoveryOption[] = [];
  items.forEach((item, index) => {
    const label = textContent(item);
    if (label.length === 0) {
      diagnostics.push(diagnostic("discovery_empty_label", "warning", "Option without a label was skipped", { path: `options[${index}]` }));
      return;
    }
    const rawValue = getAttribute(item, options.profile.discovery.valueAttribute);
    const rawHref = getAttribute(item, options.profile.discovery.hrefAttribute);
    let href: string | null = null;
    if (rawHref !== null && rawHref.trim().length > 0) {
      try {
        const resolved = new URL(rawHref.trim(), options.baseUrl);
        href = resolved.protocol === "https:" ? resolved.toString() : null;
        if (href === null) {
          diagnostics.push(diagnostic("discovery_unsafe_link", "warning", "Non-HTTPS option link ignored", { path: `options[${index}]`, value: rawHref }));
        }
      } catch {
        diagnostics.push(diagnostic("discovery_invalid_link", "warning", "Unparsable option link ignored", { path: `options[${index}]`, value: rawHref }));
      }
    }
    const key = `${label}\u0000${rawValue ?? ""}\u0000${href ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ label, value: rawValue !== null && rawValue.trim().length > 0 ? rawValue.trim() : null, href });
  });

  return { options: result, diagnostics };
}

export interface SeasonOption {
  /** Season label as published, e.g. `2026/27`. */
  label: string;
  /** Source path segment, e.g. `26`. */
  segment: string | null;
  href: string;
}

export interface GroupOption {
  /** Competition/category label that owns the group, e.g. `CAC / Calcio A 5 Special`. */
  category: string | null;
  /** Group label as published, e.g. `Girone A`. */
  label: string;
  /**
   * Absolute link, including the opaque group token. The token is the only
   * thing that distinguishes two groups of the same competition segment, so the
   * full URL — not the `C…` segment — is the group identity.
   */
  href: string;
  /** Group token (`j` query parameter) exactly as published; never decoded. */
  token: string | null;
}

export interface CompetitionDiscovery {
  seasons: SeasonOption[];
  groups: GroupOption[];
  /** Page context copied verbatim from configured selectors; not a parsed taxonomy. */
  competitionTitle: string | null;
  committee: string | null;
  /** Group/category matching this exact page URL, including its opaque query. */
  currentGroupLabel: string | null;
  currentCategory: string | null;
  diagnostics: Diagnostic[];
}

const SEASON_SEGMENT = /^\/(\d{2,4})\/(?:\?|$)/;

/**
 * Reads the two selectors a live competition page publishes about itself: the
 * season dropdown and the competition tree (categories and their groups).
 * Everything returned is a candidate for the administrator to pick.
 */
export function parseCompetitionDiscovery(
  html: string,
  options: {
    profile: CsiExtractionProfile;
    baseUrl: string;
    /**
     * Discipline whose accordion section owns the group links (e.g. `Calcio a 5`).
     * Defaults to the discipline segment of `baseUrl`. Pass `null` to disable
     * scoping deliberately (only for a page that publishes a single sport).
     */
    disciplineLabel?: string | null;
  },
): CompetitionDiscovery {
  const document = parseHtml(html);
  const diagnostics: Diagnostic[] = [];
  const competitionTitle = readSelectedText(document, options.profile.competition.titleSelector);
  const committee = readSelectedText(document, options.profile.competition.committeeSelector);

  const seasons: SeasonOption[] = [];
  const seenSeasons = new Set<string>();
  for (const item of selectAll(document, options.profile.discovery.itemSelector)) {
    const label = textContent(item).trim();
    const rawHref = getAttribute(item, options.profile.discovery.hrefAttribute);
    if (label.length === 0 || rawHref === null || rawHref.trim().length === 0) continue;
    let resolved: URL;
    try {
      resolved = new URL(rawHref.trim(), options.baseUrl);
    } catch {
      diagnostics.push(
        diagnostic("discovery_invalid_link", "warning", "Unparsable season link ignored", { value: rawHref }),
      );
      continue;
    }
    if (resolved.protocol !== "https:") continue;
    const segment = SEASON_SEGMENT.exec(resolved.pathname)?.[1] ?? null;
    const key = `${label}\u0000${resolved.toString()}`;
    if (seenSeasons.has(key)) continue;
    seenSeasons.add(key);
    seasons.push({ label, segment, href: resolved.toString() });
  }
  if (seasons.length === 0) {
    diagnostics.push(diagnostic("discovery_no_seasons", "info", "No season selector found on the page"));
  }

  const groups: GroupOption[] = [];
  const seenGroups = new Set<string>();
  const linkSelector = options.profile.competition.groupLinkSelector;
  if (linkSelector !== null) {
    const disciplineLabel = options.disciplineLabel === undefined ? disciplineFromUrl(options.baseUrl) : options.disciplineLabel;
    const linkRoots = disciplineScopeRoots(document, options.profile, disciplineLabel, diagnostics);
    for (const link of linkRoots.flatMap((root) => selectAll(root, linkSelector))) {
      const label = textContent(link).trim();
      const rawHref = getAttribute(link, "href");
      if (label.length === 0 || rawHref === null || rawHref.trim().length === 0) continue;
      let resolved: URL;
      try {
        resolved = new URL(rawHref.trim(), options.baseUrl);
      } catch {
        diagnostics.push(
          diagnostic("discovery_invalid_link", "warning", "Unparsable group link ignored", { value: rawHref }),
        );
        continue;
      }
      if (resolved.protocol !== "https:") continue;
      const href = resolved.toString();
      if (seenGroups.has(href)) continue;
      seenGroups.add(href);
      groups.push({ category: findCategory(link, options.profile), label, href, token: resolved.searchParams.get("j") });
    }
  }
  if (groups.length === 0) {
    diagnostics.push(diagnostic("discovery_no_groups", "info", "No competition tree found on the page"));
  }

  const currentPageUrl = canonicalUrl(options.baseUrl);
  const currentGroup = currentPageUrl === null ? undefined : groups.find((group) => canonicalUrl(group.href) === currentPageUrl);

  return {
    seasons,
    groups,
    competitionTitle,
    committee,
    currentGroupLabel: currentGroup?.label ?? null,
    currentCategory: currentGroup?.category ?? null,
    diagnostics,
  };
}

/**
 * Discipline label carried by a CSI path (`/26/Calcio-a-5/…` -> `calcio a 5`).
 *
 * Only paths that actually carry the discipline are used: the discipline-scoped
 * committee path (`/26/Calcio-a-5/Lombardia/Bergamo/`, 4 segments) and any
 * deeper page. A 3-segment committee path (`/26/Lombardia/Bergamo/`, the shape
 * of the site navigation) has NO discipline segment — reading it as one would
 * silently mis-scope the accordion — so it yields null and the caller must pass
 * the discipline it wants.
 */
function disciplineFromUrl(baseUrl: string): string | null {
  try {
    const segments = new URL(baseUrl).pathname.split("/").filter((part) => part.length > 0);
    if (segments.length < 4) return null;
    const slug = segments[1];
    if (slug === undefined) return null;
    const label = slug.replace(/-/g, " ").trim();
    return label.length === 0 ? null : label;
  } catch {
    return null;
  }
}

/** Accent/case/punctuation-insensitive comparison key for published labels. */
function normalizeLabel(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Narrows group links to ONE discipline.
 *
 * A CSI committee page publishes every sport the committee runs, and their
 * group links are indistinguishable by URL (same `/26/<discipline>/<region>/
 * <committee>/<segment>/?j=…` shape). Returning the union would let an
 * administrator bind a calcio a 7 group to a calcio a 5 competition, so the
 * scope is applied whenever a discipline can be determined.
 *
 * Fail-closed: when the accordion exists but the wanted discipline is not a
 * section of it, NO group is returned. Only when the page has no discipline
 * accordion at all do we fall back to the whole document (older markup), with a
 * diagnostic so the fallback is never silent.
 */
function disciplineScopeRoots(
  document: DomDocument,
  profile: CsiExtractionProfile,
  disciplineLabel: string | null,
  diagnostics: Diagnostic[],
): Array<DomDocument | DomElement> {
  const { disciplineScopeSelector, disciplineItemSelector, disciplineLabelSelector } = profile.competition;
  if (disciplineLabel === null || disciplineScopeSelector === null || disciplineItemSelector === null) {
    return [document];
  }
  const scope = selectOne(document, disciplineScopeSelector);
  if (scope === null) {
    diagnostics.push(
      diagnostic(
        "discovery_discipline_scope_unavailable",
        "info",
        "Page publishes no discipline accordion; group links are taken from the whole page",
        { path: disciplineScopeSelector },
      ),
    );
    return [document];
  }
  const wanted = normalizeLabel(disciplineLabel);
  const matches = selectAll(scope, disciplineItemSelector).filter((item) => {
    const labelNode = disciplineLabelSelector === null ? null : selectOne(item, disciplineLabelSelector);
    const text = labelNode === null ? textContent(item) : textContent(labelNode);
    return normalizeLabel(text) === wanted;
  });
  if (matches.length === 0) {
    diagnostics.push(
      diagnostic(
        "discovery_discipline_section_missing",
        "warning",
        "The requested discipline is not published on this page: no group link is offered",
        { value: disciplineLabel },
      ),
    );
    return [];
  }
  return matches;
}

function readSelectedText(document: DomDocument, selector: string | null): string | null {
  if (selector === null) return null;
  const selected = selectOne(document, selector);
  if (selected === null) return null;
  const value = textContent(selected).trim();
  return value.length === 0 ? null : value;
}

function canonicalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function findCategory(link: DomElement, profile: CsiExtractionProfile): string | null {
  const selector = profile.competition.groupCategorySelector;
  if (selector === null) return null;
  let node: DomElement | DomDocument | null = link.parent;
  while (node !== null && node.type === "element") {
    const button = selectOne(node, selector);
    const text = button === null ? "" : textContent(button).trim();
    if (text.length > 0) return text;
    node = node.parent;
  }
  return null;
}
