import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcquiredDocument, DocumentClient } from "../src/acquire/client.js";
import {
  bindingToSyncLocator,
  buildCsiGroupTeamCandidates,
  createCsiGroupBinding,
  filterCsiGroups,
  findCsiTeamCandidates,
  validateCsiGroupBinding,
  type CsiGroupBindingDraft,
} from "../src/csi/binding.js";
import { parseCompetitionDiscovery } from "../src/csi/discovery.js";
import { parseCompetitionPage } from "../src/csi/parse.js";
import { runCsiSync } from "../src/csi/pipeline.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { isIntegrationError } from "../src/errors.js";
import { CSI_SOURCE_POLICY } from "../src/security/url-policy.js";
import { defaultCsiSourceConfig } from "../src/source-config.js";
import type { CsiTeamRef } from "../src/types.js";
import { fixture } from "./helpers.js";

/**
 * FIXTURE-ONLY. No network: every page below comes from
 * `fixtures/csi-live/`, captured for CSI-S3B. The live source is NOT RUN
 * because the real group URL currently answers HTTP 403 through the probe.
 */

const GROUP_URL =
  "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQ";
const OTHER_GROUP_URL =
  "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQQg==";

const html = () => fixture("csi-live/group-page.html");

function parsedTeams(): CsiTeamRef[] {
  return parseCompetitionPage(html(), {
    profile: CSI_PROFILE_LIVE_V1,
    baseUrl: GROUP_URL,
    timeZone: "Europe/Rome",
    referenceDate: "2026-11-01",
    locator: {
      sourceId: "csi-live",
      seasonLabel: "2026/27",
      seasonSegment: "26",
      regionSlug: "Lombardia",
      committeeSlug: "Bergamo",
      disciplineSlug: "Calcio-a-5",
      competitionSegment: "C203",
      groupLabel: null,
      url: GROUP_URL,
    },
  }).teams;
}

function discovery() {
  return parseCompetitionDiscovery(html(), { profile: CSI_PROFILE_LIVE_V1, baseUrl: GROUP_URL });
}

function draft(overrides: Partial<CsiGroupBindingDraft> = {}): CsiGroupBindingDraft {
  return {
    selection: {
      seasonLabel: "2026/27",
      seasonSegment: "26",
      regionSlug: "Lombardia",
      committeeSlug: "Bergamo",
      disciplineSlug: "Calcio-a-5",
      competitionSegment: "C203",
      competitionId: null,
      groupLabel: "Girone A",
      groupUrl: GROUP_URL,
    },
    local: { seasonId: "season-2026-27", competitionId: "comp-mapi-group" },
    ourTeam: { namespace: "team-slug", value: "S101", localTeamId: "team-mapi-1", teamName: "Squadra Alfa" },
    ...overrides,
  };
}

test("team candidates come from the parsed group page, never matched locally", () => {
  const { candidates, diagnostics } = buildCsiGroupTeamCandidates(parsedTeams());

  assert.equal(candidates.length, 4);
  const alfa = candidates[0];
  assert.ok(alfa);
  assert.equal(alfa.name, "Squadra Alfa");
  assert.equal(alfa.teamSlug, "S101");
  assert.equal(alfa.slugConfidence, "derived");
  assert.deepEqual(alfa.teamKeys, ["team-slug:S101"]);
  assert.equal(alfa.identifiers[0]?.source, "standings-row");

  // A team the page prints without any identifier stays selectable but unbindable.
  const withoutId = candidates[3];
  assert.ok(withoutId);
  assert.equal(withoutId.name, "Ospite Esterno");
  assert.equal(withoutId.teamSlug, null);
  assert.deepEqual(withoutId.teamKeys, []);
  assert.ok(diagnostics.some((entry) => entry.code === "binding_candidate_without_identifier"));
});

