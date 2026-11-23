import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCutoffEligibility, isValidIanaTimeZone, zonedWallClockToUtc } from "../../src/platform/providers/provider-cutoff.js";

test("cutoff: an exact played_at_utc is compared directly, with no timezone needed", () => {
  const cutoff = new Date("2026-11-20T10:00:00.000Z");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedAtUtc: new Date("2026-11-20T10:00:00.000Z") }).decision, "eligible");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedAtUtc: new Date("2026-11-20T09:59:59.000Z") }).decision, "excluded");
});

test("cutoff: a date-only fact must straddle the binding day to be ambiguous", () => {
  const cutoff = new Date("2026-11-20T10:00:00.000Z");
  const sameDay = classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-20", timeZone: "Europe/Rome" });
  assert.equal(sameDay.decision, "ambiguous");
  assert.equal(sameDay.reasonCode, "cutoff_ambiguous");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-19", timeZone: "Europe/Rome" }).decision, "excluded");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-21", timeZone: "Europe/Rome" }).decision, "eligible");
});

test("cutoff: the extreme IANA zones stay coherent around the same cutoff instant", () => {
  const cutoff = new Date("2026-11-20T10:00:00.000Z");
  // Kiribati (+14) has already finished 2026-11-20 by 10:00Z; Baker Island (-12) has not started it.
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-20", timeZone: "Pacific/Kiritimati" }).decision, "excluded");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-20", timeZone: "Etc/GMT+12" }).decision, "eligible");
});

test("cutoff: a date-only fact on a DST transition day uses the real local midnights", () => {
  // Europe/Rome 2026-03-29: 00:00 CET (23:00Z on the 28th) and next midnight
  // 00:00 CEST (22:00Z on the 29th). A cutoff inside that window is ambiguous.
  const start = zonedWallClockToUtc(2026, 3, 29, 0, 0, "Europe/Rome");
  const end = zonedWallClockToUtc(2026, 3, 30, 0, 0, "Europe/Rome");
  assert.equal(start.toISOString(), "2026-03-28T23:00:00.000Z");
  assert.equal(end.toISOString(), "2026-03-29T22:00:00.000Z");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: new Date("2026-03-29T12:00:00.000Z"), playedOn: "2026-03-29", timeZone: "Europe/Rome" }).decision, "ambiguous");
  assert.equal(classifyCutoffEligibility({ cutoffUtc: new Date("2026-03-29T23:00:00.000Z"), playedOn: "2026-03-29", timeZone: "Europe/Rome" }).decision, "excluded");
});

test("cutoff: a missing or invalid timezone never falls back to the server zone", () => {
  const cutoff = new Date("2026-11-20T10:00:00.000Z");
  const missing = classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-21" });
  assert.equal(missing.decision, "unknown");
  assert.equal(missing.reasonCode, "cutoff_time_zone_missing");
  const invalid = classifyCutoffEligibility({ cutoffUtc: cutoff, playedOn: "2026-11-21", timeZone: "Mars/Olympus" });
  assert.equal(invalid.decision, "unknown");
  assert.equal(invalid.reasonCode, "cutoff_time_zone_invalid");
  const noDate = classifyCutoffEligibility({ cutoffUtc: cutoff });
  assert.equal(noDate.decision, "unknown");
  assert.equal(noDate.reasonCode, "cutoff_unknown");
});

test("cutoff: IANA validation accepts real zones and rejects junk", () => {
  assert.equal(isValidIanaTimeZone("Europe/Rome"), true);
  assert.equal(isValidIanaTimeZone("America/New_York"), true);
  assert.equal(isValidIanaTimeZone("UTC"), true);
  assert.equal(isValidIanaTimeZone("Not/AZone"), false);
  assert.equal(isValidIanaTimeZone(""), false);
});
