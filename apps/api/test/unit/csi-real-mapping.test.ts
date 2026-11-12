/**
 * Deterministic replay of the REAL CSI captures (read-only, gitignored) through
 * the identical pipeline used by the server: acquire → parse → snapshot →
 * mapCsiSnapshotToCore. No network, no database, no MAPI binding.
 *
 * The QA tenant binding is derived from the parsed snapshot itself, so nothing
 * about MAPI, Bergamo, football-5 or a specific season is hardcoded.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  CSI_PROFILE_LIVE_V1,
  csiGroupKey,
  defaultCsiSourceConfig,
  mapCsiSnapshotToCore,
  runCsiSync,
  type CsiSnapshot,
  type CsiTeamRef,
  type DocumentClient,
} from "@myteam/integrations";
import {
  competitionSegmentFor,
  disparateRealGroups,
  locatorFor,
  realFixturesAvailable,
  realGroupFixtures,
  stubDocumentClient,
  type RealFixtureEntry,
} from "../helpers/csi-real-fixtures.js";

const available = realFixturesAvailable();
const skip = available ? false : "real CSI capture packages/integrations/fixtures/csi-real-local is absent (gitignored QA fixture)";

interface ParsedReal {
  entry: RealFixtureEntry;
  snapshot: CsiSnapshot;
  requested: string[];
}

async function acquireAndParse(entry: RealFixtureEntry): Promise<ParsedReal> {
  const { client, requested } = stubDocumentClient([entry]);
  const result = await runCsiSync({
    client,
    config: { ...defaultCsiSourceConfig(), enabled: true, baseUrl: "https://live.centrosportivoitaliano.it/" },
    locator: locatorFor(entry),
    profile: CSI_PROFILE_LIVE_V1,
    now: new Date(`${entry.fetchedAt.slice(0, 10)}T12:00:00.000Z`),
  });
  return { entry, snapshot: result.snapshot, requested };
}

/** QA tenant identity taken from the parsed roster itself, never a real MAPI team. */
function bindingFrom(entry: RealFixtureEntry, snapshot: CsiSnapshot): { bindings: Parameters<typeof mapCsiSnapshotToCore>[1]; teamName: string } {
  const team: CsiTeamRef | undefined = snapshot.teams.find((item) => {
    const candidate = item.identifiers?.find((id) => id.namespace === "team-slug");
    return candidate !== undefined && (candidate.confidence === "derived" || candidate.confidence === "observed");
  });
  assert.ok(team, "real capture must publish at least one namespaced team identity");
  const candidate = (team.identifiers ?? []).find((id) => id.namespace === "team-slug")!;
  return {
    teamName: team.name,
    bindings: {
      season: { id: randomUUID(), seasonSegment: snapshot.locator.seasonSegment! },
      competition: {
        id: randomUUID(),
        competitionSegment: competitionSegmentFor(entry),
        groupKey: csiGroupKey(snapshot.locator.url),
        expectedStandingsRows: snapshot.teams.length,
      },
      ourTeam: { namespace: "team-slug", value: candidate.value, confidence: candidate.confidence },
    },
  };
}

