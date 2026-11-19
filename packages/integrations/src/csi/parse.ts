import { diagnostic, type Diagnostic } from "../diagnostics.js";
import type { DomElement, DomNode } from "../html/dom.js";
import { elementChildren, getAttribute, nextElementSibling, parseHtml, textContent, type DomDocument } from "../html/dom.js";
import { selectAll, selectOne } from "../html/selector.js";
import type {
  CsiLocator,
  CsiMatch,
  CsiMatchPhase,
  CsiResultStatus,
  CsiSnapshot,
  CsiStandingRow,
  CsiStandingsStatus,
  CsiTeamIdentifier,
  CsiTeamRef,
} from "../types.js";
import { extractIdentifier, matchKey } from "./ids.js";
import {
  buildKickoff,
  normalizeTeamName,
  parseInteger,
  parseMatchdayLabel,
  parsePublishedDate,
  parsePublishedTime,
  parseScore,
} from "./normalize.js";
import type { CsiColumnLabels, CsiExtractionProfile } from "./profile.js";

export interface ParseContext {
  profile: CsiExtractionProfile;
  /** Page URL, used to resolve relative logos only. */
  baseUrl: string;
  timeZone: string;
  /** `YYYY-MM-DD` used to distinguish scheduled from unknown for scoreless rows. */
  referenceDate: string;
  locator: CsiLocator;
}

export interface ParsedCompetition {
  competitionTitle: string | null;
  /** Committee heading as published, e.g. `Lombardia / CSI Bergamo`. */
  committee: string | null;
  groupLabel: string | null;
  teams: CsiTeamRef[];
  matches: CsiMatch[];
  standings: CsiStandingRow[];
  standingsStatus: CsiStandingsStatus;
  diagnostics: Diagnostic[];
}

function classList(element: DomElement): string[] {
  return (getAttribute(element, "class") ?? "").split(/\s+/).filter((name) => name.length > 0);
}

function matchesPattern(element: DomElement, pattern: string | null): boolean {
  if (pattern === null) return false;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    return false;
  }
  return classList(element).some((name) => regex.test(name));
}

function readText(root: DomElement | DomDocument, selector: string | null): string | null {
  if (selector === null) return null;
  const node = selectOne(root, selector);
  if (node === null) return null;
  const text = textContent(node);
  return text.length === 0 ? null : text;
}