test("one identifier claimed by two names is an error, not a silent pick", () => {
  const teams: CsiTeamRef[] = [
    { name: "Squadra Alfa", csiTeamId: "S101", logoUrl: null, idSource: "observed" },
    { name: "Polisportiva Beta", csiTeamId: "S0101", logoUrl: null, idSource: "observed" },
  ];
  // `S0101` canonicalises onto `S101`: the page cannot tell the two clubs apart.
  const { diagnostics } = buildCsiGroupTeamCandidates(teams);
  assert.ok(diagnostics.some((entry) => entry.code === "binding_candidate_duplicate_key" && entry.severity === "error"));
});

test("a binding persists the group URL, the local scope and the selected team key", () => {
  const { binding, diagnostics } = createCsiGroupBinding(draft(), CSI_SOURCE_POLICY);

  assert.equal(binding.schemaVersion, 1);
  assert.equal(binding.selection.groupUrl, GROUP_URL);
  assert.equal(binding.selection.groupKey.includes("RklYVFVSRUdST1VQ"), false, "group key never carries the token");
  assert.equal(binding.ourTeam.teamKey, "team-slug:S101");
  assert.equal(binding.ourTeam.resolution, "admin-confirmed");
  assert.equal(binding.local.seasonId, "season-2026-27");
  assert.ok(binding.fingerprint.startsWith("sha256:"));
  assert.equal(binding.fingerprint.includes("RklYVFVSRUdST1VQ"), false, "fingerprint is token-free");
  assert.deepEqual(
    diagnostics.map((entry) => entry.code),
    [],
    "a complete admin choice produces no diagnostics",
  );
});

test("padded and unpadded slugs bind to the same team", () => {
  const padded = createCsiGroupBinding(
    draft({ ourTeam: { namespace: "team-slug", value: "S0101", localTeamId: "team-mapi-1" } }),
    CSI_SOURCE_POLICY,
  );
  assert.equal(padded.binding.ourTeam.teamKey, "team-slug:S101");
  assert.deepEqual(validateCsiGroupBinding(padded.binding, CSI_SOURCE_POLICY, { observedTeams: parsedTeams() }), []);
});

test("incomplete bindings fail closed instead of being stored", () => {
  const cases: CsiGroupBindingDraft[] = [
    draft({ local: { seasonId: " ", competitionId: "comp-mapi-group" } }),
    draft({ ourTeam: { namespace: "team-slug", value: "S101", localTeamId: "" } }),
    draft({ ourTeam: { namespace: "team-slug", value: "Squadra Alfa", localTeamId: "team-mapi-1" } }),
    draft({ selection: { ...draft().selection, groupUrl: "https://example.com/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=x" } }),
  ];
  for (const candidate of cases) {
    assert.throws(
      () => createCsiGroupBinding(candidate, CSI_SOURCE_POLICY),
      (error: unknown) => isIntegrationError(error),
      "structural defects are rejected, not repaired",
    );
  }
});

test("validation re-checks the identifier against the page and the group against discovery", () => {
  const { binding } = createCsiGroupBinding(draft(), CSI_SOURCE_POLICY);
  const groups = discovery().groups;

  assert.deepEqual(
    validateCsiGroupBinding(binding, CSI_SOURCE_POLICY, {
      observedTeams: parsedTeams(),
      discoveredGroups: groups,
    }),
    [],
    "known team, discovered group: clean",
  );

  const foreign = createCsiGroupBinding(
    draft({ ourTeam: { namespace: "team-slug", value: "S999", localTeamId: "team-mapi-1" } }),
    CSI_SOURCE_POLICY,
  ).binding;
  assert.ok(
    validateCsiGroupBinding(foreign, CSI_SOURCE_POLICY, { observedTeams: parsedTeams() }).some(
      (entry) => entry.code === "binding_team_identifier_not_observed",
    ),
  );

  const unlisted = createCsiGroupBinding(
    draft({ selection: { ...draft().selection, groupUrl: OTHER_GROUP_URL, groupLabel: "Girone B" } }),
    CSI_SOURCE_POLICY,
  ).binding;
  const filtered = filterCsiGroups(groups, { seasonSegment: "26", competitionSegment: "C203", label: "Girone B" });
  assert.deepEqual(
    validateCsiGroupBinding(unlisted, CSI_SOURCE_POLICY, { discoveredGroups: filtered.groups }).map((entry) => entry.code),
    [],
  );
  assert.ok(
    validateCsiGroupBinding(unlisted, CSI_SOURCE_POLICY, { discoveredGroups: [groups[0]!] }).some(
      (entry) => entry.code === "binding_group_not_discovered",
    ),
  );

  const tampered = { ...binding, ourTeam: { ...binding.ourTeam, teamKey: "team-slug:S999" } };
  assert.ok(
    validateCsiGroupBinding(tampered, CSI_SOURCE_POLICY).some((entry) => entry.code === "binding_team_key_mismatch"),
  );
});

