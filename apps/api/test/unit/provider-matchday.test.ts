import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MATCH_THRESHOLD,
  matchGroup,
  scorePair,
  type MatchableCandidate,
  type MatchableFact,
} from "../../src/platform/providers/provider-matchday.js";

const candidate = (overrides: Partial<MatchableCandidate> & { id: string }): MatchableCandidate => ({
  creditedSide: "team",
  subtype: "regular",
  period: 1,
  minute: 10,
  subjectIds: [],
  providerRef: null,
  ...overrides,
});

const fact = (overrides: Partial<MatchableFact> & { ref: string }): MatchableFact => ({
  side: "team",
  subtype: "regular",
  period: 1,
  minute: 10,
  confirmedSubjectIds: [],
  nameSubjectId: null,
  ...overrides,
});

describe("A4.5 matchingPolicyVersion=1", () => {
  test("verified external identity plus confirmed person wins with a wide margin", () => {
    const local = candidate({ id: "e1", subjectIds: ["s1"], providerRef: "evt-1" });
    const other = candidate({ id: "e2", subjectIds: ["s2"], minute: 40 });
    const score = scorePair(fact({ ref: "evt-1", confirmedSubjectIds: ["s1"] }), local);
    assert.equal(score, 100 + 70 + 15 + 10 + 10 + 15);
    const outcome = matchGroup([fact({ ref: "evt-1", confirmedSubjectIds: ["s1"] })], [local, other]);
    assert.deepEqual(outcome.pairs, [{ providerRef: "evt-1", candidateId: "e1", score }]);
    assert.deepEqual(outcome.ambiguousProviderRefs, []);
  });

  test("null minute is not zero and confirmed person still matches without erasing the LIVE minute", () => {
    const local = candidate({ id: "e1", subjectIds: ["s1"], minute: 33 });
    const outcome = matchGroup([fact({ ref: "evt-1", confirmedSubjectIds: ["s1"], minute: null })], [local]);
    assert.equal(outcome.pairs.length, 1);
    assert.equal(outcome.pairs[0]!.candidateId, "e1");
    assert.equal(outcome.unmatchedProviderRefs.length, 0);
  });

  test("two similar events with swapped minutes isolate only the ambiguous component", () => {
    // Two goals by the same scorer with adjacent minutes cannot be told apart
    // by the documented policy; the unrelated goal is still applied.
    const facts = [
      fact({ ref: "evt-1", minute: 11, nameSubjectId: "s1" }),
      fact({ ref: "evt-2", minute: 12, nameSubjectId: "s1" }),
      fact({ ref: "evt-9", minute: 70, nameSubjectId: "s9" }),
    ];
    const candidates = [
      candidate({ id: "e1", minute: 12, subjectIds: ["s1"] }),
      candidate({ id: "e2", minute: 11, subjectIds: ["s1"] }),
      candidate({ id: "e9", minute: 70, subjectIds: ["s9"] }),
    ];
    const outcome = matchGroup(facts, candidates);
    assert.deepEqual(outcome.ambiguousProviderRefs, ["evt-1", "evt-2"]);
    assert.deepEqual(outcome.ambiguousCandidateIds.sort(), ["e1", "e2"]);
    assert.deepEqual(outcome.pairs.map((pair) => [pair.providerRef, pair.candidateId]), [["evt-9", "e9"]]);
  });

  test("a candidate below the threshold stays unmatched instead of being forced", () => {
    const local = candidate({ id: "e1", minute: 80, period: 2, subjectIds: ["s1"] });
    const outcome = matchGroup([fact({ ref: "evt-1", minute: 5, period: 1 })], [local]);
    assert.deepEqual(outcome.pairs, []);
    assert.deepEqual(outcome.unmatchedProviderRefs, ["evt-1"]);
    assert.deepEqual(outcome.unmatchedCandidateIds, ["e1"]);
    assert.ok(scorePair(fact({ ref: "evt-1", minute: 5, period: 1 }), local) < MATCH_THRESHOLD);
  });

  test("ambiguous candidates are never reported as excess removals", () => {
    const facts = [fact({ ref: "evt-1", minute: 10, nameSubjectId: "s1" })];
    const candidates = [
      candidate({ id: "e1", minute: 10, subjectIds: ["s1"] }),
      candidate({ id: "e2", minute: 10, subjectIds: ["s1"] }),
    ];
    const outcome = matchGroup(facts, candidates);
    assert.deepEqual(outcome.pairs, []);
    assert.deepEqual(outcome.unmatchedCandidateIds, []);
    assert.deepEqual(outcome.ambiguousCandidateIds.sort(), ["e1", "e2"]);
    assert.deepEqual(outcome.ambiguousProviderRefs, ["evt-1"]);
  });

  test("assignment is deterministic for equal inputs", () => {
    const facts = [fact({ ref: "evt-1", minute: 10 })];
    const candidates = [candidate({ id: "b" }), candidate({ id: "a" })];
    const first = matchGroup(facts, candidates);
    const second = matchGroup(facts, candidates);
    assert.deepEqual(first, second);
  });
});
