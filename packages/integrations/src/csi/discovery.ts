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
  options: { profile: CsiExtractionProfile; baseUrl: string },
): CompetitionDiscovery {
  const document = parseHtml(html);
  const diagnostics: Diagnostic[] = [];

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
    for (const link of selectAll(document, linkSelector)) {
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

  return { seasons, groups, diagnostics };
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
