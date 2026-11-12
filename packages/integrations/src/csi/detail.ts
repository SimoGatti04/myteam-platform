/**
 * Detail-page parsers (match and team), calibrated on real public CSI Live
 * markup captured on 2026-11-10.
 *
 * Design rules:
 * - only fields the page actually publishes are filled; anything missing stays
 *   `null` and produces a diagnostic instead of a placeholder;
 * - no status is ever promoted: CSI publishes no per-match homologation marker,
 *   so a scored match is reported `unmarked`;
 * - a crest URL is a published asset, never a team identity.
 */
import { diagnostic, type Diagnostic } from "../diagnostics.js";
import { getAttribute, parseHtml, textContent, type DomDocument, type DomNode } from "../html/dom.js";
import { selectAll, selectOne } from "../html/selector.js";
import type { CsiDetailTeamRef, CsiMatchDetail, CsiScore, CsiTeamDetail } from "../types.js";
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

/** Reads the club identity a team page publishes; missing blocks stay null. */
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
  const coverElement = selectOne(document, profile.coverSelector);
  const coverRaw = coverElement === null ? null : getAttribute(coverElement, profile.coverAttribute);
  const coverImageUrl = resolveHttpsAsset(coverRaw, options.baseUrl);
  if (coverRaw !== null && coverImageUrl === null) {
    diagnostics.push(diagnostic("team_detail_cover_ignored", "info", "Cover image is not an absolute HTTPS URL and was ignored", { path: profile.coverSelector }));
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
    coverImageUrl,
    diagnostics,
  };
}
