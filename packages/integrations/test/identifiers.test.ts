import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCompetitionPage } from "../src/csi/parse.js";
import { CSI_PROFILE_LIVE_V1, CSI_PROFILE_V0 } from "../src/csi/profile.js";
import { bindingKey, createTeamMatcher, teamIdentifiers } from "../src/csi/matching.js";
import { canonicalTeamSlug, extractIdentifier, LIVE_MATCH_ID_PATTERN, matchKey, normalizedTeamKey } from "../src/csi/ids.js";
import { testLocator } from "./helpers.js";
import { fixture } from "./helpers.js";
import type { ParseContext } from "../src/csi/parse.js";
import type { CsiTeamRef } from "../src/types.js";

function context(overrides: Partial<ParseContext> = {}): ParseContext {
  return {
    profile: CSI_PROFILE_V0,
    baseUrl: "https://live.centrosportivoitaliano.it/25/Calcio-a-5/Lombardia/Bergamo/C203/",
    timeZone: "Europe/Rome",
    referenceDate: "2025-10-01",
    locator: testLocator(),
    ...overrides,
  };
}

test("a roster row yields the team slug as an observed identifier", () => {
  const parsed = parseCompetitionPage(fixture("competition-sample.html"), context());
  const team = parsed.teams.find((entry) => entry.csiTeamId === "S101");
  assert.ok(team !== undefined);
  assert.equal(team.idSource, "observed");
  const identifiers = team.identifiers ?? [];
  const slug = identifiers.find((entry) => entry.namespace === "team-slug");
  assert.ok(slug !== undefined);
  assert.equal(slug.value, "S101");
  assert.equal(slug.confidence, "observed");
  assert.equal(slug.source, "team-link");
});

test("the crest file is recorded in its own namespace, never merged into the slug", () => {
  const parsed = parseCompetitionPage(fixture("competition-sample.html"), context());
  const team = parsed.teams.find((entry) => entry.csiTeamId === "S101");
  assert.ok(team !== undefined);
  const crest = (team.identifiers ?? []).find((entry) => entry.namespace === "crest-file");
  assert.ok(crest !== undefined);
  assert.equal(crest.value, "s101");
  assert.equal(crest.source, "crest-src");

  // Both identifiers are kept side by side: nothing derives one from the other.
  assert.equal((team.identifiers ?? []).length, 2);
});

