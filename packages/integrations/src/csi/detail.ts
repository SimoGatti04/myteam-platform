/**
 * Detail-page parsers (match and team), calibrated on real public CSI Live
 * markup captured on 2026-11-10 and recalibrated on the 2026-11-14 captures
 * (Bergamo C208, Alessandria C36742; season 2026/27, Calcio a 5).
 *
 * Design rules:
 * - only fields the page actually publishes are filled; anything missing stays
 *   `null` and produces a diagnostic instead of a placeholder;
 * - no status is ever promoted: CSI publishes no per-match homologation marker,
 *   so a scored match is reported `unmarked`;
 * - a crest URL is a published asset, never a team identity.
 */
import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { getAttribute, nextElementSibling, parseHtml, textContent, type DomDocument, type DomElement, type DomNode } from "../html/dom.js";
import { selectAll, selectOne } from "../html/selector.js";
import type { CsiDetailTeamRef, CsiMatchDetail, CsiScore, CsiTeamDetail, CsiTeamOverview } from "../types.js";
import { extractIdentifier } from "./ids.js";
import { buildKickoff, parsePublishedDate, parsePublishedTime } from "./normalize.js";
import {
  CSI_MATCH_DETAIL_LIVE_V1,
  CSI_TEAM_DETAIL_LIVE_V1,
  type CsiMatchDetailProfile,
  type CsiTeamDetailProfile,
} from "./profile.js";

export interface CsiDetailContext {
  /** Canonical URL the HTML was acquired from (used as `sourceReference`). */
  baseUrl: string;
  timeZone: string;
  /** `YYYY-MM-DD` used only to separate scheduled from unknown when no score exists. */
  referenceDate: string;
}

const DATE_TEXT = /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/;
const TIME_TEXT = /^\d{1,2}[:.]\d{2}$/;
const SCORE_TEXT = /^\d{1,3}$/;

function textNodes(node: DomNode | DomDocument, out: string[] = []): string[] {
  if (node.type === "text") {
    const value = node.value.replace(/\s+/g, " ").trim();
    if (value.length > 0) out.push(value);
    return out;
  }
  for (const child of node.children) textNodes(child, out);
  return out;
}

