/**
 * Offline replay of the S2bis discovery audit (`scripts/csi-discovery-audit.mts`).
 *
 * Everything here is computed from REAL, unmodified public captures stored in
 * `fixtures/csi-real-local/discovery-audit/` (private, git-ignored). Nothing in
 * this file contacts the network, and no synthetic page is ever substituted for
 * a real one: when the folder is absent the suite reports
 * `REAL_FIXTURE_UNAVAILABLE` instead of pretending coverage.
 *
 * The assertions are deliberately non-tautological:
 * - the group inventory is re-derived from each committee page's OWN published
 *   links and compared with the audit report, so a skipped branch cannot pass;
 * - every fetched group page is re-parsed and its numbers must match the report,
 *   so the report cannot drift from the parser;
 * - completeness invariants (no dropped calendar card, no duplicate match key,
 *   every match side among the published participants) are checked per group.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createHash } from "node:crypto";

import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { parseTerritoryInventory } from "../src/csi/inventory.js";
import { parseCompetitionPage } from "../src/csi/parse.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { getAttribute, parseHtml, textContent, nextElementSibling } from "../src/html/dom.js";
import { selectAll } from "../src/html/selector.js";
import { isPhasePlaceholderTeamName } from "../src/csi/normalize.js";
import type { CsiLocator } from "../src/types.js";

const DIR = fileURLToPath(new URL("../fixtures/csi-real-local/discovery-audit/", import.meta.url));
const MANIFEST = `${DIR}manifest.json`;
const AVAILABLE = existsSync(MANIFEST);

interface Entry {
  id: string;
  /** Hash of the request URL (added when the national audit changed the manifest). */
  key?: string;
  kind: "region" | "inventory" | "committee" | "group";
  file: string;
  requestUrl: string;
  requestPath: string;
  label: string | null;
  parentId: string | null;
  status: number;
  bytes: number;
  sha256: string;
}

interface GroupReport {
  id: string;
  key?: string;
  region?: string;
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
  cardsPublished: number;
  droppedCards: number;
  participantCards: number;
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
  /** Match sides the source publishes as a phase label (e.g. `1^ Andata`) instead of a team name. */
  placeholderSides: number;
  distinctMatchSides: number;
  participantCoverageComplete: boolean;
  diagnostics: Record<string, number>;
}

interface CommitteeSummary {
  id: string;
  region?: string;
  label: string;
  path: string;
  status: "fetched" | "unavailable";
  seasons: string[];
  categories: string[];
  groups: number;
  groupsWithOpaqueToken: number;
  groupsFetched: number;
}

interface ReportTotals {
  committees: number;
  committeesNotEvaluated: number;
  committeesWithGroups: number;
  committeesWithoutGroups: number;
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
}

interface Report {
  target: { season: string; discipline: string; region: string; through: string };
  budget: { maxRequests: number; used: number; exhausted: boolean };
  committees: CommitteeSummary[];
  groups: GroupReport[];
  inventory?: { sourcePath: string; regions: number; committees: number };
  regions?: Array<{ region: string; committees: number; committeesWithGroups: number; groups: number; groupsFetched: number; teams: number; matches: number }>;
  totals: ReportTotals;
  stop?: { reason: string; detail: string; at: string };
  gaps: Array<{ scope: string; reason: string }>;
  notes?: string[];
}

const entries: Entry[] = AVAILABLE ? (JSON.parse(readFileSync(MANIFEST, "utf8")) as Entry[]) : [];
const reports: Report[] = AVAILABLE
  ? readdirSync(DIR)
      .filter((name) => name.startsWith("report-") && name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(`${DIR}${name}`, "utf8")) as Report)
  : [];
const body = (entry: Entry): string => readFileSync(`${DIR}${entry.file}`, "utf8");

/**
 * Page identity used to pair a report row with its capture: the hash of the
 * request URL. Older manifest entries predate the key, so it is recomputed.
 */
const pageKey = (entry: Entry): string => entry.key ?? createHash("sha256").update(entry.requestUrl, "utf8").digest("hex").slice(0, 16);

