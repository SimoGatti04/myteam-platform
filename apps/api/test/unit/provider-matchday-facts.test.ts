import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProviderFacts } from "../../src/platform/providers/provider-apply.js";

const baseFact = {
  matchRef: "match-1",
  officiality: "confirmed",
  manifest: { score: "unsupported", goal: "unsupported", yellow_card: "unsupported", red_card: "unsupported" },
  events: { goal: [], yellow_card: [], red_card: [] },
};

function facts(matchday: Record<string, unknown>): unknown {
  return { facts: [{ ...baseFact, ...matchday }] };
}

test("provider matchday identity is accepted only as a complete attested pair", () => {
  const absent = parseProviderFacts(facts({}));
  assert.equal(absent[0]?.matchdayPhase, null);
  assert.equal(absent[0]?.matchdayNumber, null);

  const firstLeg = parseProviderFacts(facts({ matchdayPhase: "andata", matchdayNumber: 12 }));
  assert.equal(firstLeg[0]?.matchdayPhase, "andata");
  assert.equal(firstLeg[0]?.matchdayNumber, 12);

  const returnLeg = parseProviderFacts(facts({ matchdayPhase: "ritorno", matchdayNumber: 12 }));
  assert.equal(returnLeg[0]?.matchdayPhase, "ritorno");
  assert.equal(returnLeg[0]?.matchdayNumber, 12);
});

test("provider matchday parsing rejects isolated or out-of-domain values", () => {
  for (const invalid of [
    { matchdayPhase: "andata" },
    { matchdayNumber: 1 },
    { matchdayPhase: null, matchdayNumber: 1 },
    { matchdayPhase: "andata", matchdayNumber: null },
    { matchdayPhase: "girone", matchdayNumber: 1 },
    { matchdayPhase: "andata", matchdayNumber: 0 },
    { matchdayPhase: "andata", matchdayNumber: 1.5 },
    { matchdayPhase: "andata", matchdayNumber: 1000 },
  ]) {
    assert.throws(() => parseProviderFacts(facts(invalid)), /provider_snapshot_invalid/);
  }
});

test("provider status accepts only the attested scheduled/completed values", () => {
  assert.equal(parseProviderFacts(facts({}))[0]?.status, null);
  assert.equal(parseProviderFacts(facts({ status: "scheduled" }))[0]?.status, "scheduled");
  assert.equal(parseProviderFacts(facts({ status: "completed" }))[0]?.status, "completed");
  for (const invalid of ["unknown", "postponed", "played", 1, false]) {
    assert.throws(() => parseProviderFacts(facts({ status: invalid })), /provider_snapshot_invalid/);
  }
});
