import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertImportable,
  assessParsedContent,
  classifyAcquisitionError,
  classifyHttpResponse,
  describeOutcome,
  isBlockedOutcome,
  looksLikeChallenge,
} from "../src/csi/degradation.js";
import { IntegrationError } from "../src/errors.js";

test("HTTP failures map to distinct outcomes, challenges included", () => {
  assert.equal(classifyHttpResponse({ status: 200 }), "ok");
  assert.equal(classifyHttpResponse({ status: 403 }), "blocked-forbidden");
  assert.equal(
    classifyHttpResponse({ status: 403, headers: { "cf-mitigated": "challenge" } }),
    "blocked-challenge",
  );
  assert.equal(
    classifyHttpResponse({ status: 403, body: "<html><title>Just a moment...</title></html>" }),
    "blocked-challenge",
  );
  assert.equal(classifyHttpResponse({ status: 429 }), "rate-limited");
  assert.equal(classifyHttpResponse({ status: 503 }), "unavailable");
});

test("challenge detection never depends on a successful response", () => {
  assert.equal(looksLikeChallenge("<html>ok</html>"), false);
  assert.equal(looksLikeChallenge("<html>Checking your browser before accessing</html>"), true);
  assert.equal(looksLikeChallenge("body", { "CF-Mitigated": "challenge" }), true);
});

test("acquisition errors use the same vocabulary", () => {
  assert.equal(classifyAcquisitionError(new IntegrationError("timeout", "slow")), "unavailable");
  assert.equal(classifyAcquisitionError(new IntegrationError("rate_limited", "slow down")), "rate-limited");
  assert.equal(classifyAcquisitionError(new IntegrationError("blocked_host", "no")), "blocked-forbidden");
  assert.equal(classifyAcquisitionError(new Error("boom")), "unavailable");
});

test("a page with nothing recognisable is structure drift, not an empty competition", () => {
  const assessment = assessParsedContent({ teams: 0, matches: 0, standings: 0 });
  assert.equal(assessment.outcome, "html-drift");
  assert.equal(assessment.importable, false);
  assert.ok(assessment.diagnostics.some((entry) => entry.code === "content_unrecognised" && entry.severity === "error"));
  assert.throws(() => assertImportable(assessment), IntegrationError);
});

test("missing sections are reported and leave existing data alone", () => {
  const assessment = assessParsedContent({ teams: 4, matches: 6, standings: 0 });
  assert.equal(assessment.outcome, "partial");
  assert.equal(assessment.importable, true);
  assert.equal(assessment.sections.standings, "absent");
  assert.ok(assessment.diagnostics.some((entry) => entry.code === "section_standings_absent"));
  assert.doesNotThrow(() => assertImportable(assessment));
});

test("a page with only standings is not treated as a full import", () => {
  const assessment = assessParsedContent({ teams: 4, matches: 0, standings: 4 });
  assert.equal(assessment.outcome, "partial");
  assert.equal(assessment.importable, true);
  assert.ok(assessment.diagnostics.some((entry) => entry.code === "section_matches_absent"));
});

test("a complete page is ok and every outcome has an admin message", () => {
  const assessment = assessParsedContent({ teams: 4, matches: 6, standings: 4 });
  assert.equal(assessment.outcome, "ok");
  assert.equal(assessment.diagnostics.length, 0);

  for (const outcome of ["ok", "partial", "html-drift", "blocked-forbidden", "blocked-challenge", "rate-limited", "unavailable"] as const) {
    assert.ok(describeOutcome(outcome).length > 0);
    if (outcome.startsWith("blocked-") || outcome === "rate-limited") assert.equal(isBlockedOutcome(outcome), true);
  }
});
