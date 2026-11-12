import { DEFAULT_MATCH_ID_PATTERN, DEFAULT_TEAM_ID_PATTERN, LIVE_MATCH_ID_PATTERN } from "./ids.js";
import type { CsiResultStatus } from "../types.js";

/**
 * Declarative extraction profile.
 *
 * Everything that depends on CSI markup lives here, not in the parser. When a
 * real sample becomes available (or CSI changes its templates) only the profile
 * changes; the pipeline, snapshot format and diff logic stay untouched.
 *
 * Two profiles are kept:
 * - `CSI_PROFILE_V0` — provisional contract used by the synthetic fixtures.
 * - `CSI_PROFILE_LIVE_V1` — calibrated on real public CSI Live pages acquired
 *   in CSI-S3B (`docs/spikes/csi-s3b-live-parser.md`).
 *
 * `verifiedAgainstLiveSource` stays false for V0: it was never checked against a
 * real page.
 */

export type CsiMatchLayout = "table-row" | "card";

/** Selectors for a calendar rendered as cards instead of table rows. */
export interface CsiCardSelectors {
  /** Anchor that links to the match detail page. */
  anchorSelector: string;
  /** Blocks inside the anchor, in document order (kickoff block is the first). */
  kickoffBlockSelector: string;
  /** Team names inside the card, in document order (home first, away second). */
  teamNameSelector: string;
  /** Blocks inside the anchor, in document order (score block is the last). */
  scoreBlockSelector: string;
  /** Score cells inside the score block; their class carries the status marker. */
  scoreInnerSelector: string;
  /** Attribute of the anchor that carries the venue text, e.g. `data-bs-title`. */
  venueAttribute: string;
}

/** Column labels accepted by the label-based standings mapping. */
export interface CsiColumnLabels {
  points: readonly string[];
  played: readonly string[];
  won: readonly string[];
  drawn: readonly string[];
  lost: readonly string[];
  goalsFor: readonly string[];
  goalsAgainst: readonly string[];
  goalDifference: readonly string[];
}

export interface CsiExtractionProfile {
  id: string;
  version: string;
  verifiedAgainstLiveSource: boolean;
  notes: string;
  patterns: { teamId: string; matchId: string };
  competition: {
    titleSelector: string | null;
    groupLabelSelector: string | null;
    /** Committee heading, e.g. `Lombardia / CSI Bergamo`. */
    committeeSelector: string | null;
    /**
     * Links to every group of the competition tree. Used to label the current
     * page from its own URL, because the live markup does not mark the
     * selected group.
     */
    groupLinkSelector: string | null;
    /** Category label (accordion button) owning a group link. */
    groupCategorySelector: string | null;
  };
  teams: {
    /** Standalone teams table; null when teams are only published as standings rows. */
    rowSelector: string | null;
    nameSelector: string;
    idAttribute: string | null;
    logoSelector: string | null;
    logoAttribute: string;
    /** Derive the team list from the standings table when no teams table exists. */
    deriveFromStandings: boolean;
  };
  matches: {
    layout: CsiMatchLayout;
    rowSelector: string;
    idAttribute: string | null;
    matchdaySelector: string | null;
    /**
     * Card layout: heading that introduces the following cards and carries the
     * matchday plus its phase (`Andata giornata 6`).
     */
    sectionLabelSelector: string | null;
    dateSelector: string | null;
    timeSelector: string | null;
    venueSelector: string | null;
    homeSelector: string | null;
    awaySelector: string | null;
    scoreSelector: string | null;
    homeIdAttribute: string | null;
    awayIdAttribute: string | null;
    card: CsiCardSelectors | null;
    /** Fill missing team ids from the standings table published on the same page. */
    resolveTeamIdsFromStandings: boolean;
    postponedClassPattern: string | null;
    cancelledClassPattern: string | null;
    officialClassPattern: string | null;
    /** Class marking a score the source considers provisional, not homologated. */
    provisionalClassPattern: string | null;
    /**
     * Status assigned to a score that carries no status marker. Always
     * `unmarked` for a source that asserts nothing per match: absence of a
     * marker is not an assertion of homologation.
     */
    unmarkedResultStatus: CsiResultStatus;
    /**
     * Whether an unmarked score may be read as homologated through the colour
     * convention the operator documents in the public FAQ ("Risultato: rosso se
     * ufficioso, nero se omologato").
     *
     * Off by default: the convention is documentation of intent, not a per-match
     * assertion in the markup, and trusting it makes every styling regression
     * look like a homologation. Turning it on is an administrative decision that
     * must be recorded per source, not a parser default.
     */
    trustColourConventionForUnmarked: boolean;
  };
  standings: {
    tableSelector: string;
    /** Header labels that identify the standings table when a page has several tables. */
    tableRequireHeaders: readonly string[];
    headerCellSelector: string;
    /** Attribute carrying the column label, e.g. `title` on `<span title="Punti">Pt</span>`. */
    headerLabelAttribute: string | null;
    rowSelector: string;
    positionSelector: string;
    teamSelector: string;
    teamIdAttribute: string | null;
    /** Crest image inside the team cell, when the source publishes one. */
    logoSelector?: string | null;
    /** Attribute carrying the crest URL on `logoSelector` (defaults to `src`). */
    logoAttribute?: string | null;
    columns: {
      points: string;
      played: string;
      won: string;
      drawn: string;
      lost: string;
      goalsFor: string;
      goalsAgainst: string;
      goalDifference: string;
    };
    /** Label-based column mapping; when set it wins over the positional selectors above. */
    columnsByLabel: CsiColumnLabels | null;
    officialTableClassPattern: string | null;
    /** Class marking a standings table the source considers provisional. */
    provisionalTableClassPattern: string | null;
    /** Class marking a provisional (not yet homologated) value inside a cell. */
    provisionalMarkerClassPattern: string | null;
  };
  discovery: {
    itemSelector: string;
    hrefAttribute: string;
    valueAttribute: string;
    labelAttribute: string | null;
  };
}