test("REAL capture: every distinct group maps or reviews with source status preserved", { skip }, async () => {
  const groups = realGroupFixtures();
  assert.ok(groups.length >= 3, "capture must hold several real groups");
  const seen = new Set<string>();
  const outcomes: Array<{ id: string; teams: number; matches: number; status: string; errorCodes: string[]; sourceWarnings: string[] }> = [];
  for (const entry of groups) {
    const { snapshot, requested } = await acquireAndParse(entry);
    assert.deepEqual(requested, [new URL(entry.requestUrl).toString()]);
    assert.equal(snapshot.locator.url, new URL(entry.requestUrl).toString(), "opaque ?j locator comes from the capture");
    assert.equal(snapshot.teams.length, entry.parsed!.teams, `${entry.id}: team rows`);
    assert.equal(snapshot.matches.length, entry.parsed!.matches, `${entry.id}: matches (captured ${entry.fetchedAt})`);

    seen.add(`${snapshot.locator.seasonSegment}:${competitionSegmentFor(entry)}`);
    const { bindings } = bindingFrom(entry, snapshot);
    const mapped = mapCsiSnapshotToCore(snapshot, bindings);
    const errorCodes = [...new Set(mapped.diagnostics.filter((item) => item.severity === "error").map((item) => item.code))].sort();
    outcomes.push({ id: entry.id, teams: snapshot.teams.length, matches: snapshot.matches.length, status: mapped.status, errorCodes, sourceWarnings: [...new Set(snapshot.warnings.map((warning) => warning.code))].sort() });
    if (mapped.status === "rejected") {
      // A real capture may genuinely lack identifiers; the mapper must fail closed
      // instead of inventing them. Each rejection must be explained by a parser
      // warning and one of the known source-data causes.
      const explained = errorCodes.some((code) => code === "team_identity_missing" || code === "match_identity_missing");
      assert.ok(explained, `${entry.id}: unexpected rejection ${errorCodes.join(",")}`);
      assert.ok(snapshot.warnings.length > 0, `${entry.id}: rejection must be explained by parser warnings`);
      continue;
    }
    assert.ok(mapped.snapshot);
    const out = mapped.snapshot;
    assert.equal(out.seasonId, bindings.season.id);
    assert.equal(out.competitionId, bindings.competition.id);
    assert.equal(out.teams.length, snapshot.teams.length);
    // Core keeps only this tenant's fixtures; a group page lists every team's matches.
    const slugOf = (ref: CsiTeamRef): string | null => ref.identifiers?.find((id) => id.namespace === "team-slug")?.value ?? ref.csiTeamId;
    const expectedOurMatches = snapshot.matches.filter((match) => slugOf(match.home) === bindings.ourTeam.value || slugOf(match.away) === bindings.ourTeam.value).length;
    assert.ok(expectedOurMatches >= 1, `${entry.id}: bound team must appear in the calendar`);
    assert.equal(out.matches.length, expectedOurMatches, `${entry.id}: only our fixtures are mapped`);
    if (snapshot.teams.length > 2) assert.ok(out.matches.length < snapshot.matches.length, `${entry.id}: opponent-only fixtures are not imported`);
    for (const player of out.teams) assert.match(player.externalId, /^team-slug:/);
    for (const match of out.matches) {
      assert.ok(["official", "provisional", "unmarked", "unknown"].includes(match.calendarStatus));
      assert.ok(["scheduled", "to_be_scheduled", "postponed", "cancelled", "completed"].includes(match.status));
      if (match.result !== null) assert.notEqual(match.result.status, "official", "no per-match homologation exists in the source");
    }
    if (snapshot.standings.length >= 2) {
      assert.ok(out.standings, "parsed standings must be mapped, not dropped");
      assert.equal(out.standings.rows.length, snapshot.standings.length);
      assert.equal(out.standings.rows.filter((row) => row.isOurTeam).length, 1);
      assert.notEqual(out.standings.status, "official", "parser labels are never promoted to official");
      const ids = new Set(out.standings.rows.map((row) => row.opponentExternalId).filter(Boolean));
      assert.equal(ids.size, out.standings.rows.filter((row) => !row.isOurTeam).length, "opponent identities are unique");
    } else {
      assert.equal(out.standings, null, "fewer than two rows cannot be presented as a standings table");
    }
    const again = mapCsiSnapshotToCore(snapshot, bindings);
    assert.deepEqual(again, mapped, `${entry.id}: mapping is deterministic`);
  }
  console.log("REAL_REPLAY_GROUPS=" + JSON.stringify(outcomes));
  assert.ok(seen.size >= 3, "capture spans multiple season/competition scopes");
  const mappedGroups = outcomes.filter((outcome) => outcome.status !== "rejected");
  assert.ok(mappedGroups.length >= 2, "at least two real groups must map end-to-end");
  for (const outcome of mappedGroups) assert.equal(outcome.errorCodes.length, 0, outcome.id);
});