test("group filtering narrows the list but never selects", () => {
  const groups = discovery().groups;

  const shared = filterCsiGroups(groups, { seasonSegment: "26", competitionSegment: "C203" });
  assert.equal(shared.groups.length, 2, "two groups share C203: the admin must choose");
  assert.equal(shared.diagnostics.some((entry) => entry.code === "binding_single_group_candidate"), false);

  const one = filterCsiGroups(groups, { seasonSegment: "26", competitionSegment: "C203", label: "Girone B" });
  assert.equal(one.groups.length, 1);
  assert.equal(one.groups[0]?.href, OTHER_GROUP_URL);
  assert.ok(one.diagnostics.some((entry) => entry.code === "binding_single_group_candidate" && entry.severity === "info"));

  const none = filterCsiGroups(groups, { seasonSegment: "24", competitionSegment: "C203" });
  assert.deepEqual(none.groups, []);
  assert.ok(none.diagnostics.some((entry) => entry.code === "binding_group_filter_empty"));
});

test("exact candidate lookup returns every match and picks nothing", () => {
  const { candidates } = buildCsiGroupTeamCandidates(parsedTeams());
  assert.equal(findCsiTeamCandidates(candidates, { name: "squadra alfa" }).length, 1);
  assert.equal(findCsiTeamCandidates(candidates, { name: "Squadra" }).length, 0, "no fuzzy guessing");
  assert.equal(findCsiTeamCandidates(candidates, { teamKey: "team-slug:S103" })[0]?.name, "Squadra Charlie");
});

test("the persisted binding drives the sync: one request, no discovery, same page", async () => {
  const { binding } = createCsiGroupBinding(draft(), CSI_SOURCE_POLICY);
  const calls: string[] = [];
  const page = html();
  const client: DocumentClient = {
    async acquire(url: string): Promise<AcquiredDocument> {
      calls.push(url);
      return {
        url,
        status: 200,
        body: page,
        bytes: Buffer.byteLength(page, "utf8"),
        fetchedAt: "2026-11-01T09:00:00.000Z",
        fromCache: false,
        etag: null,
      };
    },
    stopReason: () => null,
    clearCache() {},
  };

  const result = await runCsiSync({
    client,
    config: defaultCsiSourceConfig(),
    locator: bindingToSyncLocator(binding),
    selection: binding.selection,
    profile: CSI_PROFILE_LIVE_V1,
    now: new Date("2026-11-01T09:00:00.000Z"),
  });

  assert.deepEqual(calls, [binding.selection.groupUrl], "no category crawl, no second discovery request");
  assert.equal(result.snapshot.matches.length, 4);
  // The matches carry the same teams the candidates were built from, from one response.
  const candidateNames = buildCsiGroupTeamCandidates(result.snapshot.teams).candidates.map((entry) => entry.name);
  assert.deepEqual(candidateNames, ["Squadra Alfa", "Squadra Bravo", "Squadra Charlie", "Ospite Esterno"]);
});
