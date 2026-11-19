import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcquiredDocument, DocumentClient } from "../src/acquire/client.js";
import { isIntegrationError } from "../src/errors.js";
import { runCsiSync } from "../src/csi/pipeline.js";
import { CSI_PROFILE_LIVE_V1 } from "../src/csi/profile.js";
import { defaultCsiSourceConfig } from "../src/source-config.js";
import type { CsiLocator } from "../src/types.js";
import { fixture } from "./helpers.js";

const GROUP_URL =
  "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=RklYVFVSRUdST1VQ";
const NOW = new Date("2026-11-01T09:00:00.000Z");

function locator(overrides: Partial<CsiLocator> = {}): CsiLocator {
  return {
    sourceId: "csi-live",
    seasonLabel: "2026/27",
    seasonSegment: "26",
    regionSlug: "Lombardia",
    committeeSlug: "Bergamo",
    disciplineSlug: "Calcio-a-5",
    competitionSegment: "C203",
    groupLabel: null,
    url: GROUP_URL,
    ...overrides,
  };
}

function client(html: string, calls: string[] = []): DocumentClient {
  return {
    async acquire(url: string): Promise<AcquiredDocument> {
      calls.push(url);
      return {
        url,
        status: 200,
        body: html,
        bytes: Buffer.byteLength(html, "utf8"),
        fetchedAt: "2026-11-01T09:00:00.000Z",
        fromCache: false,
        etag: null,
      };
    },
    stopReason: () => null,
    clearCache() {},
  };
}

test("live pipeline: one page yields a complete, reviewable snapshot", async () => {
  const calls: string[] = [];
  const html = fixture("csi-live/group-page.html");
  const result = await runCsiSync({
    client: client(html, calls),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
  });

  assert.equal(calls.length, 1, "one request per sync, no crawling");
  assert.equal(result.snapshot.matches.length, 4);
  assert.equal(result.snapshot.standings.length, 4);
  assert.equal(result.snapshot.locator.groupLabel, "CAC / Dilettanti A 5 Gruppo C / Girone A");
  assert.equal(result.snapshot.parserProfile.version, "v1-live");
  assert.equal(result.acquisition.status, 200);
  assert.ok(result.acquisition.bytes > 0);
  // An unauthorised result is never publishable without admin confirmation.
  assert.equal(result.plan.requiresConfirmation, true);
  assert.equal(result.plan.matches.every((intent) => intent.publication !== "allowed"), true);
});

test("live pipeline: re-syncing unchanged content produces no intents", async () => {
  const html = fixture("csi-live/group-page.html");
  const first = await runCsiSync({
    client: client(html),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
  });
  const second = await runCsiSync({
    client: client(html),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    previous: first.snapshot,
    now: new Date("2026-11-02T09:00:00.000Z"),
  });

  assert.equal(second.diff.identical, true);
  assert.deepEqual(second.plan.matches, []);
  assert.equal(second.snapshot.digest, first.snapshot.digest);
});

test("live pipeline: an administrative override is never overwritten", async () => {
  const html = fixture("csi-live/group-page.html");
  const first = await runCsiSync({
    client: client(html),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
  });
  // The card whose date is changed below stays under administrative control.
  const protectedKey = "id:P2026001AA0201";
  assert.ok(first.snapshot.matches.some((match) => `id:${match.csiMatchId}` === protectedKey));
  const moved = html.replace(
    "<span>12/02/27</span>\n          <span class=\"\">20:00</span>",
    "<span>19/02/27</span>\n          <span class=\"\">18:30</span>",
  );
  const second = await runCsiSync({
    client: client(moved),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    previous: first.snapshot,
    overrides: { protectedMatchKeys: [protectedKey] },
    now: new Date("2026-11-02T09:00:00.000Z"),
  });

  const protectedIntent = second.plan.matches.find((intent) => intent.key === protectedKey);
  assert.ok(protectedIntent);
  assert.equal(protectedIntent.action, "skip-protected");
  assert.equal(protectedIntent.publication, "none");
});

test("live pipeline: a source URL outside the allowlist is refused before any request", async () => {
  const calls: string[] = [];
  await assert.rejects(
    runCsiSync({
      client: client(fixture("csi-live/group-page.html"), calls),
      config: defaultCsiSourceConfig(),
      locator: locator({ url: "https://csi.example.evil/26/C203/" }),
      profile: CSI_PROFILE_LIVE_V1,
      now: NOW,
    }),
    (error: unknown) => isIntegrationError(error),
  );
  assert.equal(calls.length, 0);
});

test("live pipeline: an acquisition timeout surfaces as a retryable error, not a partial snapshot", async () => {
  const failing: DocumentClient = {
    async acquire(): Promise<AcquiredDocument> {
      const error = new Error("timed out");
      void error;
      const { IntegrationError } = await import("../src/errors.js");
      throw new IntegrationError("timeout", "Source did not answer within the timeout", { retryable: true });
    },
    stopReason: () => null,
    clearCache() {},
  };
  await assert.rejects(
    runCsiSync({
      client: failing,
      config: defaultCsiSourceConfig(),
      locator: locator(),
      profile: CSI_PROFILE_LIVE_V1,
      now: NOW,
    }),
    (error: unknown) => isIntegrationError(error) && error.code === "timeout",
  );
});

test("live pipeline: the assessment reports what the page actually contained", async () => {
  const html = fixture("csi-live/group-page.html");
  const result = await runCsiSync({
    client: client(html),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
  });
  assert.equal(result.assessment.outcome, "ok");
  assert.equal(result.assessment.importable, true);
  assert.deepEqual(result.assessment.sections, { teams: "present", matches: "present", standings: "present" });
});

test("live pipeline: a page that lost its structure is reported as drift, not as an empty group", async () => {
  const result = await runCsiSync({
    client: client("<html><body><div class=\"brand\">CSI</div></body></html>"),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
  });
  assert.equal(result.assessment.outcome, "html-drift");
  assert.equal(result.assessment.importable, false);
  assert.equal(result.snapshot.matches.length, 0);
});

test("live pipeline: provenance ties the plan to the configured selection", async () => {
  const html = fixture("csi-live/group-page.html");
  const { createCsiSourceSelection } = await import("../src/csi/selection.js");
  const { CSI_SOURCE_POLICY } = await import("../src/security/url-policy.js");
  const { selection } = createCsiSourceSelection(
    {
      seasonLabel: "2026/27",
      seasonSegment: "26",
      regionSlug: "Lombardia",
      committeeSlug: "Bergamo",
      disciplineSlug: "Calcio-a-5",
      competitionSegment: "C203",
      groupUrl: GROUP_URL,
      timeZone: "Europe/Rome",
    },
    CSI_SOURCE_POLICY,
  );

  const result = await runCsiSync({
    client: client(html),
    config: defaultCsiSourceConfig(),
    locator: locator(),
    profile: CSI_PROFILE_LIVE_V1,
    now: NOW,
    selection,
    sourceLabel: "CSI Live — Bergamo",
  });

  assert.equal(result.plan.provenance.groupKey, selection.groupKey);
  assert.equal(result.plan.provenance.sourceLabel, "CSI Live — Bergamo");
  assert.ok(!result.plan.provenance.sourceUrl.includes("RklYVFVSRUdST1VQ"));
  assert.equal(result.plan.provenance.parserProfile.id, CSI_PROFILE_LIVE_V1.id);
});
