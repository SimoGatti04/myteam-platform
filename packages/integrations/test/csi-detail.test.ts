/**
 * Unit tests for the detail parsers. Synthetic markup is used ONLY for negative
 * paths (missing blocks, unsafe assets); real-data proof lives in
 * `csi-real-replay.test.ts` and is never inferred from these cases.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseMatchDetailPage, parseTeamDetailPage } from "../src/csi/detail.js";
import { CSI_MATCH_DETAIL_LIVE_V1, CSI_TEAM_DETAIL_LIVE_V1 } from "../src/csi/profile.js";

const CONTEXT = {
  baseUrl: "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/P2026208AA0103/",
  timeZone: "Europe/Rome",
  referenceDate: "2026-11-10",
};

test("a page without the match header yields nulls and a diagnostic, never placeholders", () => {
  const detail = parseMatchDetailPage("<html><body><h1>x</h1></body></html>", CONTEXT);
  assert.equal(detail.home.name, null);
  assert.equal(detail.away.name, null);
  assert.equal(detail.score, null);
  assert.equal(detail.kickoff, null);
  assert.equal(detail.venue, null);
  assert.equal(detail.resultStatus, "unknown");
  assert.ok(detail.diagnostics.some((item) => item.code === "detail_root_missing"));
});

test("a non-HTTPS crest is ignored instead of being mapped", () => {
  const html = `<html><body><div class="hero-gara">
    <div class="col-md-4"><span class="logo-squadra-24"><img src="http://insecure.example/crest.png"></span><a class="link-s-to-p" href="/26/Calcio-a-5/Lombardia/Bergamo/S0366/">Home</a></div>
    <div class="col-md-3"><span>1</span><span>-</span><span>0</span></div>
    <div class="col-md-4"><span class="logo-squadra-24"><img src="https://static.example/crest.png"></span><a class="link-s-to-p" href="/26/Calcio-a-5/Lombardia/Bergamo/S1874/">Away</a></div>
  </div></body></html>`;
  const detail = parseMatchDetailPage(html, CONTEXT);
  assert.equal(detail.home.logoUrl, null, "plain HTTP crest must be dropped");
  assert.equal(detail.away.logoUrl, "https://static.example/crest.png");
  assert.ok(detail.diagnostics.some((item) => item.code === "detail_logo_ignored"));
  assert.equal(detail.home.csiTeamId, "S0366");
});

test("a published score is never promoted above unmarked", () => {
  const html = `<html><body><div class="hero-gara">
    <div class="col-md-4"><a class="link-s-to-p" href="/26/x/S0366/">Home</a></div>
    <div class="col-md-3"><span class="text-danger">12</span><span>-</span><span class="text-danger">4</span></div>
    <div class="col-md-4"><a class="link-s-to-p" href="/26/x/S1874/">Away</a></div>
  </div></body></html>`;
  const detail = parseMatchDetailPage(html, CONTEXT);
  assert.deepEqual(detail.score, { home: 12, away: 4 });
  // Colour styling is not homologation: status stays unmarked.
  assert.equal(detail.resultStatus, "unmarked");
  assert.notEqual(detail.resultStatus, "official");
  assert.match(detail.csiMatchId ?? "", /^P2026208AA0103$/);
});

test("a match code that contradicts the URL id is flagged, not silently accepted", () => {
  const html = `<html><body><div class="hero-gara">
    <div class="col-md-4"><a class="link-s-to-p" href="/26/x/S0366/">Home</a></div>
    <div class="col-md-3"><span>1</span><span>-</span><span>0</span></div>
    <div class="col-md-4"><a class="link-s-to-p" href="/26/x/S1874/">Away</a></div>
    <div class="d-flex flex-column w-100"><span>Codice gara:</span><span>9999999ZZ9999</span></div>
  </div></body></html>`;
  const detail = parseMatchDetailPage(html, { ...CONTEXT, profile: CSI_MATCH_DETAIL_LIVE_V1 });
  assert.equal(detail.publishedMatchCode, "9999999ZZ9999");
  assert.ok(detail.diagnostics.some((item) => item.code === "detail_match_code_mismatch"));
});

test("a team page without identity publishes nulls plus team_detail_identity_missing", () => {
  const detail = parseTeamDetailPage("<html><body><h2>x</h2></body></html>", {
    baseUrl: "https://live.centrosportivoitaliano.it/25/Calcio-a-5/Lombardia/Bergamo/S724/",
    timeZone: "Europe/Rome",
    referenceDate: "2026-11-10",
    profile: CSI_TEAM_DETAIL_LIVE_V1,
  });
  assert.equal(detail.name, null);
  assert.equal(detail.coverImageUrl, null);
  assert.equal(detail.csiTeamId, "S724");
  assert.ok(detail.diagnostics.some((item) => item.code === "team_detail_identity_missing"));
});
