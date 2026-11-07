import assert from "node:assert/strict";
import { test } from "node:test";
import { diffSnapshots } from "../src/csi/diff.js";
import { buildImportPlan, confirmImportPlan } from "../src/csi/import-plan.js";
import { createTeamMatcher, type LocalTeam } from "../src/csi/matching.js";
import { csiGroupKey } from "../src/csi/selection.js";
import { snapshotFromFixture } from "./helpers.js";

const LOCAL: LocalTeam[] = [
  { localId: "t-alfa", name: "Squadra Alfa" },
  { localId: "t-beta", name: "Squadra Beta" },
];

function plan(overrides: { previous?: "none" | "current" } = {}) {
  const snapshot = snapshotFromFixture("competition-sample.html");
  // `none` = first import; `current` = re-acquisition of unchanged content.
  const previous = (overrides.previous ?? "none") === "current" ? snapshot : null;
  return {
    snapshot,
    built: buildImportPlan({
      snapshot,
      diff: diffSnapshots(previous, snapshot),
      matcher: createTeamMatcher(LOCAL),
    }),
  };
}

test("a plan carries provenance that identifies the source without the opaque token", () => {
  const { snapshot, built } = plan();
  assert.equal(built.provenance.snapshotDigest, snapshot.digest);
  assert.equal(built.provenance.fetchedAt, snapshot.fetchedAt);
  assert.equal(built.provenance.groupKey, csiGroupKey(snapshot.locator.url));
  assert.ok(!built.provenance.sourceUrl.includes("?j="));
  assert.deepEqual(built.provenance.resultStatusVocabulary, [
    "scheduled",
    "provisional",
    "unmarked",
    "official",
    "postponed",
    "cancelled",
    "unknown",
  ]);
});

test("the preview token is stable for identical input and changes with the snapshot", () => {
  const first = plan().built;
  const second = plan().built;
  assert.equal(first.planDigest, second.planDigest);
  assert.equal(first.previewToken, second.previewToken);

  const original = plan().snapshot;
  const changed = {
    ...original,
    fetchedAt: original.fetchedAt,
    matches: original.matches.map((match, index) =>
      index === 0 ? { ...match, venue: `${match.venue ?? "campo"} (nuovo)` } : match,
    ),
  };
  const changedPlan = buildImportPlan({
    snapshot: { ...changed, digest: "sha256:changed" },
    diff: diffSnapshots(null, { ...changed, digest: "sha256:changed" } as typeof original),
    matcher: createTeamMatcher(LOCAL),
  });
  assert.notEqual(changedPlan.previewToken, first.previewToken);
});

test("confirmation is refused unless it is explicit and matches the preview", () => {
  const { built } = plan();

  const refused = confirmImportPlan(built, {
    previewToken: built.previewToken,
    confirmed: false,
    confirmedBy: "admin@example.test",
  });
  assert.equal(refused.status, "rejected");
  if (refused.status === "rejected") assert.deepEqual(refused.reasons, ["explicit-confirmation-missing"]);

  const stale = confirmImportPlan(built, {
    previewToken: "sha256:stale",
    confirmed: true,
    confirmedBy: "admin@example.test",
  });
  assert.equal(stale.status, "rejected");
  if (stale.status === "rejected") assert.ok(stale.reasons.includes("preview-token-mismatch"));

  const anonymous = confirmImportPlan(built, {
    previewToken: built.previewToken,
    confirmed: true,
    confirmedBy: "   ",
  });
  assert.equal(anonymous.status, "rejected");
  if (anonymous.status === "rejected") assert.ok(anonymous.reasons.includes("confirmer-identity-missing"));
});

test("an accepted confirmation returns intents and an audit record, and never publishes", () => {
  const { built } = plan();
  const outcome = confirmImportPlan(
    built,
    { previewToken: built.previewToken, confirmed: true, confirmedBy: "admin@example.test" },
    new Date("2026-11-01T10:00:00.000Z"),
  );
  assert.equal(outcome.status, "applied");
  if (outcome.status !== "applied") return;

  assert.ok(outcome.applied.length > 0);
  for (const intent of outcome.applied) {
    assert.ok(["create", "update", "link"].includes(intent.action));
    assert.notEqual(intent.publication, "allowed");
  }
  assert.equal(outcome.audit.planDigest, built.planDigest);
  assert.equal(outcome.audit.confirmedAt, "2026-11-01T10:00:00.000Z");
  assert.equal(outcome.provenance.groupKey, built.provenance.groupKey);

  // Standings are manual review: confirmation must not turn them into an import.
  assert.ok(!outcome.applied.some((intent) => intent.entity === "standings"));
});

test("a repeated import of unchanged content produces no intents at all", () => {
  const { built } = plan({ previous: "current" });
  // previous === current snapshot: the diff is empty, so confirmation applies nothing.
  const outcome = confirmImportPlan(built, {
    previewToken: built.previewToken,
    confirmed: true,
    confirmedBy: "admin@example.test",
  });
  assert.equal(outcome.status, "applied");
  if (outcome.status === "applied") assert.equal(outcome.applied.length, 0);
});

test("the preview token does not depend on the order of protected keys", () => {
  const snapshot = snapshotFromFixture("competition-sample.html");
  const build = (keys: string[]) =>
    buildImportPlan({
      snapshot,
      diff: diffSnapshots(null, snapshot),
      matcher: createTeamMatcher(LOCAL),
      overrides: { protectedMatchKeys: keys },
    });
  assert.equal(build(["id:P2025101AA0102", "id:P2025101AA0101"]).previewToken, build(["id:P2025101AA0101", "id:P2025101AA0102"]).previewToken);
});
