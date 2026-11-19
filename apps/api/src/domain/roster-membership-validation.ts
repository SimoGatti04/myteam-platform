/** Returns whether a string is a real calendar date in YYYY-MM-DD form. */
export function isValidCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Mirrors the existing inclusive, ISO-date lexical ordering for membership periods. */
export function isRosterMembershipPeriodOrdered(activeFrom: string, activeUntil: string | null): boolean {
  return !activeUntil || activeUntil >= activeFrom;
}

/** Season bounds are inclusive; an open-ended membership has no end bound to check. */
export function isRosterMembershipWithinSeason(
  activeFrom: string,
  activeUntil: string | null,
  seasonStartsOn: string,
  seasonEndsOn: string,
): boolean {
  return !(
    activeFrom < seasonStartsOn ||
    activeFrom > seasonEndsOn ||
    (activeUntil !== null && activeUntil > seasonEndsOn)
  );
}