function locatorFor(url: string, label: string | null): CsiLocator {
  const parts = new URL(url).pathname.split("/").filter((part) => part.length > 0);
  return {
    sourceId: "csi-live",
    seasonLabel: "unverified",
    seasonSegment: parts[0] ?? null,
    regionSlug: parts[2] ?? null,
    committeeSlug: parts[3] ?? null,
    disciplineSlug: parts[1] ?? null,
    competitionSegment: parts[4] ?? null,
    groupLabel: label,
    url,
  };
}

let staleReportEntries = 0;

test("discovery audit fixtures", { skip: AVAILABLE ? false : "REAL_FIXTURE_UNAVAILABLE" }, async (t) => {
  assert.ok(entries.length > 0, "manifest is empty");
  assert.ok(reports.length > 0, "no audit report was written next to the captures");

  // A halted campaign is never a coverage claim: these fixtures must come from
  // runs that ended on their own, with no restriction signal from the source.
  for (const report of reports) {
    assert.equal(
      report.stop,
      undefined,
      `${report.target.season}/${report.target.region}: report was produced by a halted campaign (${report.stop?.reason ?? ""})`,
    );
  }

  // 1) Every captured page is a 200 and carries the expected content shape.
  for (const entry of entries) {
    assert.equal(entry.status, 200, `${entry.id} was not a 200 capture`);
    assert.ok(entry.bytes > 1000, `${entry.id} looks truncated (${entry.bytes} bytes)`);
    assert.ok(readFileSync(`${DIR}${entry.file}`, "utf8").length > 1000, `${entry.id} body is missing`);
  }

  const committees = entries.filter((entry) => entry.kind === "committee");
  const groups = entries.filter((entry) => entry.kind === "group");
  t.diagnostic(`CAPTURED pages=${entries.length} committees=${committees.length} groups=${groups.length} reports=${reports.length}`);

  // 2) No published group branch is skipped: for every committee page captured
  //    for a report, each Calcio a 5 group link it publishes must be counted in
  //    that same report, and the report's own totals must add up exactly. The
  //    committee path carries no discipline segment, so the wanted discipline is
  //    stated explicitly instead of being read from the URL.
  for (const report of reports) {
    if (report.target.through !== "calendars") continue;
    const scope = `${report.target.season}/${report.target.region}`;
    for (const committee of report.committees) {
      if (committee.status !== "fetched") continue;
      const entry = committees.find((item) => item.requestPath === committee.path);
      assert.ok(entry !== undefined, `${scope}: committee page ${committee.path} is not in the capture manifest`);
      const discovery = parseCompetitionDiscovery(body(entry), {
        profile: CSI_PROFILE_LIVE_V1,
        baseUrl: entry.requestUrl,
        disciplineLabel: "calcio a 5",
      });
      assert.equal(
        discovery.groups.length,
        committee.groups,
        `${scope}: ${committee.path} publishes a different Calcio a 5 group count than the report`,
      );
      assert.equal(
        committee.groupsWithOpaqueToken,
        discovery.groups.filter((group) => group.token !== null && group.token.length > 0).length,
        `${scope}: ${committee.path} opaque-token count differs from the report`,
      );
      for (const group of discovery.groups) {
        assert.ok(group.href.startsWith("https://"), `${scope}: ${committee.path} publishes a non-HTTPS group link`);
        assert.equal(group.token !== null && group.token.length > 0, true, `${scope}: group "${group.label}" has no opaque token`);
      }
    }
    // Counters must be internally consistent, per report: 33 audited groups can
    // never be excused by another run's numbers.
    const fetched = report.committees
      .filter((item) => item.status === "fetched")
      .reduce((sum, item) => sum + item.groupsFetched, 0);
    const published = report.committees.reduce((sum, item) => sum + item.groups, 0);
    assert.equal(report.groups.length, fetched, `${scope}: ${report.groups.length} audited group(s) vs ${fetched} fetched per committee`);
    assert.equal(report.totals.groups, published, `${scope}: totals.groups vs per-committee published counts`);
    assert.equal(report.totals.groupsFetched, fetched, `${scope}: totals.groupsFetched vs per-committee fetched counts`);
    for (const group of report.groups) {
      // Audited data must be backed by a captured page: no phantom coverage.
      assert.ok(
        groups.some((entry) => entry.requestPath === group.path),
        `${scope}: audited group ${group.path} has no captured page in the manifest`,
      );
      // Provenance, not just a shape match: the report entry must point at the
      // exact capture (URL hash) it was computed from. The 2025/26 sample was
      // written before captures carried a key and is kept as a partial
      // historical record, so it is counted, not silently trusted.
      if (report.target.season === "26") {
        assert.ok(
          groups.some((entry) => entry.key === group.key),
          `${scope}: audited group ${group.path} is not traceable to the capture it came from`,
        );
      } else {
        staleReportEntries += 1;
      }
    }
  }

  if (staleReportEntries > 0) {
    t.diagnostic(
      `STALE_REPORT_ENTRIES untraceableGroups=${staleReportEntries} (sample reports written before captures carried a key; partial historical record, outside the 2026/27 target)`,
    );
  }

  // 3) Nothing is silently dropped inside a group: cards published == matches
  //    parsed, no duplicate match key, no match side missing from participants.
  let checkedGroups = 0;
  let superseded = 0;
  let cards = 0;
  let matches = 0;
  for (const entry of groups) {
    // A capture is identified by the hash of its URL. A capture that no report
    // mentions is an older fetch of the same group (the opaque token rotated):
    // it is counted as superseded, never silently mixed with newer data.
    const audited = reports.flatMap((item) => item.groups).find((group) => group.key === pageKey(entry));
    if (audited === undefined) {
      superseded += 1;
      continue;
    }
    const parsed = parseCompetitionPage(body(entry), {
      profile: CSI_PROFILE_LIVE_V1,
      baseUrl: entry.requestUrl,
      timeZone: "Europe/Rome",
      referenceDate: "2026-11-16",
      locator: locatorFor(entry.requestUrl, entry.label),
    });
    checkedGroups += 1;
    cards += audited.cardsPublished;
    matches += parsed.matches.length;

    assert.equal(parsed.matches.length, audited.matches, `${entry.id}: parser/report match count drift`);
    assert.equal(
      audited.cardsPublished,
      parsed.matches.length + audited.droppedCards,
      `${entry.id}: published calendar cards are neither parsed matches nor reported drops`,
    );
    assert.equal(audited.droppedCards, 0, `${entry.id}: ${audited.droppedCards} calendar card(s) dropped`);
    assert.equal(audited.duplicateMatches, 0, `${entry.id}: duplicate match identifiers`);
    // A side the roster does not list is a source gap, not a parser error: it
    // must be flagged per group and named in the notes, never smoothed over.
    assert.equal(
      audited.participantCoverageComplete,
      audited.unknownTeamsInMatches === 0,
      `${entry.id}: participant coverage flag disagrees with the unmatched-side count`,
    );
    if (!audited.participantCoverageComplete) {
      assert.equal(
        audited.standingsRows,
        0,
        `${entry.id}: unmatched calendar sides although the page publishes standings`,
      );
      assert.ok(
        (reports.flatMap((item) => item.notes ?? [])).some((note) => note.includes(`${audited.committee}/${audited.label}`)),
        `${entry.id}: unmatched sides are not declared in the report notes`,
      );
    }

    // A side that is neither a published participant nor a phase label is an
    // integrity failure; a phase label is a documented source shape and must be
    // accounted for explicitly instead of being hidden inside a participant.
    const placeholders = parsed.matches.reduce(
      (sum, match) => sum + [match.home, match.away].filter((side) => isPhasePlaceholderTeamName(side.name)).length,
      0,
    );
    assert.equal(
      audited.placeholderSides,
      placeholders,
      `${entry.id}: placeholder sides reported by the audit differ from the raw page`,
    );

    // Every match belongs to a published section, and the sections that exist
    // are not empty: distinct days must not exceed the printed headers.
    if (parsed.matches.length > 0) {
      assert.ok(audited.giornataHeaders > 0, `${entry.id}: matches without any matchday heading`);
      assert.ok(
        audited.matchdays.length <= audited.giornataHeaders,
        `${entry.id}: ${audited.matchdays.length} distinct matchday numbers for ${audited.giornataHeaders} printed sections`,
      );
      // A competition can label a section without a matchday number
      // ("Supercoppa", "Finale"): then the parser must say so, not invent one.
      const withoutMatchday = parsed.matches.filter((match) => match.matchday === null).length;
      assert.equal(
        withoutMatchday > 0,
        (audited.diagnostics.match_section_label_unparsed ?? 0) > 0,
        `${entry.id}: ${withoutMatchday} match(es) without matchday but no unparsed-section diagnostic`,
      );
    }

    // Nobody is promoted to official by the parser: the source marks nothing.
    for (const match of parsed.matches) {
      assert.notEqual(match.resultStatus, "official", `${entry.id}: result promoted to official`);
    }
    assert.notEqual(parsed.standingsStatus, "official", `${entry.id}: standings promoted to official`);
  }
  // Every capture a report covers must be cross-checked: a capture the replay
  // silently ignores would be exactly the "skipped branch" this gate forbids.
  t.diagnostic(`SUPERSEDED_CAPTURES n=${superseded} (same group fetched again under a new opaque token)`);
  assert.equal(
    checkedGroups + superseded,
    groups.length,
    `${checkedGroups} cross-checked + ${superseded} superseded != ${groups.length} captured group page(s)`,
  );
  t.diagnostic(`CALENDAR_CROSSCHECK groups=${checkedGroups} cards=${cards} matches=${matches} dropped=0 duplicates=0`);

  // 4) Coverage is what the captures really are, never more.
  const all = reports.flatMap((report) => report.groups);
  const committeesWithGroups = new Set(reports.flatMap((report) => report.committees.filter((item) => item.groups > 0).map((item) => item.path)));
  t.diagnostic(
    `MEASURED_COVERAGE reports=${reports.length} committeesWithFootball5=${committeesWithGroups.size} groups=${all.length} teams=${all.reduce((sum, group) => sum + group.teams, 0)} matches=${all.reduce((sum, group) => sum + group.matches, 0)}`,
  );
  const emptyBySource = reports.flatMap((report) => report.committees.filter((item) => item.status === "fetched" && item.groups === 0).map((item) => item.path));
  t.diagnostic(`NO_FOOTBALL5_PUBLISHED committees=${emptyBySource.length} (source publishes no Calcio a 5 section)`);

  // 5) Token instability is recorded where the source really has it, and it is
  //    never silently smoothed over.
  const tokenUnstable = all.filter((group) => group.selfLabelTokenMismatch > 0);
  t.diagnostic(
    `TOKEN_STABILITY groups=${all.length} withSelfLabelTokenMismatch=${tokenUnstable.length}${tokenUnstable.length === 0 ? "" : ` (${tokenUnstable.map((group) => `${group.committee}/${group.label}`).join(", ")})`}`,
  );

  // 6) "Every published territory" is not a claim: the committee inventory is
  //    re-derived from the captured discipline index and compared, in both
  //    directions, with the national report (`--region=ALL`).
  const national = reports.find((report) => report.target.region === "ALL" && report.target.through === "calendars");
  assert.ok(national !== undefined, "no national (--region=ALL) audit report: the territory inventory is unproven");
  const inventoryEntry = entries.find((entry) => entry.kind === "inventory");
  assert.ok(inventoryEntry !== undefined, "the discipline index page (inventory source) was not captured");

  const inventoryUrl = new URL(inventoryEntry.requestUrl);
  const inventorySegments = inventoryUrl.pathname.split("/").filter((part) => part.length > 0);
  const inventory = parseTerritoryInventory(body(inventoryEntry), {
    baseUrl: inventoryEntry.requestUrl,
    host: inventoryUrl.host,
    season: inventorySegments[0] ?? "",
    discipline: inventorySegments[1] ?? "",
  });

  const inventoryPaths = inventory.committees.map((item) => new URL(item.href).pathname);
  const reportPaths = national.committees.map((item) => item.path);
  assert.equal(new Set(inventoryPaths).size, inventoryPaths.length, "the published inventory repeats a committee path");
  assert.deepEqual(
    [...reportPaths].sort(),
    [...inventoryPaths].sort(),
    "national report does not enumerate exactly the committees the source publishes",
  );
  assert.equal(national.inventory?.committees, inventory.committees.length, "reported inventory size differs from the re-derived one");
  assert.equal(national.inventory?.regions, inventory.regions.length, "reported region count differs from the re-derived one");
  t.diagnostic(`INVENTORY_CROSSCHECK regions=${inventory.regions.length} committees=${inventory.committees.length}`);

  // Per-region reconciliation: every published committee is answered, and a
  // region is complete only when all of its published groups were audited.
  const incompleteRegions = (national.regions ?? []).filter((region) => region.groupsFetched !== region.groups);
  assert.deepEqual(
    incompleteRegions.map((region) => `${region.region}:${region.groupsFetched}/${region.groups}`),
    [],
    "a published region was not fully audited",
  );
  assert.ok((national.regions ?? []).length >= 10, `only ${national.regions?.length ?? 0} region(s) enumerated`);
  assert.equal(national.totals.groupsFetched, national.totals.groups, "national coverage is partial");
  assert.deepEqual(
    (national.regions ?? []).reduce((sum, region) => sum + region.groups, 0),
    national.totals.groups,
    "per-region group counts do not add up to the total",
  );
  assert.deepEqual(
    national.gaps.filter(
      (gap) =>
        gap.reason.startsWith("BLOCKED") ||
        gap.reason.startsWith("NOT_FETCHED") ||
        gap.reason.startsWith("COMMITTEE_PAGE_NOT_EVALUATED"),
    ),
    [],
    "a branch of the national run is blocked, skipped or unevaluated",
  );
  assert.equal(
    national.groups.every(
      (group) =>
        group.matches > 0 &&
        (group.matchdays.length > 0 || (group.diagnostics.match_section_label_unparsed ?? 0) > 0) &&
        (group.teams > 0 || group.distinctMatchSides > 0),
    ),
    true,
    "an audited group publishes no team, match or matchday",
  );
  const withoutStandings = national.groups.filter((group) => group.standingsRows === 0);
  assert.ok(withoutStandings.length > 0, "no captured group exercises the participants-block path");
  assert.equal(
    withoutStandings.every((group) =>
      group.participantCoverageComplete
        ? group.teams > 0 && group.participantCards > 0
        : group.distinctMatchSides > 0,
    ),
    true,
    "a group without standings published participant cards that were not read",
  );
  // Phase labels published in place of a team name are counted, never matched.
  const placeholderTotal = national.groups.reduce((sum, group) => sum + group.placeholderSides, 0);
  assert.equal(
    placeholderTotal,
    national.totals.placeholderSides,
    "totals.placeholderSides does not match the per-group audit",
  );
  assert.ok(placeholderTotal > 0, "no captured group exercises the phase-label (placeholder side) shape");
  t.diagnostic(
    `NATIONAL_TARGET regions=${national.regions?.length ?? 0} committees=${national.committees.length} groups=${national.totals.groups} teams=${national.totals.teams} matches=${national.totals.matches} noStandingsGroups=${withoutStandings.length}`,
  );

  // Per-region row for the operators' table (counts only, no team names).
  for (const region of national.regions ?? []) {
    t.diagnostic(
      `REGION ${region.region} committees=${region.committees} withCa5=${region.committeesWithGroups} groups=${region.groups}/${region.groupsFetched} teams=${region.teams} matches=${region.matches}`,
    );
  }

  // 7) Older runs stay exactly as measured: a partial season sample must keep
  //    saying so, and must never be read as "the source has nothing there".
  for (const report of reports) {
    if (report === national) continue;
    if (report.target.through !== "calendars") continue;
    const complete = report.totals.groupsFetched === report.totals.groups;
    t.diagnostic(
      `${complete ? "COMPLETE_RUN" : "SAMPLE_RUN"} season=${report.target.season} region=${report.target.region} groupsPublished=${report.totals.groups} groupsAudited=${report.totals.groupsFetched}${complete ? "" : " (partial: see gaps)"}`,
    );
    assert.ok(
      report.totals.groupsFetched <= report.totals.groups,
      `${report.target.season}/${report.target.region}: audited more groups than the source publishes`,
    );
    if (!complete) {
      assert.ok(
        report.gaps.some((gap) => gap.reason.startsWith("BLOCKED") || gap.reason.startsWith("NOT_FETCHED")),
        `${report.target.season}/${report.target.region}: partial coverage without a recorded reason`,
      );
    }
  }
});