/** Absolute HTTPS asset URL, exactly as published; nothing is normalised away. */
function resolveHttpsAsset(source: string | null, baseUrl: string): string | null {
  if (source === null || source.trim().length === 0) return null;
  try {
    const url = new URL(source.trim(), baseUrl);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Value published right after a `Label:` text node, in document order. */
function labelledValue(texts: readonly string[], label: string): string | null {
  const wanted = label.replace(/:$/, "").trim().toLowerCase();
  for (let index = 0; index < texts.length - 1; index += 1) {
    if ((texts[index] ?? "").replace(/:$/, "").trim().toLowerCase() !== wanted) continue;
    const value = (texts[index + 1] ?? "").trim();
    if (value.length > 0) return value;
  }
  return null;
}

function lastPathSegment(url: string): string {
  try {
    return new URL(url).pathname.split("/").filter((part) => part.length > 0).pop() ?? "";
  } catch {
    return "";
  }
}

function emptyTeam(): CsiDetailTeamRef {
  return { csiTeamId: null, name: null, logoUrl: null };
}

export interface ParseMatchDetailOptions extends CsiDetailContext {
  profile?: CsiMatchDetailProfile;
}

/**
 * Reads the facts a match-detail page really publishes. Returns nulls plus
 * diagnostics for every field the page does not expose.
 */
export function parseMatchDetailPage(html: string, options: ParseMatchDetailOptions): CsiMatchDetail {
  const profile = options.profile ?? CSI_MATCH_DETAIL_LIVE_V1;
  const diagnostics: Diagnostic[] = [];
  const document = parseHtml(html);

  const detail: CsiMatchDetail = {
    sourceReference: options.baseUrl,
    publishedMatchCode: null,
    csiMatchId: null,
    home: emptyTeam(),
    away: emptyTeam(),
    score: null,
    kickoff: null,
    venue: null,
    resultStatus: "unknown",
    statusHints: [],
    diagnostics,
  };

  const root = selectOne(document, profile.rootSelector);
  if (root === null) {
    diagnostics.push(diagnostic("detail_root_missing", "warning", "Match header container not found", { path: profile.rootSelector }));
    return detail;
  }

  const sides = selectAll(root, profile.sideSelector);
  if (sides.length !== 2) {
    diagnostics.push(
      diagnostic("detail_sides_unexpected", "warning", "Expected exactly two team columns", { path: profile.sideSelector, value: String(sides.length) }),
    );
  }
  const readSide = (index: number): CsiDetailTeamRef => {
    const side = sides[index];
    if (side === undefined) return emptyTeam();
    const anchor = selectOne(side, profile.nameSelector);
    const rawName = anchor === null ? textContent(side).replace(/\s+/g, " ").trim() : textContent(anchor).replace(/\s+/g, " ").trim();
    const href = anchor === null ? null : getAttribute(anchor, "href");
    const logoElement = selectOne(side, profile.logoSelector);
    const logoRaw = logoElement === null ? null : getAttribute(logoElement, profile.logoAttribute);
    const logoUrl = resolveHttpsAsset(logoRaw, options.baseUrl);
    if (logoRaw !== null && logoUrl === null) {
      diagnostics.push(
        diagnostic("detail_logo_ignored", "info", "Crest URL is not an absolute HTTPS URL and was ignored", {
          path: `${profile.sideSelector}[${index}].logo`,
          value: logoRaw,
        }),
      );
    }
    if (rawName.length === 0) {
      diagnostics.push(diagnostic("detail_team_name_missing", "warning", "Team column publishes no name", { path: `${profile.sideSelector}[${index}]` }));
    }
    return {
      csiTeamId: href === null ? null : extractIdentifier(href, profile.teamIdPattern),
      name: rawName.length === 0 ? null : rawName,
      logoUrl,
    };
  };
  detail.home = readSide(0);
  detail.away = readSide(1);

  const scoreColumn = selectOne(root, profile.scoreSelector);
  if (scoreColumn === null) {
    diagnostics.push(diagnostic("detail_score_missing", "info", "Score column not published", { path: profile.scoreSelector }));
  } else {
    const texts = textNodes(scoreColumn);
    const numbers = texts.filter((text) => SCORE_TEXT.test(text)).map((text) => Number.parseInt(text, 10));
    const hasSeparator = texts.some((text) => /^[-–—]$/.test(text));
    if (numbers.length >= 2 && hasSeparator) {
      detail.score = { home: numbers[0] ?? 0, away: numbers[1] ?? 0 } satisfies CsiScore;
      // A published score is a result, but CSI publishes no homologation marker.
      detail.resultStatus = "unmarked";
      detail.statusHints.push("score-published");
    } else {
      diagnostics.push(diagnostic("detail_score_not_published", "info", "Page publishes no numeric score"));
    }
  }

  const metaRow = selectOne(root, profile.metaSelector);
  const metaTexts = metaRow === null ? [] : textNodes(metaRow);
  const publishedDate = metaTexts.find((text) => DATE_TEXT.test(text)) ?? null;
  const publishedTime = metaTexts.find((text) => TIME_TEXT.test(text)) ?? null;
  const isoDate = parsePublishedDate(publishedDate);
  if (isoDate === null) {
    diagnostics.push(diagnostic("detail_kickoff_missing", "info", "Page publishes no readable kickoff date"));
  } else {
    detail.kickoff = buildKickoff(isoDate, parsePublishedTime(publishedTime), options.timeZone);
    if (detail.kickoff === null) {
      diagnostics.push(diagnostic("detail_kickoff_not_derivable", "warning", "Kickoff date/time could not be combined into an ISO instant"));
    }
  }

  const factsColumn = selectOne(root, profile.factsSelector);
  if (factsColumn === null) {
    diagnostics.push(diagnostic("detail_facts_missing", "info", "Facts column (match code, venue) not published", { path: profile.factsSelector }));
  } else {
    const facts = textNodes(factsColumn);
    detail.publishedMatchCode = labelledValue(facts, profile.matchCodeLabel);
    detail.venue = labelledValue(facts, profile.venueLabel);
    if (detail.venue === null) diagnostics.push(diagnostic("detail_venue_missing", "info", "Page publishes no venue"));
  }

  const segment = lastPathSegment(options.baseUrl);
  const fromPath = extractIdentifier(segment, profile.matchIdPattern);
  if (fromPath !== null && detail.publishedMatchCode !== null && fromPath.replace(/^P/, "") !== detail.publishedMatchCode) {
    diagnostics.push(
      diagnostic("detail_match_code_mismatch", "warning", "URL match id does not match the published match code", {
        path: "csiMatchId",
      }),
    );
  } else if (fromPath !== null && detail.publishedMatchCode === null) {
    diagnostics.push(diagnostic("detail_match_code_absent", "info", "Page publishes no match code; id taken from the URL only", { path: "csiMatchId" }));
    detail.csiMatchId = fromPath;
  } else if (fromPath !== null) {
    detail.csiMatchId = fromPath;
  }

  if (detail.resultStatus === "unknown" && detail.kickoff !== null && detail.kickoff.date < options.referenceDate) {
    diagnostics.push(diagnostic("detail_result_unknown_past_kickoff", "info", "Kickoff is in the past but the page publishes no score"));
  }

  return detail;
}

export interface ParseTeamDetailOptions extends CsiDetailContext {
  profile?: CsiTeamDetailProfile;
}

/** Strips accents, case and punctuation so published labels compare stably. */
function normalizeLabel(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Captions printed in the team "Panoramica squadra" block. Only these captions
 * are modelled; an unknown caption is reported, never guessed into a field.
 */
const OVERVIEW_CAPTIONS: Readonly<Record<string, keyof CsiTeamOverview>> = {
  punti: "points",
  "posizione classifica": "position",
  "matches giocati": "played",
  vittorie: "won",
  pareggi: "drawn",
  sconfitte: "lost",
  "gol fatti": "goalsFor",
  "gol subiti": "goalsAgainst",
  "gol fatti a partita": "goalsForPerMatch",
  "gol subiti a partita": "goalsAgainstPerMatch",
};

/**
 * Numbers are printed in Italian formatting: integers (`6`) and decimals with a
 * comma (`20,5`). A naive digit filter would turn `20,5` into `205`, so the
 * decimal separator is normalised before the value is accepted.
 */
function parsePublishedNumber(raw: string): number | null {
  const cleaned = raw.replace(/\s+/g, "").replace(",", ".");
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) ? value : null;
}

type TeamFactField = "colours" | "usualSlot" | "championship" | "club";

/** Published card caption -> typed field. Unknown captions are ignored. */
const FACT_CAPTIONS: Readonly<Record<string, TeamFactField>> = {
  colori: "colours",
  "giorno e ora": "usualSlot",
  campionato: "championship",
  "societa sportiva": "club",
};

/**
 * Reads the facts a team page really publishes, and nothing else.
 *
 * Real captures show the card is only *partially* filled per committee: the
 * Bergamo sample omits no row, the Alessandria one prints `Giorno e Ora:` with
 * no value and no home venue block. Each absence yields a diagnostic; no value
 * is invented and no blank is turned into a zero.
 */
export function parseTeamDetailPage(html: string, options: ParseTeamDetailOptions): CsiTeamDetail {
  const profile = options.profile ?? CSI_TEAM_DETAIL_LIVE_V1;
  const diagnostics: Diagnostic[] = [];
  const document = parseHtml(html);

  const nameElement = selectOne(document, profile.nameSelector);
  const rawName = nameElement === null ? "" : textContent(nameElement).replace(/\s+/g, " ").trim();
  if (rawName.length === 0) {
    diagnostics.push(
      diagnostic("team_detail_identity_missing", "warning", "Team page publishes no club-name heading", { path: profile.nameSelector }),
    );
  }

  const committeeElement = selectOne(document, profile.committeeSelector);
  const committeeRaw = committeeElement === null ? "" : textContent(committeeElement).replace(/\s+/g, " ").trim();
  const committeeLabel = committeeRaw.replace(/[\s/]+$/, "").trim();
  if (committeeLabel.length === 0) {
    diagnostics.push(
      diagnostic("team_detail_committee_missing", "info", "Team page publishes no region/committee line", { path: profile.committeeSelector }),
    );
  }

  const coverElement = selectOne(document, profile.coverSelector);
  const coverRaw = coverElement === null ? null : getAttribute(coverElement, "src");
  const coverImageUrl = resolveHttpsAsset(coverRaw, options.baseUrl);
  if (coverRaw !== null && coverImageUrl === null) {
    diagnostics.push(diagnostic("team_detail_cover_ignored", "info", "Cover image is not an absolute HTTPS URL and was ignored", { path: profile.coverSelector }));
  }

  const crestElement = selectOne(document, profile.crestSelector);
  const crestRaw = crestElement === null ? null : getAttribute(crestElement, "src");
  const crestUrl = resolveHttpsAsset(crestRaw, options.baseUrl);
  if (crestElement === null) {
    diagnostics.push(diagnostic("team_detail_crest_missing", "info", "Team page publishes no crest block", { path: profile.crestSelector }));
  } else if (crestRaw !== null && crestUrl === null) {
    diagnostics.push(diagnostic("team_detail_crest_ignored", "info", "Crest is not an absolute HTTPS URL and was ignored", { path: profile.crestSelector }));
  }

  // Labelled card rows (`Colori:`, `Giorno e Ora:`, `Campionato:`, `Società sportiva:`).
  const facts: Record<TeamFactField, string | null> = {
    colours: null,
    usualSlot: null,
    championship: null,
    club: null,
  };
  const seenFacts = new Set<string>();
  for (const row of selectAll(document, profile.factRowSelector)) {
    const labelElement = selectOne(row, profile.factLabelSelector);
    if (labelElement === null) continue;
    const labelText = textContent(labelElement);
    const caption = normalizeLabel(labelText);
    const field = FACT_CAPTIONS[caption];
    if (field === undefined) continue;
    seenFacts.add(caption);
    const whole = textContent(row);
    let value = whole;
    if (labelText.length > 0 && whole.startsWith(labelText)) value = whole.slice(labelText.length);
    value = value.replace(/^[\s:]+/, "").trim();
    if (value.length === 0) {
      diagnostics.push(
        diagnostic("team_detail_fact_empty", "info", "Labelled card row is published without a value", { path: labelText }),
      );
      continue;
    }
    facts[field] = value;
  }
  for (const [caption, field] of Object.entries(FACT_CAPTIONS)) {
    if (seenFacts.has(caption) || facts[field] !== null) continue;
    diagnostics.push(
      diagnostic("team_detail_fact_missing", "info", "Card row is not published on this page", { path: caption }),
    );
  }

  // Season overview block (`Panoramica squadra`).
  const overview: CsiTeamOverview = {
    points: null,
    position: null,
    played: null,
    won: null,
    drawn: null,
    lost: null,
    goalsFor: null,
    goalsAgainst: null,
    goalsForPerMatch: null,
    goalsAgainstPerMatch: null,
  };
  let overviewRows = 0;
  for (const row of selectAll(document, profile.statRowSelector)) {
    const labelElement = selectOne(row, profile.statLabelSelector);
    const valueElement = selectOne(row, profile.statValueSelector);
    if (labelElement === null || valueElement === null) continue;
    const caption = normalizeLabel(textContent(labelElement));
    const rawValue = textContent(valueElement);
    const field = OVERVIEW_CAPTIONS[caption];
    if (field === undefined) {
      diagnostics.push(
        diagnostic("team_detail_stat_unknown", "info", "Overview caption is not modelled; value kept out of the typed block", { path: caption }),
      );
      continue;
    }
    overviewRows += 1;
    const parsed = parsePublishedNumber(rawValue);
    if (parsed === null) {
      diagnostics.push(
        diagnostic("team_detail_stat_unparsed", "warning", "Overview value is not numeric", { path: caption, value: rawValue }),
      );
      continue;
    }
    overview[field] = parsed;
  }
  if (overviewRows === 0) {
    diagnostics.push(
      diagnostic("team_detail_overview_missing", "info", "Team page publishes no season overview block", { path: profile.statRowSelector }),
    );
  }

  // Home venue, published as a labelled sub-section (`Campo da gioco`).
  let venue: string | null = null;
  let venueSectionSeen = false;
  const wantedSection = normalizeLabel(profile.venueSectionLabel);
  for (const title of selectAll(document, profile.sectionTitleSelector)) {
    if (normalizeLabel(textContent(title)) !== wantedSection) continue;
    venueSectionSeen = true;
    const block = nextElementSibling(title);
    if (block === null) continue;
    const anchor = block.tag === "a" ? block : selectOne(block, "a[href]");
    const candidate = (anchor === null ? textContent(block) : textContent(anchor)).replace(/\s+/g, " ").trim();
    if (candidate.length > 0) {
      venue = candidate;
      break;
    }
  }
  if (venue === null) {
    diagnostics.push(
      venueSectionSeen
        ? diagnostic("team_detail_venue_empty", "info", "Venue section is published without a value", { path: profile.venueSectionLabel })
        : diagnostic("team_detail_venue_missing", "info", "Team page publishes no venue section", { path: profile.venueSectionLabel }),
    );
  }

  const segment = lastPathSegment(options.baseUrl);
  const csiTeamId = extractIdentifier(segment, profile.teamIdPattern);
  if (csiTeamId === null) {
    diagnostics.push(diagnostic("team_detail_id_missing", "info", "Team id is not derivable from the page URL", { path: "csiTeamId" }));
  }

  return {
    sourceReference: options.baseUrl,
    csiTeamId,
    name: rawName.length === 0 ? null : rawName,
    committeeLabel: committeeLabel.length === 0 ? null : committeeLabel,
    coverImageUrl,
    crestUrl,
    colours: facts.colours,
    usualSlot: facts.usualSlot,
    championship: facts.championship,
    club: facts.club,
    venue,
    overview: overviewRows === 0 ? null : overview,
    diagnostics,
  };
}
