/**
 * A4.4 — forward-only cutoff eligibility. This module never falls back to the
 * server timezone: without an explicit, validated IANA time zone a date-only
 * fact is `unknown` and must not be applied.
 */
export type CutoffDecision = "eligible" | "excluded" | "ambiguous" | "unknown";

export interface CutoffInput {
  readonly cutoffUtc: Date;
  readonly playedAtUtc?: Date | null;
  /** Calendar date `YYYY-MM-DD` as published by the provider. */
  readonly playedOn?: string | null;
  readonly timeZone?: string | null;
}

export interface CutoffResult {
  readonly decision: CutoffDecision;
  readonly reasonCode: string | null;
}

export function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function offsetMsAt(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(instant);
  const fields: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") fields[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(fields.year), Number(fields.month) - 1, Number(fields.day),
    Number(fields.hour) % 24, Number(fields.minute), Number(fields.second),
  );
  return asUtc - instant.getTime();
}

/** Converts a wall-clock time in `timeZone` to UTC, resolving DST transitions. */
export function zonedWallClockToUtc(
  year: number, month: number, day: number, hour: number, minute: number, timeZone: string,
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const offset = offsetMsAt(new Date(guess), timeZone);
    const next = target - offset;
    if (next === guess) return new Date(next);
    guess = next;
  }
  return new Date(guess);
}

function nextDay(date: string): { year: number; month: number; day: number } {
  const parts = date.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const shift = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: shift.getUTCFullYear(), month: shift.getUTCMonth() + 1, day: shift.getUTCDate() };
}

export function classifyCutoffEligibility(input: CutoffInput): CutoffResult {
  const cutoff = input.cutoffUtc.getTime();
  if (!Number.isFinite(cutoff)) return { decision: "unknown", reasonCode: "cutoff_unknown" };

  if (input.playedAtUtc) {
    const played = input.playedAtUtc.getTime();
    if (!Number.isFinite(played)) return { decision: "unknown", reasonCode: "cutoff_unknown" };
    return played >= cutoff
      ? { decision: "eligible", reasonCode: null }
      : { decision: "excluded", reasonCode: null };
  }

  const playedOn = input.playedOn?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(playedOn)) {
    return { decision: "unknown", reasonCode: "cutoff_unknown" };
  }
  const timeZone = input.timeZone?.trim() ?? "";
  if (!timeZone) return { decision: "unknown", reasonCode: "cutoff_time_zone_missing" };
  if (!isValidIanaTimeZone(timeZone)) {
    return { decision: "unknown", reasonCode: "cutoff_time_zone_invalid" };
  }

  const dateParts = playedOn.split("-");
  const year = Number(dateParts[0]);
  const month = Number(dateParts[1]);
  const day = Number(dateParts[2]);
  const start = zonedWallClockToUtc(year, month, day, 0, 0, timeZone);
  const after = nextDay(playedOn);
  const end = zonedWallClockToUtc(after.year, after.month, after.day, 0, 0, timeZone);

  if (end.getTime() <= cutoff) return { decision: "excluded", reasonCode: null };
  if (start.getTime() >= cutoff) return { decision: "eligible", reasonCode: null };
  return { decision: "ambiguous", reasonCode: "cutoff_ambiguous" };
}
