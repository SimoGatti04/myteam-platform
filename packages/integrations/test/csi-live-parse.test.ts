import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { diffSnapshots } from "../src/csi/diff.js";
import { parseCompetitionPage, snapshotFromParsed, type ParseContext } from "../src/csi/parse.js";
import { CSI_PROFILE_LIVE_V1, type CsiExtractionProfile } from "../src/csi/profile.js";
import { createSnapshot } from "../src/csi/snapshot.js";
import type { CsiLocator } from "../src/types.js";
import { fixture } from "./helpers.js";

/** URL of the fixture page: the group token is what identifies the group. */
const GROUP_URL =
  "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQ";

function liveLocator(overrides: Partial<CsiLocator> = {}): CsiLocator {
  return {
    sourceId: "csi-live",
    seasonLabel: "2026/27",
    seasonSegment: "26",
    regionSlug: "Lombardia",
    committeeSlug: "Bergamo",
    disciplineSlug: "Calcio-a-5",
    competitionSegment: "C203",
    groupLabel: null,
    url: GROUP_URL,
    ...overrides,
  };
}

function liveContext(
  overrides: Partial<ParseContext> & { profile?: CsiExtractionProfile } = {},
): ParseContext {
  return {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: GROUP_URL,
    timeZone: "Europe/Rome",
    referenceDate: "2026-11-01",
    locator: liveLocator(),
    ...overrides,
  };
}

const html = () => fixture("csi-live/group-page.html");

test("live profile: standings are read by column label, not by table position", () => {
  const parsed = parseCompetitionPage(html(), liveContext());

  // The page publishes a scorers table too: a positional parser would read players.
  assert.equal(parsed.standings.length, 4);
  const alfa = parsed.standings[0];
  assert.ok(alfa);
  assert.equal(alfa.team.name, "Squadra Alfa");
  assert.equal(alfa.team.csiTeamId, "S101");
  assert.equal(alfa.position, 1);
  assert.equal(alfa.points, 9);
  assert.equal(alfa.played, 4);
  assert.equal(alfa.won, 3);
  assert.equal(alfa.drawn, 0);
  assert.equal(alfa.lost, 1);
  assert.equal(alfa.goalsFor, 12);
  assert.equal(alfa.goalsAgainst, 5);
  assert.equal(alfa.goalDifference, 7);
  assert.equal(alfa.provisionalMarker, undefined);
});

test("live profile: a provisional points cell is flagged without changing the value", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  const charlie = parsed.standings.find((row) => row.team.name === "Squadra Charlie");
  assert.ok(charlie);
  assert.equal(charlie.points, 4);
  assert.equal(charlie.provisionalMarker, true);
});

test("live profile: standings are never reported as official", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  assert.equal(parsed.standingsStatus, "unknown");
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "standings_not_official"));
});

test("live profile: committee and group label are derived from the page and its URL", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  assert.equal(parsed.committee, "Lombardia / CSI Bergamo");
  assert.equal(parsed.groupLabel, "CAC / Dilettanti A 5 Gruppo C / Girone A");
});

test("live profile: an unrecognised group URL keeps the configured label and reports it", () => {
  const parsed = parseCompetitionPage(
    html(),
    liveContext({ baseUrl: `${GROUP_URL}-unknown`, locator: liveLocator({ url: `${GROUP_URL}-unknown`, groupLabel: null }) }),
  );
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "group_label_unresolved"));
  assert.equal(parsed.groupLabel, null);
});

test("live profile: calendar cards yield matchday, phase, kickoff, venue and match id", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  assert.equal(parsed.matches.length, 4);
  const first = parsed.matches[0];
  assert.ok(first);
  assert.equal(first.csiMatchId, "P2026001AA0101");
  assert.equal(first.idConfidence, "observed");
  assert.equal(first.matchday, 1);
  assert.equal(first.phase, "andata");
  assert.equal(first.kickoff?.date, "2026-09-30");
  assert.equal(first.kickoff?.time, "20:00");
  assert.equal(first.kickoff?.iso, "2026-09-30T20:00:00+02:00");
  // The venue attribute carries the match id in parentheses: it is not part of the venue.
  assert.equal(first.venue, "Campo Comunale Via Uno, 1 Citta");
  assert.deepEqual(first.score, { home: 3, away: 2 });
  assert.equal(first.home.name, "Squadra Alfa");
  assert.equal(first.away.name, "Squadra Bravo");
});