test("standings rows yield a derived slug, because they are a different element", () => {
  const parsed = parseCompetitionPage(fixture("csi-live/group-page.html"), context({ profile: CSI_PROFILE_LIVE_V1, baseUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=X" }));
  const team = parsed.teams.find((entry) => entry.csiTeamId === "S101");
  assert.ok(team !== undefined);
  assert.equal(team.idSource, "derived");
  const slug = (team.identifiers ?? []).find((entry) => entry.namespace === "team-slug");
  assert.ok(slug !== undefined);
  assert.equal(slug.confidence, "derived");
  assert.equal(slug.source, "standings-row");
});

test("a team with no slug keeps whatever identifiers it has, and no invented one", () => {
  const parsed = parseCompetitionPage(fixture("csi-live/group-page.html"), context({ profile: CSI_PROFILE_LIVE_V1, baseUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=X" }));
  const anonymous = parsed.teams.find((entry) => entry.csiTeamId === null);
  assert.ok(anonymous !== undefined);
  assert.equal(teamIdentifiers(anonymous).filter((entry) => entry.namespace === "team-slug").length, 0);
});

test("teamIdentifiers deduplicates and never translates between namespaces", () => {
  const team: CsiTeamRef = {
    csiTeamId: "S276",
    name: "Squadra Omonima",
    logoUrl: null,
    idSource: "observed",
    identifiers: [
      { namespace: "team-slug", value: "S276", confidence: "observed", source: "team-link" },
      { namespace: "crest-file", value: "02402482_2026xyz", confidence: "observed", source: "crest-src" },
      { namespace: "daily-composite", value: "015|38", confidence: "derived", source: "daily-card" },
    ],
  };
  const identifiers = teamIdentifiers(team);
  assert.deepEqual(
    identifiers.map((entry) => bindingKey(entry.namespace, entry.value)),
    ["team-slug:S276", "crest-file:02402482_2026xyz", "daily-composite:015|38"],
  );

  // The legacy field is the same fact as the slug identifier, not a second one.
  const legacyOnly: CsiTeamRef = { csiTeamId: "S276", name: "Squadra Omonima", logoUrl: null };
  assert.deepEqual(teamIdentifiers(legacyOnly).map((entry) => entry.value), ["S276"]);
});

test("namespaced keys do not collide across namespaces", () => {
  assert.notEqual(bindingKey("team-slug", "015"), bindingKey("crest-file", "015"));
  assert.notEqual(bindingKey("team-slug", "38"), bindingKey("daily-composite", "38"));
});

test("the padded and unpadded forms of a slug are the same club", () => {
  const padded: CsiTeamRef = { csiTeamId: "S0276", name: "Altaquota", logoUrl: null };
  const plain: CsiTeamRef = { csiTeamId: "S276", name: "Altaquota", logoUrl: null };

  // Same identity: no duplicate adversary, no team "disappeared" in the diff.
  assert.equal(normalizedTeamKey(padded), normalizedTeamKey(plain));
  assert.equal(bindingKey("team-slug", "S0276"), bindingKey("team-slug", "S276"));

  // Formatting differences are recorded as they are printed, and never invented.
  assert.equal(canonicalTeamSlug("S0276"), "S276");
  assert.equal(canonicalTeamSlug("S276"), "S276");
  assert.equal(canonicalTeamSlug("S1441"), "S1441");
  assert.equal(canonicalTeamSlug("S0000"), "S0");
  assert.equal(canonicalTeamSlug("015|38"), "015|38");

  const both = teamIdentifiers(padded);
  assert.equal(both.length, 1);
});

test("a binding made on the padded form matches the unpadded identifier", () => {
  const matcher = createTeamMatcher([{ localId: "t-alfa", name: "Altaquota" }], {
    teamBindings: [{ namespace: "team-slug", value: "S0276", localId: "t-alfa" }],
  });
  assert.deepEqual(matcher.match({ csiTeamId: "S276", name: "Altaquota", logoUrl: null }), {
    status: "matched",
    localId: "t-alfa",
    reason: "csi-id",
  });
});

test("a team carrying both slug forms yields one binding hit, not a conflict", () => {
  const matcher = createTeamMatcher([{ localId: "t-alfa", name: "Altaquota" }], {
    teamBindings: [{ namespace: "team-slug", value: "S276", localId: "t-alfa" }],
  });
  const result = matcher.match({
    csiTeamId: "S276",
    name: "Altaquota",
    logoUrl: null,
    identifiers: [
      { namespace: "team-slug", value: "S276", confidence: "observed", source: "standings-row" },
      { namespace: "team-slug", value: "S0276", confidence: "observed", source: "team-link" },
    ],
  });
  assert.equal(result.status, "matched");
});

test("the live match-id pattern accepts both published code shapes and nothing looser", () => {
  // Both shapes were captured on the same 2026/27 season, in two committees.
  const long = "/26/Calcio-a-5/Lombardia/Bergamo/P2026208AA0103/?j=abc";
  const short = "/26/Calcio-a-5/Piemonte/Alessandria/P262A1/?j=def";
  assert.equal(extractIdentifier(long, LIVE_MATCH_ID_PATTERN), "P2026208AA0103");
  assert.equal(extractIdentifier(short, LIVE_MATCH_ID_PATTERN), "P262A1");
  // Distinct matchdays must not collapse into a shared prefix.
  assert.notEqual(
    extractIdentifier("/x/P262A1/", LIVE_MATCH_ID_PATTERN),
    extractIdentifier("/x/P262A14/", LIVE_MATCH_ID_PATTERN),
  );
  // No digits, no trailing digits, or a lowercase code are not identifiers.
  assert.equal(extractIdentifier("/x/PA1/", LIVE_MATCH_ID_PATTERN), null);
  assert.equal(extractIdentifier("/x/P262A/", LIVE_MATCH_ID_PATTERN), null);
  assert.equal(extractIdentifier("/x/p262a1/", LIVE_MATCH_ID_PATTERN), null);
});

test("andata and ritorno of the same pair are two fixtures, not one duplicate", () => {
  // Real shape: a page prints "Andata giornata 2" and "Ritorno giornata 2" with
  // the same two clubs (different dates). A key without the phase collapsed
  // them and silently dropped the return leg.
  const side = (csiTeamId: string, name: string): CsiTeamRef => ({ csiTeamId, name, logoUrl: null });
  const base = {
    csiMatchId: null,
    idConfidence: "derived" as const,
    matchday: 2,
    kickoff: null,
    venue: null,
    home: side("S573", "Casa"),
    away: side("S498", "Ospite"),
    score: null,
    resultStatus: "scheduled" as const,
    statusHints: [],
  };
  const andata = matchKey({ ...base, phase: "andata" });
  const ritorno = matchKey({ ...base, phase: "ritorno" });
  assert.notEqual(andata, ritorno);
  assert.equal(andata, "cmp|andata|2|S573|S498");
  assert.equal(ritorno, "cmp|ritorno|2|S573|S498");
  // A page with no andata/ritorno sections keeps its previous key shape apart
  // from the explicit empty phase, so identity stays comparable.
  assert.equal(matchKey({ ...base, phase: null }), "cmp|-|2|S573|S498");
});
