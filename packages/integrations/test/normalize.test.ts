import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isPhasePlaceholderTeamName,
  normalizeTeamName,
  parseMatchdayLabel,
  parseInteger,
  parsePublishedDate,
  parsePublishedTime,
  parseScore,
  seasonLabelFromSegment,
  toIsoKickoff,
  tokenSimilarity,
} from "../src/csi/normalize.js";

test("season labels follow the configured convention, overrides always win", () => {
  assert.equal(seasonLabelFromSegment("25", "start-year"), "2025/26");
  assert.equal(seasonLabelFromSegment("25", "end-year"), "2024/25");
  assert.equal(seasonLabelFromSegment("2025", "start-year"), "2025/26");
  assert.equal(seasonLabelFromSegment("25", "explicit"), null);
  assert.equal(seasonLabelFromSegment("25", "explicit", { "25": "2025/26" }), "2025/26");
  assert.equal(seasonLabelFromSegment("25", "start-year", { "25": "2024/25" }), "2024/25");
  assert.equal(seasonLabelFromSegment("xx", "start-year"), null);
});

test("kickoff ISO conversion honours Europe/Rome DST", () => {
  assert.equal(toIsoKickoff("2025-10-11", "16:30", "Europe/Rome"), "2025-10-11T16:30:00+02:00");
  assert.equal(toIsoKickoff("2025-12-06", "18:00", "Europe/Rome"), "2025-12-06T18:00:00+01:00");
  assert.equal(toIsoKickoff("2026-03-29", "03:30", "Europe/Rome"), "2026-03-29T03:30:00+02:00");
  assert.equal(toIsoKickoff("2025-10-11", null, "Europe/Rome"), "2025-10-11T00:00:00+02:00");
});

test("impossible dates and times are rejected instead of rolled over", () => {
  assert.equal(toIsoKickoff("2025-02-31", "18:00", "Europe/Rome"), null);
  assert.equal(toIsoKickoff("2025-10-11", "25:00", "Europe/Rome"), null);
  assert.equal(parsePublishedDate("31/02/2025"), null);
  assert.equal(parsePublishedDate("29/02/2024"), "2024-02-29");
  assert.equal(parsePublishedDate("11.10.25"), "2025-10-11");
  assert.equal(parsePublishedTime("18.30"), "18:30");
  assert.equal(parsePublishedTime(""), null);
});

test("scores and integers parse defensively", () => {
  assert.deepEqual(parseScore("3 - 1"), { home: 3, away: 1 });
  assert.deepEqual(parseScore("2–2"), { home: 2, away: 2 });
  assert.equal(parseScore("rinviata"), null);
  assert.equal(parseInteger("+12"), 12);
  assert.equal(parseInteger("-4"), -4);
  assert.equal(parseInteger(""), null);
});

test("team names are compared without legal forms or diacritics", () => {
  assert.equal(normalizeTeamName("A.S.D. Squadra  Alfa"), "squadra alfa");
  assert.equal(normalizeTeamName("Polisportiva Città di Bergamo"), "polisportiva citta di bergamo");
  assert.ok(tokenSimilarity("Squadra Alfa", "Squadra Alfa") === 1);
  assert.ok(tokenSimilarity("Squadra Alfa", "Squadra Beta") < 0.6);
});

test("matchday labels keep the repeated-phase qualifier instead of collapsing it", () => {
  // Lecco numbers both phases from 1 and prints `2ª Andata giornata 1`: dropping
  // the ordinal would merge two different rounds under matchday 1.
  assert.deepEqual(parseMatchdayLabel("2ª Andata giornata 1"), { phase: "andata", matchday: 1, qualifier: "2ª" });
  assert.deepEqual(parseMatchdayLabel("1ª Ritorno giornata 12"), { phase: "ritorno", matchday: 12, qualifier: "1ª" });
  assert.deepEqual(parseMatchdayLabel("Andata giornata 3"), { phase: "andata", matchday: 3, qualifier: null });
  assert.deepEqual(parseMatchdayLabel("Giornata 9"), { phase: null, matchday: 9, qualifier: null });
  assert.equal(parseMatchdayLabel("da definire"), null);
});

test("bracket phase labels are recognised as placeholders, not as team names", () => {
  // Real page (Carpi, Emilia-Romagna): the bracket round is published with the
  // source's own labels, so those sides are not "unknown teams".
  assert.equal(isPhasePlaceholderTeamName("1^ Andata"), true);
  assert.equal(isPhasePlaceholderTeamName("7^ Ritorno"), true);
  assert.equal(isPhasePlaceholderTeamName("12^ Andata"), true);
  assert.equal(isPhasePlaceholderTeamName("1ª Andata"), true);
  assert.equal(isPhasePlaceholderTeamName("Andata"), false);
  assert.equal(isPhasePlaceholderTeamName("Mondial Carpi Garpez Futsal"), false);
});