export const CSI_PROFILE_V0: CsiExtractionProfile = {
  id: "csi-live-table",
  version: "0.1.0-unverified",
  verifiedAgainstLiveSource: false,
  notes:
    "Provisional DOM contract used by synthetic fixtures. Calibrate against a lawfully obtained live sample before enabling any automatic acquisition.",
  patterns: { teamId: DEFAULT_TEAM_ID_PATTERN, matchId: DEFAULT_MATCH_ID_PATTERN },
  competition: {
    titleSelector: "h1.competizione",
    groupLabelSelector: "select.girone option[selected]",
    committeeSelector: null,
    groupLinkSelector: null,
    groupCategorySelector: null,
  },
  teams: {
    rowSelector: "table.squadre tr",
    nameSelector: "a.squadra",
    idAttribute: "data-team",
    logoSelector: "img.stemma",
    logoAttribute: "src",
    deriveFromStandings: false,
  },
  matches: {
    layout: "table-row",
    rowSelector: "table.calendario tr.gara",
    idAttribute: "data-gara",
    matchdaySelector: "td.giornata",
    sectionLabelSelector: null,
    dateSelector: "td.data",
    timeSelector: "td.ora",
    venueSelector: "td.campo",
    homeSelector: "td.casa",
    awaySelector: "td.trasferta",
    scoreSelector: "td.risultato",
    homeIdAttribute: "data-team",
    awayIdAttribute: "data-team",
    card: null,
    resolveTeamIdsFromStandings: false,
    postponedClassPattern: "^rinviata$",
    cancelledClassPattern: "^annullata$",
    officialClassPattern: "^omologat[oa]$",
    provisionalClassPattern: "^ufficios[oa]$",
    unmarkedResultStatus: "unmarked",
    trustColourConventionForUnmarked: false,
  },
  standings: {
    tableSelector: "table.classifica",
    tableRequireHeaders: [],
    headerCellSelector: "th",
    headerLabelAttribute: null,
    rowSelector: "tr",
    positionSelector: "td.pos",
    teamSelector: "td.squadra",
    teamIdAttribute: "data-team",
    columns: {
      points: "td.pt",
      played: "td.pg",
      won: "td.v",
      drawn: "td.n",
      lost: "td.p",
      goalsFor: "td.gf",
      goalsAgainst: "td.gs",
      goalDifference: "td.dr",
    },
    columnsByLabel: null,
    officialTableClassPattern: "^omologata$",
    provisionalTableClassPattern: "^ufficiosa$",
    provisionalMarkerClassPattern: null,
  },
  discovery: {
    itemSelector: "select.stagioni option",
    hrefAttribute: "data-href",
    valueAttribute: "value",
    labelAttribute: null,
  },
};