test("REAL capture: two disparate groups bind to separate ephemeral QA scopes", { skip }, async () => {
  const [firstEntry, secondEntry] = disparateRealGroups();
  const first = await acquireAndParse(firstEntry);
  const second = await acquireAndParse(secondEntry);
  const a = bindingFrom(firstEntry, first.snapshot);
  const b = bindingFrom(secondEntry, second.snapshot);
  assert.notEqual(firstEntry.locator.seasonSegment, secondEntry.locator.seasonSegment);

  const mappedA = mapCsiSnapshotToCore(first.snapshot, a.bindings);
  const mappedB = mapCsiSnapshotToCore(second.snapshot, b.bindings);
  assert.notEqual(mappedA.status, "rejected", JSON.stringify(mappedA.diagnostics));
  assert.notEqual(mappedB.status, "rejected", JSON.stringify(mappedB.diagnostics));
  assert.ok(mappedA.snapshot && mappedB.snapshot);
  assert.notEqual(mappedA.snapshot.seasonId, mappedB.snapshot.seasonId);
  assert.notEqual(mappedA.snapshot.competitionId, mappedB.snapshot.competitionId);
  assert.notEqual(mappedA.snapshot.sourceReference, mappedB.snapshot.sourceReference);

  // The other group's opaque locator cannot be smuggled into this binding.
  const crossed = mapCsiSnapshotToCore(first.snapshot, b.bindings);
  assert.equal(crossed.status, "rejected");
  assert.ok(crossed.diagnostics.some((item) => item.code === "scope_binding_mismatch" || item.code === "group_binding_mismatch"));
});

test("REAL capture: fail-closed bindings are rejected with exact diagnostics", { skip }, async () => {
  const entry = realGroupFixtures()[0]!;
  const { snapshot } = await acquireAndParse(entry);
  const { bindings } = bindingFrom(entry, snapshot);

  const wrongSize = mapCsiSnapshotToCore(snapshot, {
    ...bindings,
    competition: { ...bindings.competition, expectedStandingsRows: bindings.competition.expectedStandingsRows + 1 },
  });
  assert.equal(wrongSize.status, "rejected");
  assert.ok(wrongSize.diagnostics.some((item) => item.code === "team_roster_incomplete"));

  const wrongGroup = mapCsiSnapshotToCore(snapshot, {
    ...bindings,
    competition: { ...bindings.competition, groupKey: "g=OTHER" },
  });
  assert.equal(wrongGroup.status, "rejected");
  assert.ok(wrongGroup.diagnostics.some((item) => item.code === "group_binding_mismatch"));

  const unknownTeam = mapCsiSnapshotToCore(snapshot, {
    ...bindings,
    ourTeam: { namespace: "team-slug", value: "S-NOT-IN-SOURCE", confidence: "derived" },
  });
  assert.equal(unknownTeam.status, "rejected");
  assert.ok(unknownTeam.diagnostics.some((item) => item.code === "our_team_binding_unresolved"));

  const wrongSeason = mapCsiSnapshotToCore(snapshot, {
    ...bindings,
    season: { ...bindings.season, seasonSegment: "999" },
  });
  assert.equal(wrongSeason.status, "rejected");
  assert.ok(wrongSeason.diagnostics.some((item) => item.code === "scope_binding_mismatch"));
});

test("REAL capture: DocumentClient stub refuses URLs outside the capture", { skip }, async () => {
  const entry = realGroupFixtures()[0]!;
  const { client } = stubDocumentClient([entry]);
  const runner = client as DocumentClient;
  await assert.rejects(
    () => runner.acquire("https://live.centrosportivoitaliano.it/99/Calcio-a-5/Lombardia/Bergamo/C209/?j=NOTCAPTURED"),
    /not part of the captured manifest/,
  );
});
