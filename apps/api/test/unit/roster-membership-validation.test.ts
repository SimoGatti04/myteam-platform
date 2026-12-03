import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isRosterMembershipPeriodOrdered,
  isRosterMembershipWithinSeason,
  isValidCalendarDate,
} from "../../src/domain/roster-membership-validation.js";

test("calendar date validation preserves strict date-only and real-day semantics", () => {
  assert.equal(isValidCalendarDate("2024-02-29"), true);
  assert.equal(isValidCalendarDate("2023-02-29"), false);
  assert.equal(isValidCalendarDate("2024-04-31"), false);
  assert.equal(isValidCalendarDate("2024-13-01"), false);
  assert.equal(isValidCalendarDate("2024-02-29T00:00:00Z"), false);
});

test("membership periods allow null and inclusive equal dates but reject an inverted range", () => {
  assert.equal(isRosterMembershipPeriodOrdered("2026-08-01", null), true);
  assert.equal(isRosterMembershipPeriodOrdered("2026-08-01", "2026-08-01"), true);
  assert.equal(isRosterMembershipPeriodOrdered("2026-08-02", "2026-08-01"), false);
});

test("season bounds remain inclusive and reject only the existing out-of-season cases", () => {
  const startsOn = "2026-08-01";
  const endsOn = "2027-07-31";
  assert.equal(isRosterMembershipWithinSeason(startsOn, endsOn, startsOn, endsOn), true);
  assert.equal(isRosterMembershipWithinSeason("2026-07-31", null, startsOn, endsOn), false);
  assert.equal(isRosterMembershipWithinSeason("2027-08-01", null, startsOn, endsOn), false);
  assert.equal(isRosterMembershipWithinSeason(startsOn, "2027-08-01", startsOn, endsOn), false);
  assert.equal(isRosterMembershipWithinSeason(startsOn, null, startsOn, endsOn), true);
  // The original season-bound check does not itself validate inverted periods.
  assert.equal(isRosterMembershipWithinSeason("2026-09-02", "2026-09-01", startsOn, endsOn), true);
});