test("live profile: provisional, unmarked and unplayed results stay distinct", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  const [officialLooking, provisional, future, pastWithoutScore] = parsed.matches;
  assert.ok(officialLooking && provisional && future && pastWithoutScore);

  // A score with no marker is not promoted to official, and not called unofficial either.
  assert.equal(officialLooking.resultStatus, "unmarked");
  assert.deepEqual(officialLooking.score, { home: 3, away: 2 });
  assert.ok(officialLooking.statusHints.includes("unmarked-score"));

  // The source marks provisional results with its danger class.
  assert.equal(provisional.resultStatus, "provisional");
  assert.ok(provisional.statusHints.includes("marked:provisional"));

  // No score, future date => scheduled. No score, past date => unknown, never "played 0-0".
  assert.equal(future.resultStatus, "scheduled");
  assert.equal(future.score, null);
  assert.equal(pastWithoutScore.resultStatus, "unknown");
  assert.equal(pastWithoutScore.score, null);
});

test("live profile: team identifiers come from the standings, including the gap for a missing one", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  const withId = parsed.matches[0];
  assert.ok(withId);
  assert.equal(withId.home.csiTeamId, "S101");
  assert.equal(withId.home.idSource, "derived");

  // "Ospite Esterno" has no link in the standings: the identifier stays null.
  const withoutId = parsed.matches[1];
  assert.ok(withoutId);
  assert.equal(withoutId.away.csiTeamId, null);
  assert.equal(withoutId.away.idSource, undefined);

  const missing = parsed.diagnostics.filter((entry) => entry.code === "team_identifier_missing");
  assert.equal(missing.length, 1, "one aggregated warning per page");
  assert.match(missing[0]?.value ?? "", /Ospite Esterno/);
});

test("live profile: the team list is derived from the standings and crests are kept as HTTPS assets only", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  assert.equal(parsed.teams.length, 4);
  const withCrest = parsed.teams.filter((team) => team.logoUrl !== null);
  assert.equal(withCrest.length, 4, "every standings row publishes a crest");
  for (const team of withCrest) {
    assert.equal(new URL(team.logoUrl as string).protocol, "https:", "crest must be an HTTPS asset");
    // A crest URL is an asset, never the team identity.
    if (team.csiTeamId !== null) assert.match(team.csiTeamId, /^S[0-9]+$/, "identity stays the CSI team code");
    assert.ok((team.identifiers ?? []).every((identifier) => identifier.namespace !== "crest-file"));
  }
  // The row without a team link keeps a null identity: a crest alone invents nothing.
  assert.ok(withCrest.some((team) => team.csiTeamId === null), "a crest must not create an identity");
});

test("live profile: a partial calendar is reported instead of being assumed complete", () => {
  const parsed = parseCompetitionPage(html(), liveContext());
  const incomplete = parsed.diagnostics.find((entry) => entry.code === "calendar_incomplete");
  assert.ok(incomplete);
  assert.equal(incomplete.value, "2/8");
});

test("live profile: standings selection ignores a table that only shares the team column", () => {
  const original = html();
  const standingsStart = original.indexOf('<div class="table-sticky">');
  const standingsEnd = original.indexOf("</div>\n    </div>\n  </div>", standingsStart);
  const standingsBlock = original.slice(standingsStart, standingsEnd);
  const scorersStart = original.indexOf('<table class="table table-hover table-sm">\n        <thead>\n          <tr>');
  const scorersEnd = original.indexOf("</table>", scorersStart) + "</table>".length;

  // Move the scorers table in front of the standings table.
  const swapped =
    original.slice(0, standingsStart) +
    original.slice(scorersStart, scorersEnd) +
    original.slice(standingsEnd, scorersStart) +
    standingsBlock +
    original.slice(scorersEnd);

  const parsed = parseCompetitionPage(swapped, liveContext());
  assert.equal(parsed.standings.length, 4);
  assert.equal(parsed.standings[0]?.team.name, "Squadra Alfa");
  assert.equal(parsed.diagnostics.some((entry) => entry.code === "standings_absent"), false);
});

test("live profile: malformed cards are skipped with a diagnostic, not guessed", () => {
  const broken = html().replace(
    '<span class="nome-squadra">Squadra Bravo</span>',
    '<span class="nome-squadra"> </span>',
  );
  const parsed = parseCompetitionPage(broken, liveContext());
  assert.equal(parsed.matches.length, 3);
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "match_row_incomplete"));
});

test("live profile: a non-numeric score is reported and never coerced", () => {
  const broken = html().replace("<span class='text-secondary-400'>2</span>", "<span class='text-secondary-400'>n.d.</span>");
  const parsed = parseCompetitionPage(broken, liveContext());
  const first = parsed.matches[0];
  assert.ok(first);
  assert.equal(first.score, null);
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "match_score_unparsed"));
});

test("live profile: homonymous teams are never resolved to one identifier", () => {
  const doubled = html().replace(
    "<span>Squadra Charlie</span></a><td class='stats-cell border-end'><b><span class='text-danger'>4</span></b>",
    "<span>Squadra Bravo</span></a><td class='stats-cell border-end'><b><span class='text-danger'>4</span></b>",
  );
  const parsed = parseCompetitionPage(doubled, liveContext());
  // Two different rows claim the same name: the lookup drops the ambiguous key.
  const charlieMatch = parsed.matches.find((match) => match.home.name === "Squadra Charlie");
  assert.ok(charlieMatch);
  assert.equal(charlieMatch.home.csiTeamId, null);
});

