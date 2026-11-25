import assert from "node:assert/strict";
import { test } from "node:test";
import { isSafeCsiCrestUrl, isUsableCsiCrestUrl, mapCsiSnapshotToCore } from "../src/csi/core-mapping.js";
import { csiGroupKey } from "../src/csi/selection.js";
import { snapshotFromFixture, testLocator } from "./helpers.js";

const snapshot = () => snapshotFromFixture("competition-sample.html", "2025-10-01T08:00:00.000Z");
const bindings = () => ({
  season: { id: "11111111-1111-4111-8111-111111111111", seasonSegment: "25" },
  competition: { id: "22222222-2222-4222-8222-222222222222", competitionSegment: "C203", groupKey: csiGroupKey(testLocator().url), expectedStandingsRows: 8 },
  ourTeam: { namespace: "team-slug" as const, value: "S101", confidence: "observed" as const },
});

test("partial fixture remains review while preserving source statuses and provenance", () => {
  const result = mapCsiSnapshotToCore(snapshot(), bindings());
  assert.equal(result.status, "review");
  assert.ok(result.diagnostics.some((item) => item.code === "calendar_incomplete" && item.severity === "warning"));
  assert.equal(result.snapshot?.sourceReference, testLocator().url);
  assert.equal(result.snapshot?.observedAt, "2025-10-01T08:00:00.000Z");
  assert.equal(result.snapshot?.parserVersion, "csi-live-table@0.1.0-unverified");
  assert.equal(result.snapshot?.seasonId, bindings().season.id);
  assert.equal(result.snapshot?.competitionId, bindings().competition.id);
  assert.equal(result.snapshot?.teams.length, 8);
  assert.equal(result.snapshot?.standings?.rows.length, 8);
  assert.equal(result.snapshot?.standings?.rows.filter((row) => row.isOurTeam).length, 1);
  assert.ok(result.snapshot?.matches.length);
  assert.ok(result.snapshot?.matches.every((match) => match.externalId.startsWith("csi-match:") && match.opponentExternalId.startsWith("team-slug:")));
  assert.ok(result.snapshot?.matches.every((match) => match.calendarStatus === "unmarked"));
  assert.ok(result.snapshot?.matches.some((match) => match.result?.status === "provisional"));
});

test("coherent calendar with unmarked authority maps without promoting source status", () => {
  const data = snapshot();
  const teamIds = new Set(["S101", "S102"]);
  data.teams = data.teams.filter((team) => team.csiTeamId !== null && teamIds.has(team.csiTeamId));
  data.matches = data.matches.filter((match) => match.csiMatchId === "P2025101AA0101");
  data.standings = data.standings.filter((row) => row.team.csiTeamId !== null && teamIds.has(row.team.csiTeamId));
  data.warnings = [];
  const coherentBindings = bindings();
  coherentBindings.competition = { ...coherentBindings.competition, expectedStandingsRows: 2 };
  const result = mapCsiSnapshotToCore(data, coherentBindings);
  assert.equal(result.status, "mapped");
  assert.equal(result.snapshot?.teams.length, 2);
  assert.equal(result.snapshot?.matches.length, 1);
  assert.equal(result.snapshot?.standings?.rows.length, 2);
  assert.ok(result.snapshot?.matches.every((match) => match.calendarStatus === "unmarked"));
  assert.equal(result.snapshot?.matches[0]?.result?.status, "provisional");
  assert.ok(result.diagnostics.some((item) => item.code === "calendar_authority_unmarked" && item.severity === "info"));
  assert.ok(result.diagnostics.some((item) => item.code === "match_result_not_official" && item.severity === "info"));
  assert.equal(result.snapshot?.matches.some((match) => match.calendarStatus === "official"), false);
});

test("official result requires an explicit direct marker; parser label alone is downgraded", () => {
  const data = snapshot();
  const target = data.matches.find((match) => match.score !== null)!;
  target.resultStatus = "official";
  target.statusHints = ["row:gara", "score:risultato"];
  let result = mapCsiSnapshotToCore(data, bindings());
  assert.equal(result.status, "review");
  assert.equal(result.snapshot?.matches.find((match) => match.externalId === `csi-match:${target.csiMatchId}`)?.result?.status, "unmarked");

  target.statusHints.push("score:omologato");
  result = mapCsiSnapshotToCore(data, bindings());
  assert.equal(result.snapshot?.matches.find((match) => match.externalId === `csi-match:${target.csiMatchId}`)?.result?.status, "official");
});