/** Profile with a different season-dropdown markup, used to prove configurability. */
export const CSI_PROFILE_V0_LINKED_DISCOVERY: CsiExtractionProfile = {
  ...CSI_PROFILE_V0,
  id: "csi-live-table-linked-discovery",
  discovery: {
    itemSelector: "ul.stagioni li a",
    hrefAttribute: "href",
    valueAttribute: "data-segment",
    labelAttribute: null,
  },
};

/**
 * Calibrated on real public CSI Live group pages acquired in CSI-S3B
 * (Lombardia / Bergamo football-5, seasons 2025/26 and 2026/27). Selectors are
 * structural: no competition, group or club identifier is embedded.
 *
 * Observed structure (see `docs/spikes/csi-s3b-live-parser.md`):
 * - one self-describing group page carries the competition tree, the standings
 *   table and the whole calendar, all server-rendered (no JavaScript needed);
 * - the calendar is a list of cards, not a table;
 * - a score is `unofficial` when its cell carries the source's provisional
 *   class; CSI publishes no per-match homologation label, so an unmarked score
 *   stays `unknown` instead of being promoted to `official`;
 * - the page publishes more than one table (standings + scorers), so the
 *   standings table is selected by its header labels;
 * - crests live on a third-party static host; the profile reads no logo, so the
 *   pipeline can never fetch or republish them.
 */
export const CSI_PROFILE_LIVE_V1: CsiExtractionProfile = {
  id: "csi-live",
  version: "v1-live",
  verifiedAgainstLiveSource: true,
  notes:
    "Calibrated on real public group pages (CSI-S3B). Unmarked scores stay unknown: CSI publishes no per-match homologation label.",
  patterns: { teamId: DEFAULT_TEAM_ID_PATTERN, matchId: LIVE_MATCH_ID_PATTERN },
  competition: {
    titleSelector: "div.hero-campionato h6",
    groupLabelSelector: null,
    committeeSelector: "div.hero-campionato h6",
    groupLinkSelector: "ul.list-gironi a[href]",
    groupCategorySelector: "button",
  },
  teams: {
    rowSelector: null,
    nameSelector: "span",
    idAttribute: null,
    logoSelector: null,
    logoAttribute: "src",
    deriveFromStandings: true,
  },
  matches: {
    layout: "card",
    rowSelector: "div.row-card",
    idAttribute: null,
    matchdaySelector: null,
    sectionLabelSelector: "div.label-giornata label",
    dateSelector: null,
    timeSelector: null,
    venueSelector: null,
    homeSelector: null,
    awaySelector: null,
    scoreSelector: null,
    homeIdAttribute: null,
    awayIdAttribute: null,
    card: {
      anchorSelector: "a.btn-gara",
      kickoffBlockSelector: "div.d-flex.flex-column",
      teamNameSelector: "span.nome-squadra",
      scoreBlockSelector: "div.d-flex.flex-column",
      scoreInnerSelector: "span > span",
      venueAttribute: "data-bs-title",
    },
    resolveTeamIdsFromStandings: true,
    postponedClassPattern: null,
    cancelledClassPattern: null,
    officialClassPattern: null,
    provisionalClassPattern: "text-danger",
    unmarkedResultStatus: "unmarked",
    trustColourConventionForUnmarked: false,
  },
  standings: {
    tableSelector: "table",
    tableRequireHeaders: ["Squadra", "Pt"],
    headerCellSelector: "th",
    headerLabelAttribute: "title",
    rowSelector: "tr",
    positionSelector: "td.pos-col",
    teamSelector: "td.team-col",
    teamIdAttribute: null,
    logoSelector: "img[src]",
    logoAttribute: "src",
    columns: {
      points: "td",
      played: "td",
      won: "td",
      drawn: "td",
      lost: "td",
      goalsFor: "td",
      goalsAgainst: "td",
      goalDifference: "td",
    },
    columnsByLabel: {
      points: ["punti", "pt"],
      played: ["partite giocate", "pg"],
      won: ["vittorie", "v"],
      drawn: ["pareggi", "n"],
      lost: ["sconfitte", "p"],
      goalsFor: ["numero di goal", "gf"],
      goalsAgainst: ["gol subiti", "gs"],
      goalDifference: ["differenza reti", "dr"],
    },
    officialTableClassPattern: null,
    provisionalTableClassPattern: null,
    provisionalMarkerClassPattern: "text-danger",
  },
  discovery: {
    itemSelector: "ul.dropdown-menu li a.dropdown-item",
    hrefAttribute: "href",
    valueAttribute: "href",
    labelAttribute: null,
  },
};