function resolveLogo(source: string | null, baseUrl: string): string | null {
  if (source === null || source.trim().length === 0) return null;
  try {
    const url = new URL(source.trim(), baseUrl);
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function readTeamId(root: DomElement, attribute: string | null, pattern: string): string | null {
  if (attribute !== null) {
    const value = getAttribute(root, attribute);
    if (value !== null && value.trim().length > 0) return value.trim();
  }
  const anchor = selectOne(root, "a[href]");
  if (anchor !== null) {
    const href = getAttribute(anchor, "href");
    if (href !== null) return extractIdentifier(href, pattern);
  }
  return null;
}

/**
 * Crest file name as published on the static host, e.g.
 * `02402482_2026….jpg` -> `02402482_2026…`.
 *
 * Recorded under its own namespace: the portal never shows this value next to a
 * team slug, and the name embeds a season-like segment, so it must not be used
 * as (or translated into) a team identity.
 */
function crestIdentifier(logoRaw: string | null): CsiTeamIdentifier | null {
  if (logoRaw === null) return null;
  const withoutQuery = logoRaw.split(/[?#]/, 1)[0] ?? "";
  const base = withoutQuery.slice(withoutQuery.lastIndexOf("/") + 1);
  if (base.length === 0 || !base.includes(".")) return null;
  const value = base.replace(/\.[A-Za-z0-9]+$/, "");
  if (value.length === 0) return null;
  return { namespace: "crest-file", value, confidence: "observed", source: "crest-src" };
}

function collectIdentifiers(...candidates: Array<CsiTeamIdentifier | null>): CsiTeamIdentifier[] {
  const seen = new Set<string>();
  const result: CsiTeamIdentifier[] = [];
  for (const candidate of candidates) {
    if (candidate === null) continue;
    const key = `${candidate.namespace}\u0000${candidate.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

function parseTeams(document: DomDocument, context: ParseContext, diagnostics: Diagnostic[]): CsiTeamRef[] {
  const { profile } = context;
  if (profile.teams.rowSelector === null) return [];
  const rows = selectAll(document, profile.teams.rowSelector);
  const teams = new Map<string, CsiTeamRef>();

  rows.forEach((row, index) => {
    const name = readText(row, profile.teams.nameSelector) ?? textContent(row);
    if (name.length === 0) {
      diagnostics.push(diagnostic("team_row_without_name", "warning", "Team row has no readable name", { path: `teams[${index}]` }));
      return;
    }
    const csiTeamId = readTeamId(row, profile.teams.idAttribute, profile.patterns.teamId);
    const logoElement = profile.teams.logoSelector === null ? null : selectOne(row, profile.teams.logoSelector);
    const logoRaw = logoElement === null ? null : getAttribute(logoElement, profile.teams.logoAttribute);
    const logoUrl = resolveLogo(logoRaw, context.baseUrl);
    if (logoRaw !== null && logoUrl === null) {
      diagnostics.push(
        diagnostic("team_logo_ignored", "info", "Logo URL is not an absolute HTTPS URL and was ignored", {
          path: `teams[${index}].logo`,
          value: logoRaw,
        }),
      );
    }
    const key = csiTeamId ?? `name:${name.toLowerCase()}`;
    if (!teams.has(key)) {
      const identifiers = collectIdentifiers(
        csiTeamId === null
          ? null
          : { namespace: "team-slug", value: csiTeamId, confidence: "observed", source: "team-link" },
        crestIdentifier(logoRaw),
      );
      teams.set(key, {
        csiTeamId,
        name,
        logoUrl,
        ...(csiTeamId === null ? {} : { idSource: "observed" as const }),
        ...(identifiers.length === 0 ? {} : { identifiers }),
      });
    }
  });

  return [...teams.values()];
}

/** Collapsed, accent/case-insensitive text used to compare published headings. */
function headingKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Participant cards of the sidebar `Squadre iscritte` block.
 *
 * Used only when the page publishes neither a teams table nor a standings table
 * (youth and final-phase competitions). The block is located by its printed
 * heading, because the list carries no id of its own; every card is then read
 * through the configured selectors. A card without a readable name is reported
 * and skipped, and a missing CSI code stays null: the name alone is never turned
 * into an identifier.
 */
function parseParticipantTeams(document: DomDocument, context: ParseContext, diagnostics: Diagnostic[]): CsiTeamRef[] {
  const spec = context.profile.teams.participants;
  if (spec === null) return [];
  const wanted = headingKey(spec.headingLabel);
  const heading = selectAll(document, spec.headingSelector).find((element) => headingKey(textContent(element)) === wanted);
  if (heading === undefined) {
    diagnostics.push(
      diagnostic("participants_block_missing", "info", "Page publishes no participant block", { path: spec.headingSelector }),
    );
    return [];
  }
  const block = nextElementSibling(heading);
  if (block === null) {
    diagnostics.push(diagnostic("participants_block_empty", "info", "Participant block has no content"));
    return [];
  }
  const rows = selectAll(block, spec.rowSelector);
  if (rows.length === 0) {
    diagnostics.push(diagnostic("participants_block_empty", "info", "Participant block lists no team"));
    return [];
  }
  const teams = new Map<string, CsiTeamRef>();
  rows.forEach((row, index) => {
    const nameElement = selectOne(row, spec.nameSelector);
    const name = (nameElement === null ? "" : textContent(nameElement)).replace(/\s+/g, " ").trim();
    if (name.length === 0) {
      diagnostics.push(
        diagnostic("participant_row_without_name", "warning", "Participant card has no readable team name", {
          path: `participants[${index}]`,
        }),
      );
      return;
    }
    const csiTeamId = readTeamId(row, null, context.profile.patterns.teamId);
    const logoElement = spec.logoSelector === null ? null : selectOne(row, spec.logoSelector);
    const logoRaw = logoElement === null ? null : getAttribute(logoElement, spec.logoAttribute);
    const logoUrl = resolveLogo(logoRaw, context.baseUrl);
    if (logoRaw !== null && logoUrl === null) {
      diagnostics.push(
        diagnostic("team_logo_ignored", "info", "Logo URL is not an absolute HTTPS URL and was ignored", {
          path: `participants[${index}].logo`,
          value: logoRaw,
        }),
      );
    }
    const key = csiTeamId ?? `name:${normalizeTeamName(name)}`;
    if (teams.has(key)) return;
    const identifiers = collectIdentifiers(
      csiTeamId === null ? null : { namespace: "team-slug", value: csiTeamId, confidence: "observed", source: "team-link" },
      crestIdentifier(logoRaw),
    );
    teams.set(key, {
      csiTeamId,
      name,
      logoUrl,
      ...(csiTeamId === null ? {} : { idSource: "observed" as const }),
      ...(identifiers.length === 0 ? {} : { identifiers }),
    });
  });
  diagnostics.push(
    diagnostic("participants_block_used", "info", "Participants read from the published participant block (no standings table)", {
      value: String(teams.size),
    }),
  );
  return [...teams.values()];
}

function parseMatchTeams(
  row: DomElement,
  context: ParseContext,
  matchday: number | null,
  diagnostics: Diagnostic[],
): { home: CsiTeamRef; away: CsiTeamRef } | null {
  const { profile } = context;
  if (profile.matches.homeSelector === null || profile.matches.awaySelector === null) return null;
  const homeCell = selectOne(row, profile.matches.homeSelector);
  const awayCell = selectOne(row, profile.matches.awaySelector);
  if (homeCell === null || awayCell === null) return null;

  const homeName = textContent(homeCell);
  const awayName = textContent(awayCell);
  if (homeName.length === 0 || awayName.length === 0) return null;

  const home: CsiTeamRef = {
    csiTeamId: readTeamId(homeCell, profile.matches.homeIdAttribute, profile.patterns.teamId),
    name: homeName,
    logoUrl: null,
  };
  const away: CsiTeamRef = {
    csiTeamId: readTeamId(awayCell, profile.matches.awayIdAttribute, profile.patterns.teamId),
    name: awayName,
    logoUrl: null,
  };

  if (home.csiTeamId === null || away.csiTeamId === null) {
    diagnostics.push(
      diagnostic("team_identifier_missing", "warning", "Match row lacks one or both team identifiers", {
        path: `matches[matchday=${matchday ?? "?"}]`,
      }),
    );
  }
  return { home, away };
}

function deriveStatus(
  profile: CsiExtractionProfile,
  row: DomElement,
  scoreCell: DomElement,
  hasScore: boolean,
  date: string | null,
  referenceDate: string,
): { status: CsiResultStatus; hints: string[] } {
  const hints = [...classList(row).map((name) => `row:${name}`), ...classList(scoreCell).map((name) => `score:${name}`)];
  if (matchesPattern(row, "^(rinviata|rinviato|posticipata)$")) return { status: "postponed", hints };
  if (matchesPattern(row, "^(annullata|annullato|cancellata)$")) return { status: "cancelled", hints };
  if (!hasScore) {
    const inFuture = date !== null && date >= referenceDate;
    return { status: inFuture ? "scheduled" : "unknown", hints };
  }
  if (matchesPattern(scoreCell, "^(omologat[oa]|ufficial[ei])$") || matchesPattern(row, "^(omologat[oa]|ufficial[ei])$")) {
    return { status: "official", hints };
  }
  if (matchesPattern(scoreCell, "^(ufficios[oa]|provvisor[ia])$") || matchesPattern(row, "^(ufficios[oa]|provvisor[ia])$")) {
    return { status: "provisional", hints: [...hints, "marked:provisional"] };
  }
  // No marker: the markup asserts nothing per match, so the result stays
  // `unmarked`. Treating it as official would infer a fact the element never
  // states; treating it as provisional would infer the opposite.
  //
  // The operator's FAQ documents the convention "rosso se ufficioso, nero se
  // omologato". That is available as an explicit, per-profile decision
  // (`trustColourConventionForUnmarked`), never as a silent default.
  if (profile.matches.trustColourConventionForUnmarked) {
    return { status: "official", hints: [...hints, "doc:faq-colour-convention"] };
  }
  return { status: "unmarked", hints: [...hints, "unmarked-score"] };
}

function parseMatches(
  document: DomDocument,
  context: ParseContext,
  diagnostics: Diagnostic[],
  standingsRows: readonly CsiStandingRow[] = [],
): CsiMatch[] {
  const { profile } = context;
  if (profile.matches.layout === "card") return parseCards(document, context, diagnostics, standingsRows);
  const rows = selectAll(document, profile.matches.rowSelector);
  const matches: CsiMatch[] = [];
  const seen = new Set<string>();

  rows.forEach((row, index) => {
    const matchday = parseInteger(readText(row, profile.matches.matchdaySelector));
    const date = parsePublishedDate(readText(row, profile.matches.dateSelector));
    const time = profile.matches.timeSelector === null ? null : parsePublishedTime(readText(row, profile.matches.timeSelector));
    const venue = profile.matches.venueSelector === null ? null : readText(row, profile.matches.venueSelector);
    const teams = parseMatchTeams(row, context, matchday, diagnostics);
    if (teams === null) {
      diagnostics.push(
        diagnostic("match_row_incomplete", "warning", "Match row has no readable home/away teams and was skipped", {
          path: `matches[${index}]`,
        }),
      );
      return;
    }

    const scoreCell = profile.matches.scoreSelector === null ? null : selectOne(row, profile.matches.scoreSelector);
    const rawScore = scoreCell === null ? null : textContent(scoreCell);
    const score = parseScore(rawScore);
    const { status, hints } = deriveStatus(context.profile, row, scoreCell ?? row, score !== null, date, context.referenceDate);
    if (score !== null && hints.includes("unmarked-score")) {
      diagnostics.push(
        diagnostic("result_status_unmarked", "info", "Result carries no homologation marker; kept unmarked and not published", {
          path: `matches[${index}]`,
        }),
      );
    }
    if (date === null) {
      diagnostics.push(
        diagnostic("match_date_missing", "warning", "Match row has no readable date", { path: `matches[${index}]` }),
      );
    }

    const idFromAttribute = profile.matches.idAttribute === null ? null : getAttribute(row, profile.matches.idAttribute);
    const anchor = selectOne(row, "a[href]");
    const idFromLink = anchor === null ? null : extractIdentifier(getAttribute(anchor, "href") ?? "", profile.patterns.matchId);
    const csiMatchId = (idFromAttribute ?? idFromLink ?? "").trim() || null;

    const match: CsiMatch = {
      csiMatchId,
      idConfidence: csiMatchId === null ? "derived" : "observed",
      matchday,
      kickoff: date === null ? null : buildKickoff(date, time, context.timeZone),
      venue,
      home: teams.home,
      away: teams.away,
      score,
      resultStatus: status,
      statusHints: hints,
    };

    const key = matchKey(match);
    if (seen.has(key)) {
      diagnostics.push(
        diagnostic("duplicate_match_identifier", "error", "Two rows resolved to the same match key", {
          path: `matches[${index}]`,
          value: key,
        }),
      );
      return;
    }
    seen.add(key);
    matches.push(match);
  });

  return matches;
}

function parseStandings(
  document: DomDocument,
  context: ParseContext,
  diagnostics: Diagnostic[],
): { rows: CsiStandingRow[]; status: CsiStandingsStatus } {
  const { profile } = context;
  const table = selectStandingsTable(document, profile);
  if (table === null) {
    diagnostics.push(diagnostic("standings_absent", "info", "No standings table found on the page"));
    return { rows: [], status: "absent" };
  }

  let status: CsiStandingsStatus = "unknown";
  if (matchesPattern(table, profile.standings.officialTableClassPattern)) status = "official";
  else if (matchesPattern(table, profile.standings.provisionalTableClassPattern)) status = "provisional";

  const rows = selectAll(table, profile.standings.rowSelector);
  const byLabel = profile.standings.columnsByLabel === null ? null : columnIndexes(table, profile);
  const standings: CsiStandingRow[] = [];
  rows.forEach((row, index) => {
    const teamCell = selectOne(row, profile.standings.teamSelector);
    const name = teamCell === null ? "" : textContent(teamCell).trim();
    if (name.length === 0) return;
    const csiTeamId = teamCell === null ? null : readTeamId(teamCell, profile.standings.teamIdAttribute, profile.patterns.teamId);
    const logoElement =
      teamCell === null || profile.standings.logoSelector === null || profile.standings.logoSelector === undefined
        ? null
        : selectOne(teamCell, profile.standings.logoSelector);
    const logoRaw = logoElement === null ? null : getAttribute(logoElement, profile.standings.logoAttribute ?? "src");
    const logoUrl = resolveLogo(logoRaw, context.baseUrl);
    if (logoRaw !== null && logoUrl === null) {
      diagnostics.push(
        diagnostic("team_logo_ignored", "info", "Standings crest URL is not an absolute HTTPS URL and was ignored", {
          path: `standings[${index}].team.logo`,
          value: logoRaw,
        }),
      );
    }
    const cells = byLabel === null ? [] : selectAll(row, "td");
    const numeric = (key: keyof CsiColumnLabels, selector: string): number | null => {
      if (byLabel === null) return parseInteger(readText(row, selector));
      const column = byLabel[key];
      if (column === null) return null;
      const cell = cells[column];
      return cell === undefined ? null : parseInteger(textContent(cell));
    };
    const parsedRow: CsiStandingRow = {
      position: parseInteger(readText(row, profile.standings.positionSelector)),
      team: {
        csiTeamId,
        name,
        logoUrl,
        // The standings row is a different element from the roster row, so the
        // identifier read here is *derived*: usable for deduplication, still
        // subject to the same conservative matching rules.
        ...(csiTeamId === null
          ? {}
          : {
              idSource: "derived" as const,
              identifiers: [
                { namespace: "team-slug" as const, value: csiTeamId, confidence: "derived" as const, source: "standings-row" as const },
              ],
            }),
      },
      points: numeric("points", profile.standings.columns.points),
      played: numeric("played", profile.standings.columns.played),
      won: numeric("won", profile.standings.columns.won),
      drawn: numeric("drawn", profile.standings.columns.drawn),
      lost: numeric("lost", profile.standings.columns.lost),
      goalsFor: numeric("goalsFor", profile.standings.columns.goalsFor),
      goalsAgainst: numeric("goalsAgainst", profile.standings.columns.goalsAgainst),
      goalDifference: numeric("goalDifference", profile.standings.columns.goalDifference),
    };
    if (byLabel !== null && byLabel.points !== null) {
      const pointsCell = cells[byLabel.points];
      const marker = profile.standings.provisionalMarkerClassPattern;
      if (
        pointsCell !== undefined &&
        (matchesPattern(pointsCell, marker) || descendants(pointsCell).some((child) => matchesPattern(child, marker)))
      ) {
        parsedRow.provisionalMarker = true;
      }
    }
    standings.push(parsedRow);
  });

  if (standings.length === 0) {
    diagnostics.push(diagnostic("standings_empty", "warning", "Standings table found but no readable rows"));
  }
  if (status !== "official") {
    diagnostics.push(
      diagnostic(
        "standings_not_official",
        "info",
        "Standings are not marked as homologated by the source and must not be published as official",
        { value: status },
      ),
    );
  }
  return { rows: standings, status };
}

export function parseCompetitionPage(html: string, context: ParseContext): ParsedCompetition {
  const diagnostics: Diagnostic[] = [];
  const document = parseHtml(html);
  const { profile } = context;

  const title = readText(document, profile.competition.titleSelector);
  const committee = readText(document, profile.competition.committeeSelector);
  const declaredGroupLabel = readText(document, profile.competition.groupLabelSelector);
  const teams = parseTeams(document, context, diagnostics);
  // Card layouts resolve team identifiers from the standings table, so it is read first.
  const standingsFirst = profile.matches.layout === "card" ? parseStandings(document, context, diagnostics) : null;
  const matches = parseMatches(document, context, diagnostics, standingsFirst?.rows ?? []);
  const standings = standingsFirst ?? parseStandings(document, context, diagnostics);
  const groupLabel =
    declaredGroupLabel ??
    (profile.competition.groupLinkSelector === null ? null : resolveGroupLabel(document, context, diagnostics));

  let teamList = teams.length > 0 || !profile.teams.deriveFromStandings ? teams : deriveTeamsFromStandings(standings.rows);
  if (teamList.length === 0) {
    // Competitions without any standings table still publish their participants
    // in the sidebar; reading that block is the difference between "no teams
    // published" and "no teams parsed".
    teamList = parseParticipantTeams(document, context, diagnostics);
  }
  if (teamList.length === 0) {
    diagnostics.push(diagnostic("teams_absent", "warning", "No participating teams found on the page"));
  }
  if (matches.length === 0) {
    diagnostics.push(diagnostic("matches_absent", "warning", "No matches found on the page"));
  }
  if (title === null) {
    diagnostics.push(diagnostic("competition_title_missing", "info", "Competition title not found"));
  }
  // The calendar list and the standings are independent views: a partial calendar
  // must never be presented as the complete season.
  const playedInStandings = standings.rows.reduce((total, row) => total + (row.played ?? 0), 0);
  const playedInCalendar = matches.filter((match) => match.score !== null).length;
  if (standings.rows.length > 0 && playedInStandings > playedInCalendar * 2) {
    diagnostics.push(
      diagnostic(
        "calendar_incomplete",
        "warning",
        "Calendar publishes fewer results than the standings account for: the match list is partial",
        { value: `${playedInCalendar}/${Math.floor(playedInStandings / 2)}` },
      ),
    );
  }

  return {
    competitionTitle: title,
    committee,
    groupLabel,
    teams: teamList,
    matches,
    standings: standings.rows,
    standingsStatus: standings.status,
    diagnostics,
  };
}

/** Depth-first document-order walk, used to bind a calendar heading to the cards that follow it. */
function walkElements(node: DomElement | DomDocument, visit: (element: DomElement) => void): void {
  for (const child of elementChildren(node)) {
    visit(child);
    walkElements(child, visit);
  }
}

interface HeaderCell {
  text: string;
  title: string | null;
}

/**
 * Every label a header cell publishes: the printed text plus, when configured,
 * the `title` attribute (`<th><span title="Punti">Pt</span></th>`). Keeping both
 * lets the profile accept either vocabulary without hardcoding a page.
 */
function headerCells(table: DomElement, profile: CsiExtractionProfile): HeaderCell[] {
  return selectAll(table, profile.standings.headerCellSelector).map((cell) => {
    const text = textContent(cell).trim().toLowerCase();
    const attribute = profile.standings.headerLabelAttribute;
    if (attribute === null) return { text, title: null };
    const inner = selectOne(cell, `[${attribute}]`);
    const value = inner === null ? getAttribute(cell, attribute) : getAttribute(inner, attribute);
    const title = value === null ? "" : value.trim().toLowerCase();
    return { text, title: title.length === 0 || title === text ? null : title };
  });
}

function cellLabels(cell: HeaderCell): string[] {
  return cell.title === null ? [cell.text] : [cell.text, cell.title];
}

/**
 * Picks the standings table. Live pages publish more than one table (standings
 * plus scorers), so when the profile declares required headers the candidates
 * are filtered instead of taking the first table.
 */
function selectStandingsTable(document: DomDocument, profile: CsiExtractionProfile): DomElement | null {
  if (profile.standings.tableRequireHeaders.length === 0) {
    return selectOne(document, profile.standings.tableSelector);
  }
  for (const candidate of selectAll(document, profile.standings.tableSelector)) {
    const labels = headerCells(candidate, profile).flatMap(cellLabels);
    const complete = profile.standings.tableRequireHeaders.every((required) =>
      labels.some((label) => label.includes(required.toLowerCase())),
    );
    if (complete) return candidate;
  }
  return null;
}

/** Every element below `root`, in document order. */
function descendants(root: DomElement): DomElement[] {
  const result: DomElement[] = [];
  walkElements(root, (element) => result.push(element));
  return result;
}

function columnIndexes(table: DomElement, profile: CsiExtractionProfile): Record<keyof CsiColumnLabels, number | null> {
  const cells = headerCells(table, profile);
  const keys: (keyof CsiColumnLabels)[] = [
    "points",
    "played",
    "won",
    "drawn",
    "lost",
    "goalsFor",
    "goalsAgainst",
    "goalDifference",
  ];
  const result = {} as Record<keyof CsiColumnLabels, number | null>;
  for (const key of keys) {
    const aliases = profile.standings.columnsByLabel?.[key] ?? [];
    // The index is the *cell* position, not the position in the flattened label list.
    const index = cells.findIndex((cell) => cellLabels(cell).some((label) => aliases.includes(label)));
    result[key] = index === -1 ? null : index;
  }
  return result;
}

function deriveTeamsFromStandings(rows: readonly CsiStandingRow[]): CsiTeamRef[] {
  const byKey = new Map<string, CsiTeamRef>();
  for (const row of rows) {
    const key = row.team.csiTeamId ?? `name:${normalizeTeamName(row.team.name)}`;
    if (!byKey.has(key)) byKey.set(key, row.team);
  }
  return [...byKey.values()];
}

/**
 * Team identifier lookup built from the standings table of the same page.
 * A name that appears twice is deliberately dropped instead of being guessed.
 */
function teamIdLookup(rows: readonly CsiStandingRow[]): (teamName: string) => string | null {
  const byName = new Map<string, string>();
  for (const row of rows) {
    if (row.team.csiTeamId === null) continue;
    const key = normalizeTeamName(row.team.name);
    if (key.length === 0) continue;
    byName.set(key, byName.has(key) ? "" : row.team.csiTeamId);
  }
  return (teamName: string): string | null => {
    const found = byName.get(normalizeTeamName(teamName));
    return found === undefined || found.length === 0 ? null : found;
  };
}

/** The live calendar appends ` (<matchId>)` to the venue attribute. */
function stripMatchIdSuffix(raw: string, csiMatchId: string | null): string | null {
  let value = raw.trim();
  const bare = csiMatchId === null ? null : csiMatchId.replace(/^P/, "");
  const suffix = bare === null ? null : `(${bare})`;
  if (suffix !== null && value.endsWith(suffix)) {
    value = value.slice(0, value.length - suffix.length).trim();
  } else {
    const generic = /\(\s*[A-Z]\d{6,24}\s*\)\s*$/.exec(value);
    if (generic !== null) value = value.slice(0, generic.index).trim();
  }
  return value.length === 0 ? null : value;
}

/**
 * Status of a card result. Only markers actually present are used: a result
 * without any marker keeps the profile's `unmarkedResultStatus` (`unknown` for
 * the live profile) instead of being promoted to `official`.
 */
function deriveCardStatus(
  container: DomElement,
  markers: readonly DomElement[],
  hasScore: boolean,
  date: string | null,
  referenceDate: string,
  profile: CsiExtractionProfile,
): { status: CsiResultStatus; hints: string[] } {
  const hints = [
    ...classList(container).map((name) => `row:${name}`),
    ...markers.flatMap((marker) => classList(marker).map((name) => `score:${name}`)),
  ];
  if (matchesPattern(container, profile.matches.postponedClassPattern)) return { status: "postponed", hints };
  if (matchesPattern(container, profile.matches.cancelledClassPattern)) return { status: "cancelled", hints };
  if (!hasScore) {
    const inFuture = date !== null && date >= referenceDate;
    return { status: inFuture ? "scheduled" : "unknown", hints };
  }
  const marked = (pattern: string | null): boolean =>
    markers.some((marker) => matchesPattern(marker, pattern)) || matchesPattern(container, pattern);
  if (marked(profile.matches.officialClassPattern)) return { status: "official", hints };
  if (marked(profile.matches.provisionalClassPattern)) return { status: "provisional", hints: [...hints, "marked:provisional"] };
  // Same opt-in as the table layout: the colour convention is a documented
  // interpretation, not something the markup asserts per match.
  if (profile.matches.trustColourConventionForUnmarked) {
    return { status: "official", hints: [...hints, "doc:faq-colour-convention"] };
  }
  return { status: profile.matches.unmarkedResultStatus, hints: [...hints, "unmarked-score"] };
}

/** Calendar rendered as cards (live CSI pages). Never inverts or recomputes results. */
function parseCards(
  document: DomDocument,
  context: ParseContext,
  diagnostics: Diagnostic[],
  standingsRows: readonly CsiStandingRow[],
): CsiMatch[] {
  const { profile } = context;
  const card = profile.matches.card;
  if (card === null) {
    diagnostics.push(
      diagnostic("match_card_profile_missing", "error", "Card layout selected but no card selectors are configured"),
    );
    return [];
  }

  const cardElements = new Set(selectAll(document, profile.matches.rowSelector));
  const labelElements =
    profile.matches.sectionLabelSelector === null ? null : new Set(selectAll(document, profile.matches.sectionLabelSelector));
  const lookup = teamIdLookup(standingsRows);
  const matches: CsiMatch[] = [];
  const seen = new Set<string>();

  const unresolvedTeams = new Set<string>();
  let cardsOutsideSections = 0;
  let currentMatchday: number | null = null;
  let currentPhase: CsiMatchPhase | null = null;
  let currentQualifier: string | null = null;
  let currentLabel: string | null = null;
  let index = 0;

  walkElements(document, (element) => {
    if (labelElements !== null && labelElements.has(element)) {
      currentLabel = textContent(element).trim();
      const parsed = parseMatchdayLabel(currentLabel);
      if (parsed === null) {
        diagnostics.push(
          diagnostic("match_section_label_unparsed", "warning", "Calendar heading is not a matchday label", {
            value: currentLabel,
          }),
        );
        currentMatchday = null;
        currentPhase = null;
        currentQualifier = null;
        return;
      }
      currentMatchday = parsed.matchday;
      currentPhase = parsed.phase;
      currentQualifier = parsed.qualifier;
      return;
    }
    if (!cardElements.has(element)) return;
    // A calendar card belongs to a matchday heading. Same-class cards elsewhere
    // on the page ("next match" widgets on index pages) are not calendar entries
    // and must not be imported as matches.
    if (labelElements !== null && currentLabel === null) {
      cardsOutsideSections += 1;
      return;
    }

    const position = index;
    index += 1;
    const anchor = selectOne(element, card.anchorSelector);
    const scope = anchor ?? element;

    const blocks = selectAll(scope, card.scoreBlockSelector);
    const kickoffBlock = blocks[0] ?? null;
    const scoreBlock = blocks.length === 0 ? null : blocks[blocks.length - 1] ?? null;
    const kickoffCells = kickoffBlock === null ? [] : elementChildren(kickoffBlock).filter((child) => child.tag === "span");
    const date = parsePublishedDate(kickoffCells[0] === undefined ? null : textContent(kickoffCells[0]));
    const time = kickoffCells[1] === undefined ? null : parsePublishedTime(textContent(kickoffCells[1]));

    const names = selectAll(element, card.teamNameSelector);
    const homeName = names[0] === undefined ? "" : textContent(names[0]).trim();
    const awayName = names[1] === undefined ? "" : textContent(names[1]).trim();
    if (homeName.length === 0 || awayName.length === 0) {
      diagnostics.push(
        diagnostic("match_row_incomplete", "warning", "Match card has no readable home/away teams and was skipped", {
          path: `matches[${position}]`,
        }),
      );
      return;
    }
    if (names.length !== 2) {
      diagnostics.push(
        diagnostic("match_card_unexpected_team_count", "warning", "Match card does not publish exactly two team names", {
          path: `matches[${position}]`,
          value: String(names.length),
        }),
      );
    }

    const scoreCells = scoreBlock === null ? [] : selectAll(scoreBlock, card.scoreInnerSelector);
    const scoreTexts = scoreCells.map((cell) => textContent(cell).trim());
    const numeric = scoreTexts.length === 2 && scoreTexts.every((text) => /^\d{1,3}$/.test(text));
    const score = numeric
      ? { home: Number.parseInt(scoreTexts[0] ?? "", 10), away: Number.parseInt(scoreTexts[1] ?? "", 10) }
      : null;
    if (scoreCells.length !== 0 && scoreCells.length !== 2) {
      diagnostics.push(
        diagnostic("match_card_unexpected_score_count", "warning", "Match card does not publish exactly two score cells", {
          path: `matches[${position}]`,
          value: String(scoreCells.length),
        }),
      );
    }
    if (!numeric && scoreTexts.some((text) => text.length > 0 && !/^[-–—:]$/.test(text))) {
      diagnostics.push(
        diagnostic("match_score_unparsed", "warning", "Score block has content that is not a numeric score", {
          path: `matches[${position}]`,
          value: scoreTexts.join("|").slice(0, 40),
        }),
      );
    }

    const idFromAttribute = profile.matches.idAttribute === null ? null : getAttribute(element, profile.matches.idAttribute);
    const idFromLink =
      anchor === null ? null : extractIdentifier(getAttribute(anchor, "href") ?? "", profile.patterns.matchId);
    const csiMatchId = (idFromAttribute ?? idFromLink ?? "").trim() || null;

    const venueRaw = anchor === null ? null : getAttribute(anchor, card.venueAttribute);
    const venue = venueRaw === null ? null : stripMatchIdSuffix(venueRaw, csiMatchId);

    const { status, hints: derivedHints } = deriveCardStatus(element, scoreCells, score !== null, date, context.referenceDate, profile);
    // The source numbers a repeated phase from 1 again (`2ª Andata giornata 1`).
    // The qualifier is carried as a hint so the duplicate numbering stays visible
    // to the importer instead of being silently merged with the first phase.
    const hints = currentQualifier === null ? derivedHints : [...derivedHints, `section:${currentQualifier}`];
    if (score !== null && hints.includes("unmarked-score")) {
      diagnostics.push(
        diagnostic("result_status_unknown", "warning", "Result without homologation marker: status left unknown", {
          path: `matches[${position}]`,
        }),
      );
    }
    if (date === null) {
      diagnostics.push(
        diagnostic("match_date_missing", "warning", "Match card has no readable date", { path: `matches[${position}]` }),
      );
    }

    const homeId = lookup(homeName);
    const awayId = lookup(awayName);
    if (homeId === null) unresolvedTeams.add(homeName);
    if (awayId === null) unresolvedTeams.add(awayName);

    const match: CsiMatch = {
      csiMatchId,
      idConfidence: csiMatchId === null ? "derived" : "observed",
      matchday: currentMatchday,
      phase: currentPhase,
      kickoff: date === null ? null : buildKickoff(date, time, context.timeZone),
      venue,
      home: homeId === null
        ? { csiTeamId: null, name: homeName, logoUrl: null }
        : { csiTeamId: homeId, name: homeName, logoUrl: null, idSource: "derived" },
      away: awayId === null
        ? { csiTeamId: null, name: awayName, logoUrl: null }
        : { csiTeamId: awayId, name: awayName, logoUrl: null, idSource: "derived" },
      score,
      resultStatus: status,
      statusHints: currentLabel === null ? hints : [...hints, `section:${currentLabel}`],
    };

    const key = matchKey(match);
    if (seen.has(key)) {
      diagnostics.push(
        diagnostic("duplicate_match_identifier", "error", "Two cards resolved to the same match key", {
          path: `matches[${position}]`,
          value: key,
        }),
      );
      return;
    }
    seen.add(key);
    matches.push(match);
  });

  if (cardsOutsideSections > 0) {
    diagnostics.push(
      diagnostic(
        "match_cards_outside_calendar",
        "info",
        "Cards outside the matchday sections were ignored (page widgets, not calendar entries)",
        { value: String(cardsOutsideSections) },
      ),
    );
  }

  if (unresolvedTeams.size > 0) {
    // Aggregated: one warning per page, not one per match.
    diagnostics.push(
      diagnostic(
        "team_identifier_missing",
        "warning",
        "Some teams have no identifier published in the standings table; their matches stay nameless-linked",
        { value: [...unresolvedTeams].sort().join(" | ").slice(0, 200) },
      ),
    );
  }

  return matches;
}

/**
 * Labels the current page from the competition tree it publishes. The live
 * markup does not mark the selected group, so the page URL is matched against
 * the group links instead of guessing a label.
 */
function resolveGroupLabel(document: DomDocument, context: ParseContext, diagnostics: Diagnostic[]): string | null {
  const { profile } = context;
  const linkSelector = profile.competition.groupLinkSelector;
  if (linkSelector === null) return null;

  let current: URL;
  try {
    current = new URL(context.baseUrl);
  } catch {
    return null;
  }

  for (const link of selectAll(document, linkSelector)) {
    const href = getAttribute(link, "href");
    if (href === null || href.trim().length === 0) continue;
    let resolved: URL;
    try {
      resolved = new URL(href.trim(), context.baseUrl);
    } catch {
      continue;
    }
    if (resolved.pathname !== current.pathname || resolved.search !== current.search) continue;

    const label = textContent(link).trim() || null;
    const categorySelector = profile.competition.groupCategorySelector;
    if (categorySelector !== null) {
      let node: DomElement | DomDocument | null = link.parent;
      while (node !== null && node.type === "element") {
        const button = selectOne(node, categorySelector);
        const text = button === null ? "" : textContent(button).trim();
        if (text.length > 0) return `${text} / ${label ?? ""}`.trim();
        node = node.parent;
      }
    }
    return label;
  }

  diagnostics.push(
    diagnostic("group_label_unresolved", "info", "The page URL does not match any group link published on the page", {
      value: current.pathname,
    }),
  );
  return null;
}

export function snapshotFromParsed(
  parsed: ParsedCompetition,
  context: ParseContext,
  fetchedAt: string,
): Omit<CsiSnapshot, "digest"> {
  return {
    schemaVersion: 1,
    sourceId: context.locator.sourceId,
    fetchedAt,
    locator: { ...context.locator, groupLabel: context.locator.groupLabel ?? parsed.groupLabel },
    competitionTitle: parsed.competitionTitle,
    teams: parsed.teams,
    matches: parsed.matches,
    standings: parsed.standings,
    standingsStatus: parsed.standingsStatus,
    parserProfile: { id: context.profile.id, version: context.profile.version },
    warnings: parsed.diagnostics,
  };
}