test("live profile: parsing the same page twice produces the same snapshot digest", () => {
  const context = liveContext();
  const first = createSnapshot(snapshotFromParsed(parseCompetitionPage(html(), context), context, "2026-11-01T10:00:00.000Z"));
  const second = createSnapshot(snapshotFromParsed(parseCompetitionPage(html(), context), context, "2026-11-02T22:30:00.000Z"));
  assert.equal(first.digest, second.digest);
  assert.equal(diffSnapshots(first, second).identical, true);
});

test("live profile: official marker turns a provisional result into a promoted change", () => {
  const context = liveContext();
  const before = createSnapshot(snapshotFromParsed(parseCompetitionPage(html(), context), context, "2026-11-01T10:00:00.000Z"));

  const homologated = html().replace(
    "<span><span class='text-danger'>1</span></span>\n          <span><span class='text-danger'>1</span></span>",
    "<span><span class='is-official'>1</span></span>\n          <span><span class='is-official'>1</span></span>",
  );
  const promotingProfile: CsiExtractionProfile = {
    ...CSI_PROFILE_LIVE_V1,
    matches: { ...CSI_PROFILE_LIVE_V1.matches, officialClassPattern: "^is-official$" },
  };
  const after = createSnapshot(
    snapshotFromParsed(parseCompetitionPage(homologated, liveContext({ profile: promotingProfile })), context, "2026-11-02T10:00:00.000Z"),
  );

  assert.equal(after.matches.find((match) => match.csiMatchId === "P2026001AA0102")?.resultStatus, "official");
  const diff = diffSnapshots(before, after);
  assert.equal(diff.matchUpdated.length, 1);
  assert.deepEqual(diff.matchUpdated[0]?.changes, ["status-promoted"]);
});

test("live profile: a rescheduled match keeps its identity", () => {
  const context = liveContext();
  const before = createSnapshot(snapshotFromParsed(parseCompetitionPage(html(), context), context, "2026-11-01T10:00:00.000Z"));
  const moved = html().replace(
    "<span>12/02/27</span>\n          <span class=\"\">20:00</span>",
    "<span>19/02/27</span>\n          <span class=\"\">18:30</span>",
  );
  const after = createSnapshot(snapshotFromParsed(parseCompetitionPage(moved, context), context, "2026-11-02T10:00:00.000Z"));

  assert.equal(after.matches.length, before.matches.length);
  const diff = diffSnapshots(before, after);
  assert.deepEqual(diff.matchAdded, []);
  assert.deepEqual(diff.matchRemoved, []);
  assert.deepEqual(diff.matchUpdated[0]?.changes, ["rescheduled"]);
});

test("live profile: discovery offers seasons and groups, and identifies the current one", () => {
  const discovery = parseCompetitionDiscovery(html(), { profile: CSI_PROFILE_LIVE_V1, baseUrl: GROUP_URL });
  assert.deepEqual(
    discovery.seasons.map((season) => [season.label, season.segment]),
    [
      ["2026/27", "26"],
      ["2025/26", "25"],
    ],
  );
  assert.equal(discovery.groups.length, 3);
  const current = discovery.groups.filter((group) => group.href === GROUP_URL);
  assert.equal(current.length, 1);
  assert.equal(current[0]?.category, "CAC / Dilettanti A 5 Gruppo C");
  assert.equal(current[0]?.label, "Girone A");
  assert.equal(current[0]?.token, "RklYVFVSRUdST1VQ");
  // Two groups share the same competition segment: only the token tells them apart.
  const sameSegment = discovery.groups.filter((group) => group.href.includes("C203"));
  assert.equal(sameSegment.length, 2);
  assert.notEqual(sameSegment[0]?.href, sameSegment[1]?.href);
});

test("live profile: an index page without tables or calendar degrades with diagnostics", () => {
  const parsed = parseCompetitionPage(fixture("csi-live/season-index.html"), liveContext({ baseUrl: `${GROUP_URL}` }));
  assert.equal(parsed.standings.length, 0);
  assert.equal(parsed.standingsStatus, "absent");
  assert.equal(parsed.matches.length, 0);
  assert.equal(parsed.teams.length, 0);
  const codes = parsed.diagnostics.map((entry) => entry.code);
  for (const code of ["standings_absent", "matches_absent", "teams_absent"]) {
    assert.ok(codes.includes(code), `missing diagnostic ${code}`);
  }
});