test("rejects missing or conflicting team identity and incomplete standings", () => {
  const missingId = snapshot();
  const missingTeam = missingId.teams[0]!;
  missingId.teams[0] = {
    ...missingTeam,
    csiTeamId: null,
    identifiers: (missingTeam.identifiers ?? []).filter((id) => id.namespace !== "team-slug"),
  };
  assert.equal(mapCsiSnapshotToCore(missingId, bindings()).status, "rejected");

  const conflict = snapshot();
  const conflictingTeam = conflict.teams[0]!;
  conflict.teams[0] = {
    ...conflictingTeam,
    identifiers: [
      ...(conflictingTeam.identifiers ?? []),
      { namespace: "team-slug", value: "S999", confidence: "observed", source: "team-link" },
    ],
  };
  assert.equal(mapCsiSnapshotToCore(conflict, bindings()).status, "rejected");

  const incomplete = snapshot();
  incomplete.standings.pop();
  assert.equal(mapCsiSnapshotToCore(incomplete, bindings()).status, "rejected");
});

test("rejects mismatched admin season/competition binding", () => {
  const target = bindings();
  target.season.seasonSegment = "24";
  assert.equal(mapCsiSnapshotToCore(snapshot(), target).status, "rejected");
});


test("maps source-marked unscored fixture games without a kickoff as to_be_scheduled", () => {
  const data = snapshot();
  const match = data.matches.find((item) => item.home.csiTeamId === "S101" || item.away.csiTeamId === "S101");
  assert.ok(match);
  match.score = null;
  match.resultStatus = "scheduled";
  match.kickoff = null;
  const result = mapCsiSnapshotToCore(data, bindings());
  assert.notEqual(result.status, "rejected");
  assert.equal(result.snapshot?.matches.find((item) => item.externalId === `csi-match:${match.csiMatchId}`)?.status, "to_be_scheduled");
});

test("does not assert official standings without direct homologation evidence", () => {
  const data = snapshot();
  data.standingsStatus = "official";
  const result = mapCsiSnapshotToCore(data, bindings());
  assert.equal(result.status, "review");
  assert.equal(result.snapshot?.standings?.status, "unmarked");
  assert.ok(result.diagnostics.some((item) => item.code === "official_standings_without_explicit_marker"));
});

