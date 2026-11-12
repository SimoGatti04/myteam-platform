import assert from "node:assert/strict";
import { test } from "node:test";
import { readAdminCsiSourceBinding, readCsiSourceBinding, saveCsiSourceBinding, type CsiSourceBindingInput } from "../../src/platform/csi-source-bindings.js";
import { DomainError } from "../../src/platform/errors.js";
import { csiGroupKey } from "@myteam/integrations";

const seasonId = "11111111-1111-4111-8111-111111111111";
const competitionId = "22222222-abcd-4abc-8def-222222222222";
const canonicalSourceUrl = "https://live.centrosportivoitaliano.it/25/Calcio-a-5/Lombardia/Bergamo/C203/";
const validRow = {
  season_id: seasonId,
  season_segment: "S276",
  competition_id: competitionId,
  competition_segment: "C203",
  group_key: csiGroupKey(canonicalSourceUrl),
  expected_standings_rows: 10,
  our_team_namespace: "team-slug",
  our_team_value: "015",
  our_team_confidence: "observed",
  canonical_source_url: canonicalSourceUrl,
  enabled: true,
} as const;
function fakePool(rows: unknown[]) {
  const calls: unknown[][] = [];
  return {
    calls,
    query: async (_sql: string, values: unknown[]) => {
      calls.push(values);
      return { rows, rowCount: rows.length };
    },
  };
}
async function errorCode(promise: Promise<unknown>, statusCode: number, code: string) {
  await assert.rejects(promise, (error: unknown) =>
    error instanceof DomainError && error.statusCode === statusCode && error.code === code);
}

test("binding reader uses the exact season/competition pair and returns internal mapping config", async () => {
  const db = fakePool([validRow]);
  const binding = await readCsiSourceBinding(db as never, seasonId, competitionId);
  assert.deepEqual(db.calls, [[seasonId, competitionId]]);
  assert.equal(binding.expectedStandingsRows, 10);
  assert.deepEqual(binding.ourTeam, { namespace: "team-slug", value: "015", confidence: "observed" });
  assert.equal(binding.canonicalSourceUrl, validRow.canonical_source_url);
  assert.equal(binding.enabled, true);
});

test("mixed-case UUID scope is canonicalized before querying and comparing PostgreSQL UUIDs", async () => {
  const mixedSeasonId = "11111111-1111-4111-8111-111111111111".toUpperCase();
  const mixedCompetitionId = "22222222-ABcD-4aBc-8dEf-222222222222";
  const db = fakePool([validRow]);
  const binding = await readCsiSourceBinding(db as never, mixedSeasonId, mixedCompetitionId);
  assert.deepEqual(db.calls, [[seasonId, competitionId]]);
  assert.equal(binding.seasonId, seasonId);
  assert.equal(binding.competitionId, competitionId);
});

test("persisted binding for a different pair remains an internal error", async () => {
  await errorCode(readCsiSourceBinding(fakePool([{ ...validRow, competition_id: seasonId }]) as never, seasonId, competitionId), 500, "csi_source_binding_invalid");
});

test("missing and disabled bindings fail closed", async () => {
  await errorCode(readCsiSourceBinding(fakePool([]) as never, seasonId, competitionId), 404, "csi_source_binding_not_found");
  await errorCode(readCsiSourceBinding(fakePool([{ ...validRow, enabled: false }]) as never, seasonId, competitionId), 409, "csi_source_binding_disabled");
});

test("malformed and out-of-range persisted bindings fail closed", async () => {
  await errorCode(readCsiSourceBinding(fakePool([{ ...validRow, expected_standings_rows: 101 }]) as never, seasonId, competitionId), 500, "csi_source_binding_invalid");
  await errorCode(readCsiSourceBinding(fakePool([{ ...validRow, canonical_source_url: "http://example.test/" }]) as never, seasonId, competitionId), 500, "csi_source_binding_invalid");
});

test("binding scope must be a pair of Core UUIDs before querying", async () => {
  const db = fakePool([validRow]);
  await errorCode(readCsiSourceBinding(db as never, seasonId, "not-a-uuid"), 400, "csi_source_binding_scope_invalid");
  assert.equal(db.calls.length, 0);
});

test("repeating the same binding configuration is idempotent and does not append another audit", async () => {
  let stored: typeof validRow | null = null;
  let auditCount = 0;
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM csi_source_bindings")) {
        return { rows: stored ? [stored] : [], rowCount: stored ? 1 : 0 };
      }
      if (sql.includes("INSERT INTO csi_source_bindings")) {
        stored = {
          season_id: values[0], season_segment: values[1], competition_id: values[2],
          competition_segment: values[3], group_key: values[4], expected_standings_rows: values[5],
          our_team_namespace: values[6], our_team_value: values[7], our_team_confidence: values[8],
          canonical_source_url: values[9], enabled: values[10],
        } as typeof validRow;
      }
      if (sql.includes("INSERT INTO audit_events")) auditCount += 1;
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client };
  const binding: CsiSourceBindingInput = {
    seasonSegment: validRow.season_segment,
    competitionSegment: validRow.competition_segment,
    groupKey: validRow.group_key,
    expectedStandingsRows: validRow.expected_standings_rows,
    ourTeam: { namespace: validRow.our_team_namespace, value: validRow.our_team_value, confidence: validRow.our_team_confidence },
    canonicalSourceUrl: validRow.canonical_source_url,
    enabled: validRow.enabled,
    seasonId,
    competitionId,
  };
  const actor = { subject: "admin-test" } as never;
  await saveCsiSourceBinding(pool as never, binding, actor);
  const result = await saveCsiSourceBinding(pool as never, { ...binding }, actor);
  assert.equal(result.seasonId, seasonId);
  assert.equal(auditCount, 1);
});


test("admin can read a disabled binding while acquisition remains fail-closed", async () => {
  const disabled = { ...validRow, enabled: false };
  const adminView = await readAdminCsiSourceBinding(fakePool([disabled]) as never, seasonId, competitionId);
  assert.equal(adminView.enabled, false);
  await errorCode(
    readCsiSourceBinding(fakePool([disabled]) as never, seasonId, competitionId),
    409,
    "csi_source_binding_disabled",
  );
});