/**
 * Match-detail page profile, calibrated on real public CSI Live pages captured
 * on 2026-11-10 (Calcio a 5, seasons 2025/26 and 2026/27). Structural selectors
 * only: no competition, season or club identifier is embedded.
 *
 * Observed layout inside `.hero-gara`:
 * - two side columns (`div.col-md-4`) each holding `span[class*=logo-squadra] img`
 *   plus the team link `a.link-s-to-p`;
 * - a centre column (`div.col-md-3`) publishing the score as `HOME - AWAY`;
 * - a meta row (`div.d-flex.w-100.align-items-center`) with `DD/MM/YYYY` and `HH:MM`;
 * - a facts column (`div.d-flex.flex-column.w-100`) publishing `Codice gara:`,
 *   `Campo:` and squad-overview figures.
 */
export interface CsiMatchDetailProfile {
  id: string;
  version: string;
  verifiedAgainstLiveSource: boolean;
  notes: string;
  /** Container of the match header. */
  rootSelector: string;
  /** The two team columns, home first, away second. */
  sideSelector: string;
  /** Anchor pointing at the team page. */
  nameSelector: string;
  /** Crest image inside a side column. */
  logoSelector: string;
  logoAttribute: string;
  /** Column publishing the `HOME - AWAY` score. */
  scoreSelector: string;
  /** Row publishing the date and kickoff time. */
  metaSelector: string;
  /** Column publishing label/value facts such as the match code and the venue. */
  factsSelector: string;
  matchCodeLabel: string;
  venueLabel: string;
  teamIdPattern: string;
  matchIdPattern: string;
}

export const CSI_MATCH_DETAIL_LIVE_V1: CsiMatchDetailProfile = {
  id: "csi-live-match-detail",
  version: "v1-live",
  verifiedAgainstLiveSource: true,
  notes:
    "Calibrated on real public match-detail pages captured 2026-11-10. Publishes teams, crests, score, date/time, match code and venue; no homologation marker, so status stays unmarked/unknown.",
  rootSelector: "div.hero-gara",
  sideSelector: "div.col-md-4",
  nameSelector: "a.link-s-to-p",
  logoSelector: "span[class*=logo-squadra] img[src]",
  logoAttribute: "src",
  scoreSelector: "div.col-md-3",
  metaSelector: "div.d-flex.w-100.align-items-center",
  factsSelector: "div.d-flex.flex-column.w-100",
  matchCodeLabel: "Codice gara",
  venueLabel: "Campo",
  teamIdPattern: "S[0-9]+",
  matchIdPattern: "P[A-Z0-9]+",
};

/**
 * Team-detail page profile, calibrated on the same real captures. Only the
 * identity block is modelled: CSI publishes no dedicated roster/staff section on
 * the sampled pages, so nothing else is extracted.
 */
export interface CsiTeamDetailProfile {
  id: string;
  version: string;
  verifiedAgainstLiveSource: boolean;
  notes: string;
  /** Heading carrying the club name on the team page. */
  nameSelector: string;
  /** Cover image of the club card, not necessarily a crest. */
  coverSelector: string;
  coverAttribute: string;
  teamIdPattern: string;
}

export const CSI_TEAM_DETAIL_LIVE_V1: CsiTeamDetailProfile = {
  id: "csi-live-team-detail",
  version: "v1-live",
  verifiedAgainstLiveSource: true,
  notes:
    "Calibrated on real public team pages captured 2026-11-10: club name in `h4`, cover image in `.card-cover`. Crest/roster blocks were not published on every sampled page, so absence is reported, never filled.",
  nameSelector: "h4",
  coverSelector: ".card-cover img[src]",
  coverAttribute: "src",
  teamIdPattern: "S[0-9]+",
};
