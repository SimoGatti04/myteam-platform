/**
 * Territory / committee inventory of a public CSI discipline index.
 *
 * The portal publishes no documented API for "which committees run this sport".
 * What it does publish, on the season+discipline index (`/26/Calcio-a-5/`), is a
 * navigation tree of committee links shaped `/<season>/<region>/<committee>/`.
 * This module reads exactly that tree: it never builds a path, never assumes a
 * region list and never decodes the opaque `?j` token — the link is taken as
 * published and only its *path* is used for identity.
 *
 * A committee that is absent here is absent from the source; the inventory says
 * nothing about committees the portal publishes on some other page. That limit
 * is reported as a diagnostic instead of being papered over.
 */
import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { getAttribute, parseHtml, textContent } from "../html/dom.js";
import { selectAll } from "../html/selector.js";

export interface TerritoryCommitteeLink {
  /** Region slug exactly as published (`Lombardia`, `Emilia-Romagna`, …). */
  region: string;
  /** Committee slug exactly as published (`Bergamo`, `L%27Aquila`, …). */
  committee: string;
  /** Text the page prints for the link (never used as identity). */
  label: string;
  /** Absolute link as published, opaque query preserved. */
  href: string;
}

export interface TerritoryInventory {
  committees: TerritoryCommitteeLink[];
  /** Distinct region slugs in publication order. */
  regions: string[];
  diagnostics: Diagnostic[];
}

/**
 * Reads the committee tree of a discipline index page.
 *
 * Structure rule (the only one): an anchor whose path has exactly three
 * segments `/<season>/<region>/<committee>/` and whose first segment is the
 * season. Deeper links (a group, a match) and shallower ones (a discipline or a
 * region root) are not committees.
 */
export function parseTerritoryInventory(
  html: string,
  options: { baseUrl: string; host: string; season: string; discipline: string },
): TerritoryInventory {
  const document = parseHtml(html);
  const diagnostics: Diagnostic[] = [];
  const committees: TerritoryCommitteeLink[] = [];
  const seen = new Set<string>();
  const regions: string[] = [];
  let dismissedForeign = 0;

  for (const anchor of selectAll(document, "a[href]")) {
    const raw = getAttribute(anchor, "href");
    if (raw === null || raw.trim().length === 0) continue;
    let resolved: URL;
    try {
      resolved = new URL(raw.trim(), options.baseUrl);
    } catch {
      diagnostics.push(diagnostic("inventory_invalid_link", "warning", "Unparsable inventory link ignored", { value: raw }));
      continue;
    }
    if (resolved.protocol !== "https:" || resolved.host !== options.host) {
      dismissedForeign += 1;
      continue;
    }
    const segments = resolved.pathname.split("/").filter((part) => part.length > 0);
    if (segments.length !== 3) continue;
    const [season, region, committee] = segments;
    if (season !== options.season || region === undefined || committee === undefined) continue;
    // `/26/Calcio-a-5/<x>/` cannot happen with three segments, but a discipline
    // segment in region position still means "not a committee".
    if (region === options.discipline) continue;
    // Identity is the path: the same committee is published more than once with
    // different opaque tokens (navigation and match list), and a token is not a
    // stable identifier. The first published link wins.
    if (seen.has(resolved.pathname)) continue;
    seen.add(resolved.pathname);
    if (!regions.includes(region)) regions.push(region);
    committees.push({
      region,
      committee,
      label: textContent(anchor).replace(/\s+/g, " ").trim(),
      href: resolved.toString(),
    });
  }

  if (dismissedForeign > 0) {
    diagnostics.push(
      diagnostic("inventory_foreign_links_ignored", "info", "Links outside the allowed host were ignored", {
        value: String(dismissedForeign),
      }),
    );
  }
  if (committees.length === 0) {
    diagnostics.push(
      diagnostic("inventory_no_committees", "warning", "The page publishes no committee link for this season"),
    );
  }
  const unlabelled = committees.filter((item) => item.label.length === 0).length;
  if (unlabelled > 0) {
    diagnostics.push(
      diagnostic("inventory_committee_without_label", "info", "Committee link prints no text", { value: String(unlabelled) }),
    );
  }

  return { committees, regions, diagnostics };
}
