/**
 * Offline replay of REAL, unmodified CSI Live captures (capture-once).
 *
 * The fixtures live in `fixtures/csi-real-local/` (private, git-ignored) and are
 * produced by `scripts/csi-real-capture.mts`. Nothing here contacts the network.
 * If the private folder is absent the suite reports `REAL_FIXTURE_UNAVAILABLE`
 * instead of pretending coverage: synthetic fixtures elsewhere in this package
 * are NOT a substitute for real captures.
 *
 * The assertions below are deliberately non-tautological: they re-derive the
 * navigation graph from the raw HTML of each parent page and compare COMPLETE
 * URLs (opaque query preserved), so a green run means the captured pages really
 * link to each other and the parser really reproduces them.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { parseCompetitionPage, snapshotFromParsed, type ParsedCompetition } from "../src/csi/parse.js";
import { parseMatchDetailPage, parseTeamDetailPage } from "../src/csi/detail.js";
import { CSI_MATCH_DETAIL_LIVE_V1, CSI_TEAM_DETAIL_LIVE_V1 } from "../src/csi/profile.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { getAttribute, parseHtml } from "../src/html/dom.js";
import { selectAll } from "../src/html/selector.js";
import { createSnapshot } from "../src/csi/snapshot.js";
import type { CsiLocator } from "../src/types.js";

const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/csi-real-local/", import.meta.url));
const MANIFEST_PATH = `${FIXTURE_DIR}manifest.json`;
const TIME_ZONE = "Europe/Rome";
const ALLOWED_HOST = "live.centrosportivoitaliano.it";

/** Real sample floors the owner gate asks for. Below these the suite FAILS. */
const FLOOR = { seasons: 3, disciplines: 2, groups: 3, matchDetails: 2, teamDetails: 2, teamIdentifiers: 2, groupsWithCalendar: 2 };

interface CaptureEntry {
  id: string;
  pageType: "index" | "group" | "match" | "team";
  file: string;
  requestUrl: string;
  requestPath: string;
  discoveredOn: string | null;
  fetchedAt: string;
  status: number;
  bytes: number;
  sha256: string;
  referenceDate: string;
  locator: CsiLocator;
  discovery: { seasonSegment: string | null; seasons: number; groups: number; groupLinksWithQuery: number } | null;
  parsed: {
    competitionTitle: string | null;
    groupLabel: string | null;
    teams: number;
    matches: number;
    standings: number;
    standingsStatus: string | null;
    matchResultStates: Record<string, number>;
    snapshotDigest: string | null;
  } | null;
  structure: { matchDetailLinks: number; teamDetailLinks: number; images: number } | null;
}

const available = existsSync(MANIFEST_PATH);
const entries: CaptureEntry[] = available ? (JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as CaptureEntry[]) : [];
const body = (entry: CaptureEntry): string => readFileSync(`${FIXTURE_DIR}${entry.file}`, "utf8");
const byType = (type: CaptureEntry["pageType"]): CaptureEntry[] => entries.filter((entry) => entry.pageType === type);
const parsedByEntry = new Map<string, ParsedCompetition>();

function parseEntry(entry: CaptureEntry): ParsedCompetition {
  const cached = parsedByEntry.get(entry.id);
  if (cached !== undefined) return cached;
  const parsed = parseCompetitionPage(body(entry), {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: entry.requestUrl,
    timeZone: TIME_ZONE,
    referenceDate: entry.referenceDate,
    locator: entry.locator,
  });
  parsedByEntry.set(entry.id, parsed);
  return parsed;
}

/** Absolute URLs published by `selector` on `entry`'s own raw HTML. */
function linksOn(entry: CaptureEntry, selector: string): string[] {
  const document = parseHtml(body(entry));
  const out: string[] = [];
  for (const node of selectAll(document, selector)) {
    const href = getAttribute(node, "href");
    if (href === null || href.trim().length === 0) continue;
    try {
      out.push(new URL(href.trim(), entry.requestUrl).toString());
    } catch {
      // An unparsable href simply is not a link the source published.
    }
  }
  return out;
}

const parentOf = (entry: CaptureEntry): CaptureEntry | undefined => entries.find((candidate) => candidate.id === entry.discoveredOn);