// Real private capture replay: raw provider HTML -> parser -> Core DTO mapper.
test("real captured group crests and venue survive Core mapping", async (t) => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { parseCompetitionPage, snapshotFromParsed } = await import("../src/csi/parse.js");
  const { CSI_PROFILE_LIVE_V1 } = await import("../src/csi/profile.js");
  const { createSnapshot } = await import("../src/csi/snapshot.js");
  const fixtureDir = fileURLToPath(new URL("../fixtures/csi-real-local/", import.meta.url));
  const manifestPath = `${fixtureDir}manifest.json`;
  if (!existsSync(manifestPath)) { t.skip("REAL_FIXTURE_UNAVAILABLE"); return; }
  const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ id: string; pageType: string; file: string; requestUrl: string; fetchedAt: string; referenceDate: string; locator: import("../src/types.js").CsiLocator }>;
  const groups = entries.filter((entry) => entry.pageType === "group");
  let mappedPages = 0;
  let sourceCrests = 0;
  let mappedCrests = 0;
  let sourceVenues = 0;
  let mappedVenues = 0;
  for (const [index, entry] of groups.entries()) {
    const context = { profile: CSI_PROFILE_LIVE_V1, baseUrl: entry.requestUrl, timeZone: "Europe/Rome", referenceDate: entry.referenceDate, locator: entry.locator };
    const parsed = parseCompetitionPage(readFileSync(`${fixtureDir}${entry.file}`, "utf8"), context);
    const source = createSnapshot(snapshotFromParsed(parsed, context, entry.fetchedAt));
    const identifiedTeams = source.teams.filter(
      (team) => (team.identifiers ?? []).some((id) => id.namespace === "team-slug") || (team.csiTeamId && team.idSource),
    );
    if (identifiedTeams.length === 0) {
      // Real source limitation, not a parser defect: some committees publish team
      // pages and rows with no `/Sxxxx/` code at all, so every team is name-only.
      // The mapper must refuse instead of inventing an identity.
      const refused = mapCsiSnapshotToCore(source, {
        season: { id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, "0")}`, seasonSegment: entry.locator.seasonSegment! },
        competition: { id: `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`, competitionSegment: entry.locator.competitionSegment!, groupKey: csiGroupKey(entry.requestUrl), expectedStandingsRows: parsed.standings.length },
        ourTeam: { namespace: "team-slug", value: "S-absent", confidence: "observed" },
      });
      assert.equal(refused.status, "rejected", `${entry.id}: page without published team codes must not be mappable`);
      assert.ok(
        refused.diagnostics.some((item) => item.code === "team_identity_missing" && item.severity === "error"),
        `${entry.id}: refusal must name the missing source identity`,
      );
      t.diagnostic(`IDENTITY_NOT_PUBLISHED: ${entry.id} publishes no per-team CSI code; mapper refuses (fail-closed)`);
      continue;
    }
    const bound = identifiedTeams[0]!;
    assert.ok(source.teams.every((team) => identifiedTeams.includes(team)), `${entry.id}: partially identified roster`);
    const identity = bound.identifiers?.find((id) => id.namespace === "team-slug");
    const identityValue = identity?.value ?? bound.csiTeamId!;
    const identityConfidence = identity?.confidence ?? bound.idSource!;
    const mapped = mapCsiSnapshotToCore(source, {
      season: { id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, "0")}`, seasonSegment: entry.locator.seasonSegment! },
      competition: { id: `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`, competitionSegment: entry.locator.competitionSegment!, groupKey: csiGroupKey(entry.requestUrl), expectedStandingsRows: parsed.standings.length },
      ourTeam: { namespace: "team-slug", value: identityValue, confidence: identityConfidence },
    });
    // Some older raw captures intentionally expose unresolved identities; they are not eligible for import.
    if (mapped.status === "rejected") continue;
    mappedPages += 1;
    const sourceLogoCount = source.teams.filter((team) => team.logoUrl !== null).length;
    const mappedLogoCount = mapped.snapshot.teams.filter((team) => team.crestUrl !== null).length;
    sourceCrests += sourceLogoCount;
    mappedCrests += mappedLogoCount;
    sourceVenues += source.matches.filter((match) => {
      const ours = (team: typeof match.home) => team.csiTeamId === identityValue || (team.identifiers ?? []).some((id) => id.value === identityValue);
      return (ours(match.home) || ours(match.away)) && Boolean(match.venue?.trim());
    }).length;
    mappedVenues += mapped.snapshot.matches.filter((match) => Boolean(match.venue?.trim())).length;
    for (const team of mapped.snapshot.teams) if (team.crestUrl) assert.ok(["static.centrosportivoitaliano.it", "cdncsi.csi-net.it"].includes(new URL(team.crestUrl).host));
  }
  assert.ok(groups.length > 0);
  assert.ok(mappedPages > 0, "at least one complete real group must map to the Core snapshot");
  assert.ok(sourceCrests > 0);
  assert.equal(mappedCrests, sourceCrests, "all published, in-policy real crests on mappable pages should survive mapping");
  assert.equal(mappedVenues, sourceVenues, "published group match venues should survive mapping");
});


test("CSI crest mapper rejects non-HTTPS, unknown hosts and oversized URLs", () => {
  assert.equal(isSafeCsiCrestUrl("https://static.centrosportivoitaliano.it/logo.png"), true);
  assert.equal(isSafeCsiCrestUrl("https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg"), true);
  assert.equal(isSafeCsiCrestUrl("http://static.centrosportivoitaliano.it/logo.png"), false);
  assert.equal(isSafeCsiCrestUrl("https://attacker.example/logo.png"), false);
  assert.equal(isSafeCsiCrestUrl("https://webstatic.mycsi.it/logo-placeholder.png"), false);
  assert.equal(isSafeCsiCrestUrl(`https://static.centrosportivoitaliano.it/${"x".repeat(1000)}`), false);
});

test("CSI crest usability drops the provider placeholder and keeps real allowlisted assets", () => {
  assert.equal(isUsableCsiCrestUrl("https://tesseramento.csi-net.it/logo/02400323_202610070859.jpg"), true);
  assert.equal(isUsableCsiCrestUrl("https://static.centrosportivoitaliano.it/logo.png"), true);
  assert.equal(isUsableCsiCrestUrl("https://tesseramento.csi-net.it/logo/sport_team_icon.png"), false);
  assert.equal(isUsableCsiCrestUrl(" https://tesseramento.csi-net.it/logo/ok.png "), false);
  assert.equal(isUsableCsiCrestUrl("https://attacker.example/sport_team_icon.png"), false);
});