test("live profile: same-class page widgets are not imported as calendar matches", () => {
  const original = html();
  const firstCard = original.indexOf('<div class="row-card">');
  const firstCardEnd = original.indexOf("</div>\n  </div>", firstCard) + "</div>\n  </div>".length;
  const card = original.slice(firstCard, firstCardEnd);
  // Move a copy of a calendar card above the first matchday heading, as the
  // "next match" widget on an index page would appear.
  const withWidget = original.slice(0, firstCard).replace('<div>\n  <div class="label-giornata">', `${card}\n<div>\n  <div class="label-giornata">`) + original.slice(firstCard);

  const parsed = parseCompetitionPage(withWidget, liveContext());
  assert.equal(parsed.matches.length, 4, "the widget copy is not a calendar entry");
  const ignored = parsed.diagnostics.find((entry) => entry.code === "match_cards_outside_calendar");
  assert.ok(ignored);
  assert.equal(ignored.value, "1");
});

test("live profile: the profile carries no competition, group or club identifier", () => {
  const serialised = JSON.stringify(CSI_PROFILE_LIVE_V1).toLowerCase();
  for (const forbidden of ["c203", "c208", "mapi", "bergamo", "s439", "2026203"]) {
    assert.equal(serialised.includes(forbidden), false, `profile must not embed ${forbidden}`);
  }
  assert.equal(CSI_PROFILE_LIVE_V1.verifiedAgainstLiveSource, true);
});

test("the documented colour convention is opt-in, never inferred", () => {
  // Default: the markup says nothing, so the result stays unmarked.
  const strict = parseCompetitionPage(html(), liveContext());
  assert.equal(strict.matches[0]?.resultStatus, "unmarked");
  assert.ok(!(strict.matches[0]?.statusHints ?? []).includes("doc:faq-colour-convention"));

  // Opt-in, per profile: the operator's FAQ states "nero se omologato".
  const trusting: CsiExtractionProfile = {
    ...CSI_PROFILE_LIVE_V1,
    matches: { ...CSI_PROFILE_LIVE_V1.matches, trustColourConventionForUnmarked: true },
  };
  const interpreted = parseCompetitionPage(html(), liveContext({ profile: trusting }));
  assert.equal(interpreted.matches[0]?.resultStatus, "official");
  assert.ok(interpreted.matches[0]?.statusHints.includes("doc:faq-colour-convention"));
});

const participantsPage = `
<html><body>
  <div class="hero-campionato"><h6>Lombardia / CSI Bergamo</h6></div>
  <aside class="sidebar">
    <h6 class="card-title">Squadre iscritte</h6>
    <ul class="list-group">
      <li class="list-group-item">
        <span class="logo-squadra-32"><img src="https://static.centrosportivoitaliano.it/logo/alfa.png" alt=""></span>
        <a class="link-s-to-p" href="/26/Squadra/1/"><b>Polisportiva  Alfa</b></a>
      </li>
      <li class="list-group-item">
        <span class="logo-squadra-32"><img src="/logo/beta.png" alt=""></span>
        <a class="link-s-to-p" href="/26/Squadra/2/"><b>Beta Calcio a 5</b></a>
      </li>
      <li class="list-group-item"><a class="link-s-to-p" href="/26/Squadra/3/"><b></b></a></li>
    </ul>
  </aside>
</body></html>`;

test("live profile: a competition without standings publishes its squads in a participant block", () => {
  const parsed = parseCompetitionPage(participantsPage, liveContext());

  // Final phases and youth cups publish no table at all: the squads are still
  // real published data, so they are read instead of reporting "no teams".
  assert.equal(parsed.standingsStatus, "absent");
  assert.deepEqual(
    parsed.teams.map((team) => team.name),
    ["Polisportiva Alfa", "Beta Calcio a 5"],
  );
  assert.equal(parsed.teams[0]?.logoUrl, "https://static.centrosportivoitaliano.it/logo/alfa.png");
  assert.equal(parsed.teams[1]?.logoUrl, "https://live.centrosportivoitaliano.it/logo/beta.png");
  // No CSI code is invented from the link or the name.
  assert.equal(parsed.teams.every((team) => team.csiTeamId === null), true);
  const used = parsed.diagnostics.find((entry) => entry.code === "participants_block_used");
  assert.ok(used);
  assert.equal(used.value, "2");
  assert.equal(
    parsed.diagnostics.some((entry) => entry.code === "participant_row_without_name"),
    true,
  );
  assert.equal(parsed.matches.length, 0);
});

test("live profile: an absent participant block stays absent, it is never filled in", () => {
  const parsed = parseCompetitionPage("<html><body><div class=\"hero-campionato\"><h6>CSI X</h6></div></body></html>", liveContext());

  assert.deepEqual(parsed.teams, []);
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "participants_block_missing"));
  assert.ok(parsed.diagnostics.some((entry) => entry.code === "teams_absent"));
});
