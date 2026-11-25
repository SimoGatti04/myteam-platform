import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CsiApplyRequest, CsiSnapshot } from "@myteam/contracts";
import { canReplaceCsiField, reconcileTrustedCsiPreview, strongestCsiAuthority } from "../../src/platform/csi-reconcile.js";
import { DomainError } from "../../src/platform/errors.js";

const seasonId = "11111111-1111-4111-8111-111111111111";
const competitionId = "22222222-2222-4222-8222-222222222222";
const previewId = "33333333-3333-4333-8333-333333333333";
const sourceReference = "https://live.centrosportivoitaliano.it/25/Calcio-a-5/Lombardia/Bergamo/C203/";
const snapshot = {
  schemaVersion: 1 as const, sourceId: "csi" as const, parserVersion: "fixture-test",
  sourceReference, observedAt: "2026-11-08T09:00:00.000Z", seasonId, competitionId,
  teams: [{ externalId: "team-slug:opponent-1", name: "Opponent One" }],
  matches: [{ externalId: "csi-match:P2026AA01", opponentExternalId: "team-slug:opponent-1", calendarStatus: "unmarked" as const,
    scheduledAt: "2026-11-15T15:00:00.000Z", status: "scheduled" as const, result: null }],
  standings: null,
};
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const snapshotDigest = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
const request: CsiApplyRequest = { previewId, digest: snapshotDigest, idempotencyKey: "apply-csi-fixture-01", confirm: true };
const actor = { subject: "admin-test" };

