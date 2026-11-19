import assert from "node:assert/strict";
import { test } from "node:test";
import { readCsiMobileBindingCatalog } from "../../src/platform/csi-mobile-catalog.js";
import { DomainError } from "../../src/platform/errors.js";

const seasonId = "11111111-1111-4111-8111-111111111111";
const competitionId = "22222222-2222-4222-8222-222222222222";
const reference = "csi-mobile-api:incontro_list:0001/C0001/G0001/F";

interface Fixtures {
  preview?: { snapshot: unknown; created_at: string } | null;
  labels?: { season_label: string | null; competition_name: string | null } | null;
  binding?: { our_team_value: string } | null;
}

/** Minimal fake pool: only the three read-only queries the catalog issues. */
function pool(fixtures: Fixtures) {
  const calls: string[] = [];
  return {
    calls,
    async query(sql: string) {
      calls.push(sql.replace(/\s+/g, " ").trim());
      if (sql.includes("FROM csi_import_previews")) {
        return { rows: fixtures.preview ? [fixtures.preview] : [], rowCount: fixtures.preview ? 1 : 0 };
      }
      if (sql.includes("FROM seasons")) {
        return { rows: fixtures.labels === null ? [] : [fixtures.labels ?? { season_label: "2026/27", competition_name: "Serie C" }], rowCount: 1 };
      }
      if (sql.includes("FROM csi_source_bindings")) {
        return { rows: fixtures.binding === null ? [] : [fixtures.binding ?? { our_team_value: "1001" }], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

function snapshot(teams: unknown = [
  { externalId: "mobile:2002", name: "Squadra Beta", crestUrl: null },
  { externalId: "mobile:3003", name: "Squadra Alfa", crestUrl: null },
]) {
  return { sourceReference: reference, seasonId, competitionId, observedAt: new Date().toISOString(), teams };
}

test("catalog labels cached participants and never invents our team name", async () => {
  const fake = pool({ preview: { snapshot: snapshot(), created_at: new Date().toISOString() } });
  const catalog = await readCsiMobileBindingCatalog(fake as never, seasonId, competitionId);

  assert.equal(catalog.surface, "mobile-api");
  assert.equal(catalog.seasonLabel, "2026/27");
  assert.equal(catalog.competitionName, "Serie C");
  assert.deepEqual(catalog.scope, { comitato: "0001", campionato: "C0001", gruppo: "G0001", girone: "F" });
  assert.equal(catalog.sourceReference, reference);
  // Provider-published names next to opaque codes, sorted for a stable UI.
  assert.deepEqual(catalog.participants, [
    { code: "3003", name: "Squadra Alfa", crestUrl: null },
    { code: "2002", name: "Squadra Beta", crestUrl: null },
  ]);
  assert.deepEqual(catalog.ourTeam, { code: "1001", name: null });
  assert.ok(catalog.diagnostics.some((item) => item.code === "our_team_name_not_in_cached_snapshot"));
  assert.equal(catalog.stale, false);
  // Read-only: exactly the three cache/label queries, no acquisition path.
  assert.equal(fake.calls.length, 3);
  for (const sql of fake.calls) assert.ok(!/INSERT|UPDATE|DELETE/i.test(sql), sql);
});

test("catalog fails closed when no cached mobile acquisition exists", async () => {
  const fake = pool({ preview: null });
  await assert.rejects(
    readCsiMobileBindingCatalog(fake as never, seasonId, competitionId),
    (error: unknown) => error instanceof DomainError && error.statusCode === 404 && error.code === "csi_mobile_catalog_not_found",
  );
});

test("catalog rejects a cached snapshot that is not a mobile calendar", async () => {
  const fake = pool({ preview: { snapshot: { sourceReference: "https://live.centrosportivoitaliano.it/26/x/", seasonId, competitionId, observedAt: new Date().toISOString(), teams: [] }, created_at: new Date().toISOString() } });
  await assert.rejects(
    readCsiMobileBindingCatalog(fake as never, seasonId, competitionId),
    (error: unknown) => error instanceof DomainError && error.statusCode === 409 && error.code === "csi_mobile_catalog_invalid_snapshot",
  );
});

test("catalog validates scope ids before querying", async () => {
  const fake = pool({});
  await assert.rejects(readCsiMobileBindingCatalog(fake as never, "not-a-uuid", competitionId), /csi_source_binding_scope_invalid/);
  assert.equal(fake.calls.length, 0);
});

test("catalog deduplicates codes, ignores non-mobile ids and flags stale caches", async () => {
  const fake = pool({
    preview: {
      snapshot: snapshot([
        { externalId: "mobile:2002", name: "Squadra Beta" },
        { externalId: "mobile:2002", name: "Squadra Beta" },
        { externalId: "web-015", name: "Ignored Web team" },
        { externalId: "mobile:3003", name: "Squadra Alfa" },
        { externalId: "mobile:", name: "No code" },
        { externalId: "mobile:4004" },
      ]),
      created_at: "2026-11-01T00:00:00.000Z",
    },
    labels: { season_label: null, competition_name: "Serie C" },
  });
  const catalog = await readCsiMobileBindingCatalog(fake as never, seasonId, competitionId, Date.parse("2026-11-19T00:00:00.000Z"));

  assert.equal(catalog.participants.length, 2);
  assert.equal(catalog.stale, true);
  assert.ok(catalog.diagnostics.some((item) => item.code === "cached_acquisition_stale"));
  assert.ok(catalog.diagnostics.some((item) => item.code === "season_label_missing"));
  assert.equal(catalog.seasonLabel, null);
});

test("catalog resolves our team name only when it is actually published", async () => {
  const fake = pool({
    preview: { snapshot: snapshot([{ externalId: "mobile:1001", name: "Squadra Alfa" }]), created_at: new Date().toISOString() },
    binding: { our_team_value: "1001" },
  });
  const catalog = await readCsiMobileBindingCatalog(fake as never, seasonId, competitionId);
  assert.deepEqual(catalog.ourTeam, { code: "1001", name: "Squadra Alfa" });
  assert.ok(!catalog.diagnostics.some((item) => item.code === "our_team_name_not_in_cached_snapshot"));
});