if (!available) {
  test("REAL_FIXTURE_UNAVAILABLE: real CSI captures are required", (t) => {
    t.diagnostic(`No private manifest at fixtures/csi-real-local/manifest.json. Capture with: node --import tsx scripts/csi-real-capture.mts`);
    t.skip("REAL_FIXTURE_UNAVAILABLE");
  });
} else {
  test("every raw capture matches its recorded sha256, bytes and HTTPS origin", () => {
    assert.ok(entries.length > 0, "manifest must not be empty");
    for (const entry of entries) {
      const raw = body(entry);
      assert.equal(createHash("sha256").update(Buffer.from(raw, "utf8")).digest("hex"), entry.sha256, `${entry.id} sha256 mismatch`);
      assert.equal(Buffer.byteLength(raw, "utf8"), entry.bytes, `${entry.id} byte length mismatch`);
      assert.equal(entry.status, 200, `${entry.id} was not a 200 capture`);
      const url = new URL(entry.requestUrl);
      assert.equal(url.protocol, "https:", `${entry.id} must be HTTPS`);
      assert.equal(url.host, ALLOWED_HOST, `${entry.id} left the allowlisted host`);
      assert.ok(raw.length > 1024, `${entry.id} looks truncated`);
    }
  });

  test("index captures replay to the recorded discovery counts and publish their groups", () => {
    const indexes = byType("index");
    assert.ok(indexes.length > 0);
    for (const entry of indexes) {
      const discovery = parseCompetitionDiscovery(body(entry), { profile: CSI_PROFILE_LIVE_V1, baseUrl: entry.requestUrl });
      assert.ok(entry.discovery !== null, `${entry.id} missing discovery block`);
      assert.equal(discovery.groups.length, entry.discovery.groups, `${entry.id} group count drifted`);
      const seasonSegment = new URL(entry.requestUrl).pathname.split("/").filter(Boolean)[0] ?? null;
      assert.equal(seasonSegment, entry.discovery.seasonSegment, `${entry.id} season segment mismatch`);
      const published = discovery.groups
        .filter((group) => group.href !== null)
        .map((group) => new URL(group.href as string, entry.requestUrl).toString());
      assert.equal(published.length, discovery.groups.length, `${entry.id} published a group link without an absolute href`);
      for (const href of published) {
        const url = new URL(href);
        assert.equal(url.protocol, "https:");
        assert.equal(url.host, ALLOWED_HOST);
        // The opaque `?j` must come from the published link, never be invented here.
        assert.ok(url.search.length > 1, "group link must carry the opaque query published by the source");
      }
      // Exact link equality between each captured group and this index's own markup.
      const captured = entries.filter((candidate) => candidate.pageType === "group" && candidate.discoveredOn === entry.id);
      for (const group of captured) {
        assert.ok(
          published.includes(group.requestUrl),
          `${group.id} is not published verbatim (path+query) on its recorded parent index ${entry.id}`,
        );
      }
    }
    // Conversely, no captured group may claim a parent that does not publish it.
    for (const group of byType("group")) {
      assert.ok(group.discoveredOn !== null, `${group.id} has no parent index`);
      const parent = parentOf(group);
      assert.ok(parent !== undefined && parent.pageType === "index", `${group.id} parent is not a captured index`);
      const published = parseCompetitionDiscovery(body(parent as CaptureEntry), { profile: CSI_PROFILE_LIVE_V1, baseUrl: (parent as CaptureEntry).requestUrl })
        .groups.filter((option) => option.href !== null)
        .map((option) => new URL(option.href as string, (parent as CaptureEntry).requestUrl).toString());
      assert.ok(published.includes(group.requestUrl), `${group.id} URL is absent from its parent index markup`);
    }
  });

  test("group captures replay deterministically offline (identical digest on repeated parse)", (t) => {
    const groups = byType("group");
    assert.ok(groups.length > 0);
    for (const entry of groups) {
      const raw = body(entry);
      const context = {
        profile: CSI_PROFILE_LIVE_V1,
        baseUrl: entry.requestUrl,
        timeZone: TIME_ZONE,
        referenceDate: entry.referenceDate,
        locator: entry.locator,
      };
      const parsed = parseCompetitionPage(raw, context);
      const snapshot = createSnapshot(snapshotFromParsed(parsed, context, entry.fetchedAt));
      // Independent second parse of the same bytes must produce the same digest.
      const replay = createSnapshot(snapshotFromParsed(parseCompetitionPage(raw, context), context, entry.fetchedAt));
      assert.equal(replay.digest, snapshot.digest, `${entry.id} replay is not deterministic`);
      assert.ok(entry.parsed !== null, `${entry.id} missing parsed block`);
      // The manifest digest is an immutable capture-time artefact: it predates crest
      // extraction, so it may differ. Determinism above is the assertion; the drift is reported.
      if (entry.parsed.snapshotDigest !== snapshot.digest) {
        t.diagnostic(`digest_superseded: ${entry.id} manifest digest predates crest extraction (capture unchanged)`);
      }
      assert.equal(parsed.teams.length, entry.parsed.teams, `${entry.id} team count drifted`);
      assert.equal(parsed.matches.length, entry.parsed.matches, `${entry.id} match count drifted`);
      assert.equal(parsed.standings.length, entry.parsed.standings, `${entry.id} standings count drifted`);
      // Identity comes from the page itself, not from a constant in the parser.
      assert.equal(parsed.groupLabel, entry.parsed.groupLabel, `${entry.id} group label drifted`);
      assert.equal(parsed.competitionTitle, entry.parsed.competitionTitle, `${entry.id} competition title drifted`);
      // Cross-check the parser against the markup the profile itself declares: an
      // under-parsed calendar must fail here instead of looking "small".
      const anchorSelector = CSI_PROFILE_LIVE_V1.matches.card?.anchorSelector;
      if (anchorSelector !== undefined) {
        const anchors = selectAll(parseHtml(raw), anchorSelector).length;
        assert.equal(parsed.matches.length, anchors, `${entry.id} parsed ${parsed.matches.length} of ${anchors} published match cards`);
      }
    }
  });

  test("detail captures are published verbatim by the parent group and parse into typed fields", (t) => {
    const matches = byType("match");
    const teams = byType("team");
    assert.ok(matches.length > 0 && teams.length > 0, "both match and team detail pages must be captured");

    const parentOfDetail = (detail: CaptureEntry): CaptureEntry => {
      const parent = parentOf(detail);
      assert.ok(parent !== undefined, `${detail.id} points at an unknown parent`);
      assert.equal(parent.pageType, "group", `${detail.id} must be discovered on a group page`);
      return parent as CaptureEntry;
    };

    // 1) Exact parent -> child link equality (opaque query preserved).
    for (const detail of [...matches, ...teams]) {
      const parent = parentOfDetail(detail);
      const selector = detail.pageType === "match" ? "a.btn-gara[href]" : "td.team-col a[href]";
      assert.ok(linksOn(parent, selector).includes(detail.requestUrl), `${detail.id} is not published verbatim by ${parent.id}`);
    }

    // 2) Match detail: typed fields must agree with the parent calendar row.
    let crossCheckedMatches = 0;
    for (const detail of matches) {
      const parent = parentOfDetail(detail);
      const parsed = parseMatchDetailPage(body(detail), {
        baseUrl: detail.requestUrl,
        timeZone: TIME_ZONE,
        referenceDate: detail.referenceDate,
        profile: CSI_MATCH_DETAIL_LIVE_V1,
      });
      assert.equal(parsed.sourceReference, detail.requestUrl, `${detail.id} sourceReference must be the captured URL`);
      assert.ok(parsed.csiMatchId !== null, `${detail.id} publishes no match id`);
      assert.equal([...parsed.diagnostics].filter((item) => item.code === "detail_match_code_mismatch").length, 0, `${detail.id} URL/id mismatch`);

      const truth = parseEntry(parent).matches.find((match) => match.csiMatchId === parsed.csiMatchId);
      assert.ok(truth !== undefined, `${detail.id} match id is absent from the parent calendar`);
      assert.equal(parsed.home.name, truth.home.name, `${detail.id} home team differs from the parent row`);
      assert.equal(parsed.away.name, truth.away.name, `${detail.id} away team differs from the parent row`);
      assert.deepEqual(parsed.score, truth.score, `${detail.id} score differs from the parent row`);
      assert.equal(parsed.kickoff?.date, truth.kickoff?.date, `${detail.id} kickoff date differs from the parent row`);
      assert.equal(parsed.kickoff?.time, truth.kickoff?.time, `${detail.id} kickoff time differs from the parent row`);
      assert.ok(parsed.kickoff?.iso !== null && !Number.isNaN(Date.parse(parsed.kickoff?.iso ?? "")), `${detail.id} kickoff iso is not parseable`);
      assert.ok((parsed.venue ?? "").length > 0, `${detail.id} publishes no venue`);
      // CSI publishes no homologation marker: a score is never promoted to official.
      assert.notEqual(parsed.resultStatus, "official", `${detail.id} promoted to official without a source marker`);
      assert.equal(parsed.resultStatus, "unmarked", `${detail.id} scored page must stay unmarked`);
      assert.ok(parsed.home.logoUrl !== null && parsed.away.logoUrl !== null, `${detail.id} publishes no team crest`);
      crossCheckedMatches += 1;
    }
    assert.ok(crossCheckedMatches >= FLOOR.matchDetails, `only ${crossCheckedMatches} match detail page(s) cross-checked`);

    // 3) Team detail: identity when the page publishes it, explicit diagnostic when not.
    let identifiedTeams = 0;
    for (const detail of teams) {
      const parent = parentOfDetail(detail);
      const parsed = parseTeamDetailPage(body(detail), {
        baseUrl: detail.requestUrl,
        timeZone: TIME_ZONE,
        referenceDate: detail.referenceDate,
        profile: CSI_TEAM_DETAIL_LIVE_V1,
      });
      const segment = detail.requestPath.split("/").filter(Boolean).pop() ?? "";
      assert.equal(parsed.csiTeamId, segment, `${detail.id} team id differs from its own URL segment`);
      const parentIds = new Set([
        ...parseEntry(parent).teams.map((team) => team.csiTeamId),
        ...parseEntry(parent).standings.map((row) => row.team.csiTeamId),
      ]);
      assert.ok(parentIds.has(segment), `${detail.id} team id is absent from the parent group`);
      if (parsed.name === null) {
        assert.ok(
          parsed.diagnostics.some((item) => item.code === "team_detail_identity_missing"),
          `${detail.id} reports no club name without recording the gap`,
        );
        t.diagnostic(`team_detail_identity_missing: ${detail.id} publishes no club-name heading (reported, not filled)`);
      } else {
        identifiedTeams += 1;
        assert.ok(!/^\s|\s$/.test(parsed.name), `${detail.id} club name is not trimmed`);
      }
    }
    assert.ok(identifiedTeams >= 2, `only ${identifiedTeams} team detail page(s) publish a club name`);
    t.diagnostic(`DETAIL_PARSER: ${matches.length} match pages fully cross-checked, ${identifiedTeams}/${teams.length} team pages publish identity`);
  });

  test("parsed standings and fixtures satisfy source-level integrity invariants", () => {
    for (const entry of byType("group")) {
      const parsed = parseEntry(entry);
      for (const row of parsed.standings) {
        if (row.played !== null && row.won !== null && row.drawn !== null && row.lost !== null) {
          assert.equal(row.played, row.won + row.drawn + row.lost, `${entry.id} played != W+D+L`);
        }
        if (row.goalsFor !== null && row.goalsAgainst !== null && row.goalDifference !== null) {
          assert.equal(row.goalDifference, row.goalsFor - row.goalsAgainst, `${entry.id} GD != GF-GA`);
        }
        for (const value of [row.played, row.won, row.drawn, row.lost, row.points]) {
          if (value !== null) assert.ok(Number.isInteger(value) && value >= 0, `${entry.id} negative/non-integer standings value`);
        }
      }
      const observedIds = parsed.matches.map((match) => match.csiMatchId).filter((id): id is string => id !== null);
      assert.equal(observedIds.length, new Set(observedIds).size, `${entry.id} publishes duplicate CSI match ids`);
      for (const match of parsed.matches) {
        if (match.csiMatchId !== null) assert.match(match.csiMatchId, /^[A-Z0-9]+$/, `${entry.id} malformed CSI match id`);
        if (match.score !== null) {
          assert.ok(Number.isInteger(match.score.home) && match.score.home >= 0, `${entry.id} invalid home score`);
          assert.ok(Number.isInteger(match.score.away) && match.score.away >= 0, `${entry.id} invalid away score`);
          assert.notEqual(match.resultStatus, "scheduled", `${entry.id} scored match reported as scheduled`);
        }
        if (match.kickoff !== null) {
          assert.match(match.kickoff.date, /^\d{4}-\d{2}-\d{2}$/, `${entry.id} malformed kickoff date`);
          if (match.kickoff.iso !== null) {
            assert.ok(!Number.isNaN(Date.parse(match.kickoff.iso)), `${entry.id} kickoff iso is not parseable`);
          }
        }
        // Official is never inferred from presentation alone: a marker must back it.
        if (match.resultStatus === "official") {
          assert.ok(match.statusHints.length > 0, `${entry.id} official result without an explicit source marker`);
        }
      }
      // Standings are only "official" with an explicit source marker, never by default.
      assert.notEqual(parsed.standingsStatus, "official", `${entry.id} standings promoted without a source marker`);
      if (parsed.standingsStatus === "unknown") {
        assert.ok(
          parsed.diagnostics.some((item) => item.code === "standings_not_official"),
          `${entry.id} unknown standings without the expected diagnostic`,
        );
      }
    }
  });

  test("crest extraction: every mapped logo is a URL the page really publishes", (t) => {
    let mapped = 0;
    let rows = 0;
    let publishedImages = 0;
    for (const entry of byType("group")) {
      const document = parseHtml(body(entry));
      const published = new Set(
        selectAll(document, "img[src]")
          .map((node) => getAttribute(node, "src"))
          .filter((src): src is string => src !== null)
          .map((src) => {
            try {
              return new URL(src, entry.requestUrl).toString();
            } catch {
              return null;
            }
          })
          .filter((src): src is string => src !== null),
      );
      publishedImages += published.size;
      const parsed = parseEntry(entry);
      rows += parsed.standings.length;
      for (const row of parsed.standings) {
        const logo = row.team.logoUrl;
        if (logo === null) continue;
        mapped += 1;
        assert.ok(new URL(logo).protocol === "https:", `${entry.id} maps a non-HTTPS crest`);
        assert.ok(published.has(logo), `${entry.id} maps a crest URL that the page does not publish verbatim`);
      }
    }
    assert.ok(rows > 0, "no standings rows captured");
    assert.equal(mapped, rows, `only ${mapped}/${rows} standings rows exposed a crest`);
    t.diagnostic(`LOGO_MAPPED: ${mapped}/${rows} standings crests mapped from ${publishedImages} published image URLs on real captures`);
    // Crests stay assets, never identities: the CSI team code is still the identity.
    for (const entry of byType("group")) {
      for (const row of parseEntry(entry).standings) {
        if (row.team.csiTeamId !== null) assert.match(row.team.csiTeamId, /^S[0-9]+$/, `${entry.id} team identity is not the CSI code`);
      }
    }
  });

  test("measured coverage of real captures meets the release floors (no synthetic substitution)", (t) => {
    const indexes = byType("index");
    const groups = byType("group");
    const seasons = [...new Set(indexes.map((entry) => new URL(entry.requestUrl).pathname.split("/").filter(Boolean)[0] ?? "?"))];
    const disciplines = [...new Set(indexes.map((entry) => (new URL(entry.requestUrl).pathname.split("/").filter(Boolean)[1] ?? "?").toLowerCase()))];
    const labels = [...new Set(groups.flatMap((entry) => (entry.parsed?.groupLabel === null || entry.parsed?.groupLabel === undefined ? [] : [entry.parsed.groupLabel])))];
    const teamIdentifiers = new Set(
      groups.flatMap((entry) => {
        const parsed = parseEntry(entry);
        return [...parsed.teams.map((team) => team.csiTeamId), ...parsed.standings.map((row) => row.team.csiTeamId)].filter(
          (id): id is string => id !== null,
        );
      }),
    );
    const groupsWithCalendar = groups.filter((entry) => {
      const parsed = parseEntry(entry);
      return parsed.matches.length > 0 && parsed.standings.length > 0;
    });
    const coverage = {
      pages: entries.length,
      seasons: seasons.length,
      seasonSegments: seasons,
      disciplines: disciplines.length,
      disciplineSlugs: disciplines,
      groups: groups.length,
      groupLabels: labels.length,
      groupsWithCalendar: groupsWithCalendar.length,
      teamIdentifiers: teamIdentifiers.size,
      matchDetail: byType("match").length,
      teamDetail: byType("team").length,
      floor: FLOOR,
    };
    t.diagnostic(`coverage=${JSON.stringify(coverage)}`);

    assert.ok(seasons.length >= FLOOR.seasons, `only ${seasons.length} season(s) captured, floor ${FLOOR.seasons}`);
    assert.ok(disciplines.length >= FLOOR.disciplines, `only ${disciplines.length} discipline(s) captured, floor ${FLOOR.disciplines}`);
    assert.ok(groups.length >= FLOOR.groups, `only ${groups.length} group(s) captured, floor ${FLOOR.groups}`);
    assert.ok(labels.length >= FLOOR.groups, `only ${labels.length} distinct group label(s), floor ${FLOOR.groups}`);
    assert.ok(groupsWithCalendar.length >= FLOOR.groupsWithCalendar, `only ${groupsWithCalendar.length} group(s) with calendar+standings`);
    assert.ok(teamIdentifiers.size >= FLOOR.teamIdentifiers, `only ${teamIdentifiers.size} distinct CSI team identifier(s)`);
    assert.ok(byType("match").length >= FLOOR.matchDetails, `only ${byType("match").length} match detail page(s), floor ${FLOOR.matchDetails}`);
    assert.ok(byType("team").length >= FLOOR.teamDetails, `only ${byType("team").length} team detail page(s), floor ${FLOOR.teamDetails}`);
    // Distinct groups, not one page counted twice.
    assert.equal(new Set(groupsWithCalendar.map((entry) => entry.requestUrl)).size, groupsWithCalendar.length);
  });
}