type FakeOptions = { provenance?: string; mappingStatus?: string; review?: boolean; failMatchInsert?: boolean; aliasMatch?: boolean; duplicateMatch?: boolean; scheduleOverride?: boolean; snapshot?: CsiSnapshot; standingAction?: string; expectedStandingRows?: number; storedCrest?: string | null; crestOverride?: boolean; storedVenue?: string | null; venueOverride?: boolean};
function fakePool(options: FakeOptions = {}) {
  const fixture = options.snapshot ?? snapshot as CsiSnapshot;
  const fixtureDigest = createHash("sha256").update(canonicalJson(fixture)).digest("hex");
  const queries: string[] = [];
  const writes: string[] = [];
  let createdOpponentId = "opponent-local";
  let run: { preview_id: string; snapshot_digest: string; outcome: unknown } | null = null;
  let applied = false;
  let opponentAliases = new Map<string, string>();
  const matchAliases = new Map<string, string>();
  let rollbackSnapshot: { writes: string[]; opponentAliases: Map<string, string>; applied: boolean } | null = null;
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      queries.push(normalized);
      if (normalized === "BEGIN") {
        rollbackSnapshot = { writes: [...writes], opponentAliases: new Map(opponentAliases), applied };
        return { rows: [], rowCount: null };
      }
      if (normalized === "ROLLBACK") {
        if (rollbackSnapshot) {
          writes.splice(0, writes.length, ...rollbackSnapshot.writes);
          opponentAliases = new Map(rollbackSnapshot.opponentAliases);
          applied = rollbackSnapshot.applied;
        }
        return { rows: [], rowCount: null };
      }
      if (normalized === "COMMIT") return { rows: [], rowCount: null };
      if (normalized.includes("FROM csi_import_runs WHERE idempotency_key")) return { rows: run ? [run] : [], rowCount: run ? 1 : 0 };
      if (normalized.includes("FROM csi_import_previews WHERE id=$1")) return { rows: [{
        id: previewId, snapshot_digest: fixtureDigest, snapshot: fixture, provenance: options.provenance ?? "server_acquired",
        preview: { mappingStatus: options.mappingStatus ?? "mapped", plan: { matches: fixture.matches.map((match) => {
          const resultReview = match.result?.status === "unknown" || match.result?.status === "unmarked";
          const calendarReview = match.calendarStatus === "unknown";
          const action = options.review || resultReview || calendarReview ? "review" : options.aliasMatch ? "update" : "create";
          const reasons = options.review ? ["manual_review_required"] : resultReview ? ["result_status_review_required"] : calendarReview ? ["calendar_status_unknown"] : [];
          return { externalId: match.externalId, action, reasons };
        }), standings: { action: options.standingAction ?? (fixture.standings ? "create" : "skip") } } },
        expires_at: new Date(Date.now() + 60_000).toISOString(), applied_at: null,
      }], rowCount: 1 };
      if (normalized.includes("FROM csi_source_bindings")) return { rows: [{ canonical_source_url: sourceReference, enabled: true, expected_standings_rows: options.expectedStandingRows ?? fixture.standings?.rows.length ?? 2 }], rowCount: 1 };
      if (normalized.includes("FROM competitions")) return { rows: [{ is_official: true }], rowCount: 1 };
      if (normalized.includes("FROM csi_external_ids") && normalized.includes("entity_type='opponent'")) {
        const localId = opponentAliases.get(String(values[2]));
        return { rows: localId ? [{ local_id: localId }] : [], rowCount: localId ? 1 : 0 };
      }
      if (normalized.includes("FROM matches WHERE id=$1 FOR UPDATE")) return options.aliasMatch ? { rows: [{ id: "existing-match", season_id: seasonId, competition_id: competitionId, opponent_id: createdOpponentId, scheduled_at: "2026-11-10T15:00:00.000Z", status: "scheduled", published_at: null, venue: options.storedVenue ?? null }], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (normalized.includes("FROM csi_field_authority") && normalized.includes("field_name='schedule'")) return options.aliasMatch ? { rows: [{ source_kind: options.scheduleOverride ? "admin_correction" : "external_unofficial", observed_at: "2026-11-01T00:00:00.000Z", is_admin_override: options.scheduleOverride ?? false }], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (normalized.includes("FROM csi_field_authority") && normalized.includes("field_name='crest'")) return options.crestOverride ? { rows: [{ is_admin_override: true }], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (normalized.includes("FROM csi_field_authority") && normalized.includes("field_name='venue'")) return options.venueOverride ? { rows: [{ source_kind: "admin_correction", observed_at: null, is_admin_override: true }], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (normalized.startsWith("SELECT crest_url FROM opponents")) return { rows: [{ crest_url: options.storedCrest ?? null }], rowCount: 1 };
      if (normalized.includes("FROM csi_field_authority") && normalized.includes("field_name='result'")) return { rows: [], rowCount: 0 };
      if (normalized.includes("FROM csi_field_authority") && normalized.includes("entity_type='competition_standing'")) return { rows: [], rowCount: 0 };
      if (normalized.includes("FROM match_results mr")) return { rows: [], rowCount: 0 };
      if (normalized.includes("FROM competition_standings") && normalized.includes("ORDER BY revision DESC")) return { rows: [], rowCount: 0 };
      if (normalized.includes("FROM csi_external_ids") && normalized.includes("entity_type='match'")) {
        const localId = matchAliases.get(String(values[2])) ?? (options.aliasMatch ? "existing-match" : undefined);
        return { rows: localId ? [{ local_id: localId }] : [], rowCount: localId ? 1 : 0 };
      }
      if (normalized.includes("FROM opponents WHERE id=$1")) return { rows: [{ id: values[0] }], rowCount: 1 };
      if (normalized.includes("FROM opponents WHERE lower(btrim(name))")) return { rows: [], rowCount: 0 };
      if (normalized.includes("FROM matches") && normalized.includes("scheduled_at IS NOT DISTINCT FROM")) return options.duplicateMatch ? { rows: [{ id: "manual-match" }], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (normalized.startsWith("INSERT INTO opponents")) {
        createdOpponentId = String(values[0]);
        writes.push("opponent");
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO csi_external_ids")) {
        writes.push(normalized.includes("'opponent'") ? "opponent-alias" : "match-alias");
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE opponents SET crest_url")) { writes.push("opponent-crest"); return { rows: [], rowCount: options.storedCrest ? 0 : 1 }; }
      if (normalized.startsWith("UPDATE matches SET venue")) { writes.push("match-venue"); return { rows: [], rowCount: 1 }; }
      if (normalized.startsWith("UPDATE matches")) { writes.push("match-update"); return { rows: [], rowCount: 1 }; }
      if (normalized.startsWith("INSERT INTO competition_standings")) { writes.push("standing-revision"); return { rows: [], rowCount: 1 }; }
      if (normalized.startsWith("INSERT INTO competition_standing_rows")) { writes.push("standing-row"); return { rows: [], rowCount: 1 }; }
      if (normalized.startsWith("INSERT INTO matches")) {
        if (options.failMatchInsert) throw new Error("simulated match insert failure");
        writes.push("match");
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO match_results")) {
        writes.push("result");
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("INSERT INTO audit_events") || normalized.startsWith("INSERT INTO match_schedule_history") || normalized.startsWith("INSERT INTO csi_field_authority")) {
        writes.push("audit-or-authority");
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE csi_import_previews")) { applied = true; return { rows: [], rowCount: 1 }; }
      if (normalized.startsWith("INSERT INTO csi_import_runs")) {
        run = { preview_id: String(values[2]), snapshot_digest: String(values[3]), outcome: JSON.parse(String(values[5])) };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as never, queries, writes, get applied() { return applied; }, fixtureDigest };
}
async function rejectsCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof DomainError && error.code === code);
}

test("client-submitted historical preview is never applicable", async () => {
  const db = fakePool({ provenance: "client_submitted" });
  await rejectsCode(reconcileTrustedCsiPreview(db.pool, request, actor), "csi_preview_not_server_acquired");
  assert.equal(db.queries.some((query) => query.startsWith("INSERT INTO matches")), false);
  assert.ok(db.queries.includes("ROLLBACK"));
});

test("mapped server preview applies once and idempotent retry returns the stored outcome", async () => {
  const db = fakePool();
  const first = await reconcileTrustedCsiPreview(db.pool, request, actor);
  const second = await reconcileTrustedCsiPreview(db.pool, request, actor);
  assert.deepEqual(first, { previewId, digest: snapshotDigest, applied: true, partial: false, deferredMatches: 0, reviewReasons: [], createdOpponents: 1, createdMatches: 1, updatedMatches: 0, createdResults: 0, updatedResults: 0, standingRevision: null });
  assert.deepEqual(second, first);
  assert.equal(db.writes.filter((write) => write === "opponent").length, 1);
  assert.equal(db.writes.filter((write) => write === "match").length, 1);
  assert.equal(db.queries.filter((query) => query === "COMMIT").length, 2);
  assert.equal(db.applied, true);
});

test("review mapping is rejected and a partial write rolls back atomically", async () => {
  const reviewDb = fakePool({ review: true });
  await rejectsCode(reconcileTrustedCsiPreview(reviewDb.pool, request, actor), "csi_mapping_review_required");
  assert.equal(reviewDb.writes.length, 0);

  const failingDb = fakePool({ failMatchInsert: true });
  await assert.rejects(reconcileTrustedCsiPreview(failingDb.pool, request, actor), /simulated match insert failure/);
  assert.equal(failingDb.writes.length, 0);
  assert.equal(failingDb.applied, false);
  assert.ok(failingDb.queries.includes("ROLLBACK"));
  assert.equal(failingDb.queries.includes("COMMIT"), false);
});

test("same key with a different preview or digest conflicts without writes", async () => {
  const db = fakePool();
  await reconcileTrustedCsiPreview(db.pool, request, actor);
  const different = { ...request, previewId: "44444444-4444-4444-8444-444444444444" };
  await rejectsCode(reconcileTrustedCsiPreview(db.pool, different, actor), "csi_idempotency_key_conflict");
  assert.equal(db.writes.filter((write) => write === "match").length, 1);
});


test("unaliased duplicate match identity requires review and is never duplicated", async () => {
  const duplicate = fakePool({ duplicateMatch: true });
  await rejectsCode(reconcileTrustedCsiPreview(duplicate.pool, request, actor), "csi_match_identity_requires_review");
  assert.equal(duplicate.queries.some((query) => query.startsWith("INSERT INTO matches")), false);
});

test("known match alias is updated only when incoming field authority is higher", async () => {
  const writable = fakePool({ aliasMatch: true });
  const updated = await reconcileTrustedCsiPreview(writable.pool, request, actor);
  assert.equal(updated.createdMatches, 0);
  assert.equal(updated.updatedMatches, 1);
  assert.ok(writable.queries.some((query) => query.startsWith("UPDATE matches")));

  const protectedMatch = fakePool({ aliasMatch: true, scheduleOverride: true });
  const protectedOutcome = await reconcileTrustedCsiPreview(protectedMatch.pool, request, actor);
  assert.equal(protectedOutcome.updatedMatches, 0);
  assert.equal(protectedMatch.queries.some((query) => query.startsWith("UPDATE matches")), false);
});

test("CSI field precedence protects admin overrides and uses source rank then observation time", () => {
  assert.equal(canReplaceCsiField({ sourceKind: "admin_correction", observedAt: "2026-11-01T00:00:00Z", adminOverride: true }, "external_official", "2026-11-08T09:00:00Z"), false);
  assert.equal(canReplaceCsiField({ sourceKind: "external_unofficial", observedAt: "2026-11-07T00:00:00Z", adminOverride: false }, "external_official", "2026-11-06T00:00:00Z"), true);
  assert.equal(canReplaceCsiField({ sourceKind: "external_official", observedAt: "2026-11-07T00:00:00Z", adminOverride: false }, "external_unofficial", "2026-11-08T00:00:00Z"), false);
  assert.equal(canReplaceCsiField({ sourceKind: "external_official", observedAt: "2026-11-07T00:00:00Z", adminOverride: false }, "external_official", "2026-11-08T00:00:00Z"), true);
  assert.equal(strongestCsiAuthority(
    { sourceKind: "external_unofficial", observedAt: "2026-11-08T00:00:00Z", adminOverride: false },
    { sourceKind: "external_official", observedAt: "2026-11-01T00:00:00Z", adminOverride: false },
  ).sourceKind, "external_official");
});

test("unknown calendar classification is review-only", async () => {
  const unknown = { ...snapshot, matches: [{ ...snapshot.matches[0]!, calendarStatus: "unknown" as const }] } as CsiSnapshot;
  const db = fakePool({ snapshot: unknown });
  const unknownRequest = { ...request, digest: db.fixtureDigest };
  await rejectsCode(reconcileTrustedCsiPreview(db.pool, unknownRequest, actor), "csi_calendar_status_review_required");
  assert.equal(db.writes.length, 0);
});

test("official CSI result stays a preview candidate until Admin confirmation", async () => {
  const completed = { ...snapshot, matches: [{ ...snapshot.matches[0]!, status: "completed" as const, result: { teamScore: 2, opponentScore: 1, status: "official" as const } }] } as CsiSnapshot;
  const db = fakePool({ snapshot: completed });
  const resultRequest = { ...request, digest: db.fixtureDigest };
  const result = await reconcileTrustedCsiPreview(db.pool, resultRequest, actor);
  assert.equal(result.createdMatches, 1);
  assert.equal(result.createdResults, 0);
  assert.equal(db.writes.filter((write) => write === "result").length, 0);
  assert.equal(db.queries.some((query) => query.startsWith("INSERT INTO match_results")), false);
});

test("official standings are stored as a new private immutable revision", async () => {
  const withStandings = { ...snapshot, standings: { status: "official" as const, rows: [
    { isOurTeam: true, opponentExternalId: null, rank: 1, points: 3, played: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0 },
    { isOurTeam: false, opponentExternalId: "team-slug:opponent-1", rank: 2, points: 0, played: 1, wins: 0, draws: 0, losses: 1, goalsFor: 0, goalsAgainst: 2 },
  ] } } as CsiSnapshot;
  const db = fakePool({ snapshot: withStandings });
  const standingRequest = { ...request, digest: db.fixtureDigest };
  const result = await reconcileTrustedCsiPreview(db.pool, standingRequest, actor);
  assert.equal(result.standingRevision, 1);
  assert.equal(db.writes.filter((write) => write === "standing-revision").length, 1);
  assert.equal(db.writes.filter((write) => write === "standing-row").length, 2);
});

test("incomplete standings are deferred without rolling back applicable match data", async () => {
  const withStandings = {
    ...snapshot,
    standings: {
      status: "provisional" as const,
      rows: [
        { isOurTeam: true, opponentExternalId: null, rank: 1, points: 3, played: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0 },
        { isOurTeam: false, opponentExternalId: "team-slug:opponent-1", rank: 2, points: 0, played: 1, wins: 0, draws: 0, losses: 1, goalsFor: 0, goalsAgainst: 2 },
      ],
    },
  } as CsiSnapshot;
  const db = fakePool({ snapshot: withStandings, expectedStandingRows: 3 });
  const result = await reconcileTrustedCsiPreview(db.pool, { ...request, digest: db.fixtureDigest }, actor);
  assert.equal(result.createdMatches, 1);
  assert.equal(result.standingRevision, null);
  assert.equal(db.writes.includes("match"), true);
  assert.equal(db.writes.includes("standing-revision"), false);
  assert.ok(db.queries.includes("COMMIT"));
});

test("unknown result classification is review-only even if a stale plan says applicable", async () => {
  const uncertain = {
    ...snapshot,
    matches: [{ ...snapshot.matches[0]!, status: "completed" as const, result: { teamScore: 1, opponentScore: 0, status: "unknown" as const } }],
  } as CsiSnapshot;
  const db = fakePool({ snapshot: uncertain });
  await rejectsCode(reconcileTrustedCsiPreview(db.pool, { ...request, digest: db.fixtureDigest }, actor), "csi_result_status_review_required");
  assert.equal(db.writes.length, 0);
  assert.ok(db.queries.includes("ROLLBACK"));
});


test("CSI crest and venue persist from snapshot without replacing existing assets", async () => {
  const fixture = { ...snapshot, teams: [{ ...snapshot.teams[0]!, crestUrl: "https://live.centrosportivoitaliano.it/images/crest.png" }], matches: [{ ...snapshot.matches[0]!, venue: "Palazzetto comunale" }] } as CsiSnapshot;
  const db = fakePool({ snapshot: fixture });
  await reconcileTrustedCsiPreview(db.pool, { ...request, digest: db.fixtureDigest }, actor);
  assert.ok(db.writes.includes("opponent-crest"));
  assert.ok(db.queries.some((sql) => sql.startsWith("INSERT INTO matches") && sql.includes(",venue,published_at)")));
  assert.ok(db.queries.some((sql) => sql.includes("VALUES('match',$1,'venue'")));

  const preserved = fakePool({ snapshot: fixture, storedCrest: "https://local.example/existing.svg" });
  await reconcileTrustedCsiPreview(preserved.pool, { ...request, digest: preserved.fixtureDigest }, actor);
  assert.ok(!preserved.writes.includes("opponent-crest"), "existing locally curated crest remains unchanged");
  const adminCrest = fakePool({ snapshot: fixture, crestOverride: true });
  await reconcileTrustedCsiPreview(adminCrest.pool, { ...request, digest: adminCrest.fixtureDigest }, actor);
  assert.ok(!adminCrest.writes.includes("opponent-crest"), "admin-authoritative crest remains unchanged");
  const adminVenue = fakePool({ snapshot: fixture, aliasMatch: true, venueOverride: true });
  await reconcileTrustedCsiPreview(adminVenue.pool, { ...request, digest: adminVenue.fixtureDigest }, actor);
  assert.ok(!adminVenue.writes.includes("match-venue"), "existing match venue/admin authority remains unchanged");
});


test("CSI preview rejects an unsafe external crest URL before writes", async () => {
  const unsafe = { ...snapshot, teams: [{ ...snapshot.teams[0]!, crestUrl: "http://attacker.example/crest.png" }] } as CsiSnapshot;
  const db = fakePool({ snapshot: unsafe });
  await rejectsCode(reconcileTrustedCsiPreview(db.pool, { ...request, digest: db.fixtureDigest }, actor), "csi_preview_snapshot_invalid");
  assert.equal(db.writes.length, 0);
});
