/**
 * A4.5 — apply attested calendar facts from one stored provider snapshot.
 *
 * Rules implemented here follow the approved provider CSI policy A4.5:
 *  - provider results and events remain candidates until an Admin confirms
 *    them in the individual match detail;
 *  - the LIVE owner must have released the match (no active session);
 *  - each schedule field respects Admin authority and late-binding protection;
 *  - archived matches are not recreated or updated by a provider snapshot.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { isUsableCsiCrestUrl } from "@myteam/integrations";
import type { ProviderEventSide } from "./provider-matchday.js";
import { syncScorePlaceholderGoals } from "../score-placeholder-goals.js";

export type ProviderSupport = "complete" | "incomplete" | "unsupported";

export interface ProviderEventFact {
  readonly ref: string;
  readonly side: ProviderEventSide;
  readonly subtype: string | null;
  readonly period: number | null;
  readonly minute: number | null;
  readonly personRef: string | null;
  readonly personName: string | null;
}

/**
 * A4.5a point 2: the legacy `{team,opponent}` shape stays for our oriented
 * matches; the new `{homeRef,awayRef,homeScore,awayScore}` shape can represent
 * third-party matches without inventing a team/opponent orientation.
 */
export type ProviderScoreFact =
  | { readonly team: number; readonly opponent: number }
  | { readonly homeRef: string; readonly awayRef: string; readonly homeScore: number; readonly awayScore: number };

export interface ProviderMatchFacts {
  readonly matchRef: string;
  /** Provider-attested Core status. Omission keeps the stored status. */
  readonly status: "scheduled" | "completed" | null;
  readonly officiality: "confirmed" | "unconfirmed" | "unknown" | null;
  /** Provider-attested round identity. The pair is always present or absent together. */
  readonly matchdayPhase: "andata" | "ritorno" | null;
  readonly matchdayNumber: number | null;
  /** Certain effective kickoff instant, only when the provider attests it. */
  readonly playedAtUtc: string | null;
  /** Effective (played) calendar date, date-only. */
  readonly playedOn: string | null;
  /** Attested calendar date; omission or null keeps the stored value. */
  readonly scheduledDate: string | null;
  /** Attested calendar time `HH:MM`; omission or null keeps the stored value. */
  readonly scheduledTime: string | null;
  /** Attested venue name; omission or null keeps the stored value. */
  readonly venue: string | null;
  readonly score: ProviderScoreFact | null;
  readonly manifest: Readonly<Record<"score" | "goal" | "yellow_card" | "red_card", ProviderSupport | null>>;
  readonly events: Readonly<Record<"goal" | "yellow_card" | "red_card", readonly ProviderEventFact[]>>;
}

const SUPPORTS = new Set<ProviderSupport>(["complete", "incomplete", "unsupported"]);
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

function isValidDateOnly(value: string): boolean {
  const match = DATE_ONLY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function parseOptionalDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !isValidDateOnly(value.trim())) invalid();
  return value.trim();
}

function parseOptionalTime(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !TIME_RE.test(value.trim())) invalid();
  return value.trim();
}

function parseOptionalVenue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 240) invalid();
  return trimmed;
}

function parseOptionalStatus(value: unknown): ProviderMatchFacts["status"] {
  if (value === undefined || value === null) return null;
  if (value !== "scheduled" && value !== "completed") invalid();
  return value;
}

function parseOptionalInstant(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid();
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) invalid();
  return instant.toISOString();
}

function parseMatchdayPair(
  phaseRaw: unknown,
  numberRaw: unknown,
): { matchdayPhase: "andata" | "ritorno" | null; matchdayNumber: number | null } {
  const phaseAbsent = phaseRaw === undefined || phaseRaw === null;
  const numberAbsent = numberRaw === undefined || numberRaw === null;
  if (phaseAbsent && numberAbsent) return { matchdayPhase: null, matchdayNumber: null };
  if (phaseAbsent || numberAbsent) invalid();
  if (phaseRaw !== "andata" && phaseRaw !== "ritorno") invalid();
  if (typeof numberRaw !== "number" || !Number.isInteger(numberRaw) || numberRaw < 1 || numberRaw > 999) invalid();
  return { matchdayPhase: phaseRaw, matchdayNumber: numberRaw };
}

const EVENT_KINDS = ["goal", "yellow_card", "red_card"] as const;
type EventKind = (typeof EVENT_KINDS)[number];

function invalid(): never {
  throw new Error("provider_snapshot_invalid");
}

function parseSupport(value: unknown): ProviderSupport | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !SUPPORTS.has(value as ProviderSupport)) invalid();
  return value as ProviderSupport;
}

function parseEventFact(raw: unknown): ProviderEventFact {
  if (!raw || typeof raw !== "object") invalid();
  const entry = raw as Record<string, unknown>;
  if (typeof entry.ref !== "string" || !entry.ref.trim()) invalid();
  if (entry.side !== "team" && entry.side !== "opponent") invalid();
  const subtype = entry.subtype === undefined || entry.subtype === null ? null : entry.subtype;
  if (subtype !== null && !["regular", "penalty", "own_goal"].includes(subtype as string)) invalid();
  const period = entry.period === undefined || entry.period === null ? null : entry.period;
  if (period !== null && (typeof period !== "number" || !Number.isInteger(period) || period <= 0)) invalid();
  const minute = entry.minute === undefined || entry.minute === null ? null : entry.minute;
  if (minute !== null && (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0)) invalid();
  return {
    ref: entry.ref.trim(),
    side: entry.side,
    subtype: subtype as string | null,
    period: period as number | null,
    minute: minute as number | null,
    personRef: typeof entry.personRef === "string" && entry.personRef.trim() ? entry.personRef.trim() : null,
    personName: typeof entry.personName === "string" && entry.personName.trim() ? entry.personName.trim() : null,
  };
}

/** Validates the optional `facts` extension of `normalizedData`. */
export function parseProviderFacts(data: unknown): ProviderMatchFacts[] {
  const raw = (data as { facts?: unknown } | null)?.facts;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalid();
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object") invalid();
    const fact = entry as Record<string, unknown>;
    if (typeof fact.matchRef !== "string" || !fact.matchRef.trim()) invalid();
    const officiality = fact.officiality === undefined || fact.officiality === null ? null : fact.officiality;
    if (officiality !== null && !["confirmed", "unconfirmed", "unknown"].includes(officiality as string)) invalid();
    const scoreRaw = fact.score;
    let score: ProviderScoreFact | null = null;
    if (scoreRaw !== undefined && scoreRaw !== null) {
      if (typeof scoreRaw !== "object" || Array.isArray(scoreRaw)) invalid();
      const value = scoreRaw as Record<string, unknown>;
      const hasHomeAway = value.homeRef !== undefined || value.awayRef !== undefined
        || value.homeScore !== undefined || value.awayScore !== undefined;
      const hasLegacy = value.team !== undefined || value.opponent !== undefined;
      if (hasHomeAway && hasLegacy) invalid();
      if (hasHomeAway) {
        if (typeof value.homeRef !== "string" || !value.homeRef.trim()) invalid();
        if (typeof value.awayRef !== "string" || !value.awayRef.trim()) invalid();
        if (value.homeRef.trim() === value.awayRef.trim()) invalid();
        if (typeof value.homeScore !== "number" || !Number.isInteger(value.homeScore)) invalid();
        if (typeof value.awayScore !== "number" || !Number.isInteger(value.awayScore)) invalid();
        if (value.homeScore < 0 || value.homeScore > 99 || value.awayScore < 0 || value.awayScore > 99) invalid();
        score = {
          homeRef: value.homeRef.trim(), awayRef: value.awayRef.trim(),
          homeScore: value.homeScore, awayScore: value.awayScore,
        };
      } else {
        if (typeof value.team !== "number" || typeof value.opponent !== "number") invalid();
        if (!Number.isInteger(value.team) || !Number.isInteger(value.opponent)) invalid();
        if (value.team < 0 || value.team > 99 || value.opponent < 0 || value.opponent > 99) invalid();
        score = { team: value.team, opponent: value.opponent };
      }
    }
    const manifestRaw = (fact.manifest ?? {}) as Record<string, unknown>;
    if (typeof manifestRaw !== "object" || Array.isArray(manifestRaw)) invalid();
    const eventsRaw = (fact.events ?? {}) as Record<string, unknown>;
    if (typeof eventsRaw !== "object" || Array.isArray(eventsRaw)) invalid();
    const events = {} as Record<EventKind, readonly ProviderEventFact[]>;
    for (const kind of EVENT_KINDS) {
      const list = eventsRaw[kind];
      if (list === undefined || list === null) {
        events[kind] = [];
        continue;
      }
      if (!Array.isArray(list)) invalid();
      events[kind] = list.map(parseEventFact);
    }
    const matchday = parseMatchdayPair(fact.matchdayPhase, fact.matchdayNumber);
    return {
      matchRef: fact.matchRef.trim(),
      status: parseOptionalStatus(fact.status),
      officiality: officiality as ProviderMatchFacts["officiality"],
      matchdayPhase: matchday.matchdayPhase,
      matchdayNumber: matchday.matchdayNumber,
      playedAtUtc: parseOptionalInstant(fact.playedAtUtc),
      playedOn: parseOptionalDate(fact.playedOn),
      scheduledDate: parseOptionalDate(fact.scheduledDate),
      scheduledTime: parseOptionalTime(fact.scheduledTime),
      venue: parseOptionalVenue(fact.venue),
      score,
      manifest: {
        score: parseSupport(manifestRaw.score),
        goal: parseSupport(manifestRaw.goal),
        yellow_card: parseSupport(manifestRaw.yellow_card),
        red_card: parseSupport(manifestRaw.red_card),
      },
      events,
    };
  });
}

export interface ApplySnapshotInput {
  readonly bindingId: string;
  readonly competitionId: string;
  readonly snapshotId: string;
  readonly providerId: string;
  readonly actorSubject: string;
}

export interface ApplySnapshotResult {
  readonly appliedMatches: number;
  readonly conflicts: number;
  readonly skipped: number;
}

interface LocalEventRow extends QueryResultRow {
  id: string; kind: string; credited_side: string; subtype: string | null;
  period: number | null; minute: number | null; subject_id: string | null;
  scorer_subject_id: string | null; player_id: string | null; source_kind: string;
}

async function writeAudit(
  client: PoolClient,
  actorSubject: string,
  entityType: string,
  entityId: string,
  operation: string,
  changes: Record<string, unknown>,
  sourceKind: "external_official" | "external_unofficial" = "external_official",
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events
      (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'provider_apply', $7::jsonb, clock_timestamp())`,
    [randomUUID(), entityType, entityId, operation, sourceKind, actorSubject, JSON.stringify(changes)],
  );
}

async function recordConflict(
  client: PoolClient,
  input: ApplySnapshotInput,
  matchId: string | null,
  category: string,
  reasonCode: string,
  candidateGroup: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO provider_conflicts
      (id, binding_id, snapshot_id, match_id, category, reason_code, candidate_group, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'pending')`,
    [randomUUID(), input.bindingId, input.snapshotId, matchId, category, reasonCode, JSON.stringify(candidateGroup)],
  );
}

interface AuthorityRow extends QueryResultRow {
  source_kind: string; is_admin_override: boolean; binding_id: string | null;
}

async function writeFieldAuthority(
  client: PoolClient,
  input: ApplySnapshotInput,
  matchId: string,
  field: string,
  options: {
    preBindingMatch: boolean;
    hasExistingValue: boolean;
    sourceKind?: "external_official" | "external_unofficial";
  },
): Promise<"allowed" | "admin_override_protected" | "pre_binding_value_protected"> {
  const current = await client.query<AuthorityRow>(
    `SELECT authority.source_kind, authority.is_admin_override, snapshot.binding_id
     FROM csi_field_authority authority
     LEFT JOIN provider_snapshots snapshot ON snapshot.id=authority.snapshot_id
     WHERE authority.entity_type='match' AND authority.entity_id=$1 AND authority.field_name=$2
     FOR UPDATE OF authority`,
    [matchId, field],
  );
  const authority = current.rows[0];
  if (authority?.is_admin_override || authority?.source_kind === "admin_entry"
      || authority?.source_kind === "admin_correction") return "admin_override_protected";
  // A late binding cannot replace a nonempty value that predates it. Once this
  // binding has filled an empty field, later snapshots from the same binding
  // may correct it. Admin authority above always wins regardless of time.
  if (options.preBindingMatch && options.hasExistingValue && authority?.binding_id !== input.bindingId) {
    return "pre_binding_value_protected";
  }
  const sourceKind = options.sourceKind ?? "external_official";
  await client.query(
    `INSERT INTO csi_field_authority
      (entity_type, entity_id, field_name, source_kind, source_reference, observed_at, is_admin_override, snapshot_id)
     VALUES ('match', $1, $2, $3, $4, now(), false, $5)
     ON CONFLICT (entity_type, entity_id, field_name) DO UPDATE
       SET source_kind=EXCLUDED.source_kind, source_reference=EXCLUDED.source_reference,
           observed_at=EXCLUDED.observed_at, snapshot_id=EXCLUDED.snapshot_id, updated_at=now()
       WHERE csi_field_authority.is_admin_override=false`,
    [matchId, field, sourceKind, input.snapshotId, input.snapshotId],
  );
  return "allowed";
}

interface MatchFieldState {
  status: string;
  matchday_phase: "andata" | "ritorno" | null;
  matchday_number: number | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  venue: string | null;
  played_on: string | null;
  played_at_utc: Date | null;
  schedule_revision: number;
}

interface ApplyState {
  readonly cl: PoolClient;
  readonly input: ApplySnapshotInput;
  readonly matchId: string;
  readonly matchRef: string;
  readonly preBindingMatch: boolean;
  applied: boolean;
  conflicts: number;
}

/**
 * Apply attested calendar, venue and effective-date facts independently of
 * result officiality. Omitted fields keep their stored value; Admin-owned
 * fields and nonempty values predating a late binding remain protected.
 */
async function applyAttestedMatchFields(
  client: PoolClient,
  input: ApplySnapshotInput,
  context: ApplyState,
  match: MatchFieldState,
  fact: ProviderMatchFacts,
): Promise<void> {
  if (fact.matchdayPhase !== null && fact.matchdayNumber !== null) {
    const authority = await writeFieldAuthority(client, input, context.matchId, "matchday", {
      preBindingMatch: context.preBindingMatch,
      hasExistingValue: match.matchday_phase !== null && match.matchday_number !== null,
    });
    if (authority !== "allowed") {
      await recordConflict(client, input, context.matchId, "matchday", authority, {
        matchRef: context.matchRef,
        snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (match.matchday_phase !== fact.matchdayPhase || match.matchday_number !== fact.matchdayNumber) {
      await client.query(
        "UPDATE matches SET matchday_phase=$2, matchday_number=$3, updated_at=now() WHERE id=$1",
        [context.matchId, fact.matchdayPhase, fact.matchdayNumber],
      );
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_matchday_applied", {
        before: { matchdayPhase: match.matchday_phase, matchdayNumber: match.matchday_number },
        after: { matchdayPhase: fact.matchdayPhase, matchdayNumber: fact.matchdayNumber },
        snapshotId: input.snapshotId,
      });
      context.applied = true;
    }
  }

  // Venue first: the calendar history row records the venue that is current
  // after this apply, and a venue-only change must not create a calendar row.
  let currentVenue = match.venue;
  let currentScheduledDate = match.scheduled_date;
  let currentScheduledTime = match.scheduled_time;
  let currentStatus = match.status;
  let currentScheduleRevision = match.schedule_revision;
  if (fact.venue !== null) {
    const authority = await writeFieldAuthority(client, input, context.matchId, "venue", {
      preBindingMatch: context.preBindingMatch, hasExistingValue: match.venue !== null,
    });
    if (authority !== "allowed") {
      await recordConflict(client, input, context.matchId, "venue", authority, {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (fact.venue !== match.venue) {
      currentScheduleRevision += 1;
      await client.query(
        "UPDATE matches SET venue=$2, schedule_revision=$3, updated_at=now() WHERE id=$1",
        [context.matchId, fact.venue, currentScheduleRevision],
      );
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_venue_applied", {
        before: { venue: match.venue }, after: { venue: fact.venue }, snapshotId: input.snapshotId,
      });
      currentVenue = fact.venue;
      context.applied = true;
    }
  }

  if (fact.scheduledDate !== null || fact.scheduledTime !== null) {
    {
      const tentativeDate = fact.scheduledDate ?? match.scheduled_date;
      const tentativeTime = fact.scheduledTime ?? match.scheduled_time;
      if (tentativeTime !== null && tentativeDate === null) {
        await recordConflict(client, input, context.matchId, "schedule", "scheduled_time_requires_date", {
          matchRef: context.matchRef, snapshotId: input.snapshotId,
        });
        context.conflicts += 1;
      } else {
        const dateAuthority = fact.scheduledDate === null
          ? null
          : await writeFieldAuthority(client, input, context.matchId, "scheduledDate", {
            preBindingMatch: context.preBindingMatch, hasExistingValue: match.scheduled_date !== null,
          });
        const timeAuthority = fact.scheduledTime === null
          ? null
          : await writeFieldAuthority(client, input, context.matchId, "scheduledTime", {
            preBindingMatch: context.preBindingMatch, hasExistingValue: match.scheduled_time !== null,
          });
        const dateAllowed = dateAuthority === "allowed";
        const timeAllowed = timeAuthority === "allowed";
        if ((fact.scheduledDate !== null && !dateAllowed) || (fact.scheduledTime !== null && !timeAllowed)) {
          const reason = dateAuthority && dateAuthority !== "allowed" ? dateAuthority : timeAuthority;
          await recordConflict(client, input, context.matchId, "schedule", reason ?? "pre_binding_value_protected", {
            matchRef: context.matchRef,
            blocked: [
              ...(fact.scheduledDate !== null && !dateAllowed ? ["scheduledDate"] : []),
              ...(fact.scheduledTime !== null && !timeAllowed ? ["scheduledTime"] : []),
            ],
            snapshotId: input.snapshotId,
          });
          context.conflicts += 1;
        }
        const tentativeDate = dateAllowed ? fact.scheduledDate : match.scheduled_date;
        const tentativeTime = timeAllowed ? fact.scheduledTime : match.scheduled_time;
        const shouldPromoteStatus = tentativeDate !== null
          && (match.status === "to_be_scheduled" || match.status === "unknown");
        const statusAuthority = shouldPromoteStatus
          ? await writeFieldAuthority(client, input, context.matchId, "status", {
            preBindingMatch: context.preBindingMatch, hasExistingValue: match.status !== null,
          })
          : null;
        if (statusAuthority !== null && statusAuthority !== "allowed") {
          await recordConflict(client, input, context.matchId, "schedule", statusAuthority, {
            matchRef: context.matchRef, blocked: ["status"], snapshotId: input.snapshotId,
          });
          context.conflicts += 1;
        }
        // A date cannot be written while the match remains `to_be_scheduled`.
        // If Admin authority blocks the status promotion, keep the whole
        // schedule unchanged instead of violating the database CHECK.
        const canApplySchedule = !shouldPromoteStatus || statusAuthority === "allowed";
        const nextDate = canApplySchedule ? tentativeDate : match.scheduled_date;
        const nextTime = canApplySchedule ? tentativeTime : match.scheduled_time;
        const nextStatus = shouldPromoteStatus && canApplySchedule ? "scheduled" : match.status;
        if (nextTime !== null && nextDate === null) {
          // The only field still allowed would leave a time without a date.
          await recordConflict(client, input, context.matchId, "schedule", "scheduled_time_requires_date", {
            matchRef: context.matchRef, snapshotId: input.snapshotId,
          });
          context.conflicts += 1;
        } else if (nextDate !== match.scheduled_date || nextTime !== match.scheduled_time || nextStatus !== match.status) {
          const nextRevision = currentScheduleRevision + 1;
          await client.query(
            `UPDATE matches
             SET scheduled_date=$2, scheduled_time=$3, schedule_revision=$4, status=$5, updated_at=now()
             WHERE id=$1`,
            [context.matchId, nextDate, nextTime, nextRevision, nextStatus],
          );
          await client.query(
            `INSERT INTO match_schedule_history
              (id, match_id, scheduled_at, scheduled_date, scheduled_time, venue,
               schedule_revision, status, source_kind, actor_subject, reason)
             VALUES ($1, $2,
               CASE WHEN $3::date IS NOT NULL AND $4::text IS NOT NULL
                 THEN (($3::date::text || ' ' || $4::text)::timestamp AT TIME ZONE 'Europe/Rome')
                 ELSE NULL END,
               $3::date, $4, $5, $6, $7, 'external_official', $8, 'provider_schedule_apply')`,
            [randomUUID(), context.matchId, nextDate, nextTime, currentVenue, nextRevision, nextStatus,
              `provider:${input.providerId}`],
          );
          await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_schedule_applied", {
            before: { scheduledDate: match.scheduled_date, scheduledTime: match.scheduled_time, status: match.status },
            after: { scheduledDate: nextDate, scheduledTime: nextTime, status: nextStatus },
            snapshotId: input.snapshotId,
          });
          currentScheduledDate = nextDate;
          currentScheduledTime = nextTime;
          currentStatus = nextStatus;
          currentScheduleRevision = nextRevision;
          context.applied = true;
        }
      }
    }
  }

  // A provider can attest that a match is completed independently from the
  // score. Keep the result itself out of the Core until Admin confirmation, but
  // do not leave a played match labelled as scheduled.
  const desiredStatus = fact.status ?? (
    currentScheduledDate !== null && (currentStatus === "unknown" || currentStatus === "to_be_scheduled")
      ? "scheduled"
      : null
  );
  const canPromoteToScheduled = desiredStatus === "scheduled"
    && (currentStatus === "to_be_scheduled" || currentStatus === "unknown")
    && currentScheduledDate !== null;
  const canComplete = desiredStatus === "completed" && currentStatus !== "completed";
  if (canPromoteToScheduled || canComplete) {
    const nextStatus = desiredStatus!;
    const authority = await writeFieldAuthority(client, input, context.matchId, "status", {
      preBindingMatch: context.preBindingMatch, hasExistingValue: match.status !== null,
    });
    if (authority !== "allowed") {
      await recordConflict(client, input, context.matchId, "status", authority, {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else {
      const nextRevision = currentScheduleRevision + 1;
      await client.query(
        `UPDATE matches SET status=$2, schedule_revision=$3, updated_at=now() WHERE id=$1`,
        [context.matchId, nextStatus, nextRevision],
      );
      await client.query(
        `INSERT INTO match_schedule_history
          (id, match_id, scheduled_at, scheduled_date, scheduled_time, venue,
           schedule_revision, status, source_kind, actor_subject, reason)
         VALUES ($1, $2,
           CASE WHEN $3::date IS NOT NULL AND $4::text IS NOT NULL
             THEN (($3::date::text || ' ' || $4::text)::timestamp AT TIME ZONE 'Europe/Rome')
             ELSE NULL END,
           $3::date, $4, $5, $6, $7, 'external_official', $8, 'provider_status_apply')`,
        [randomUUID(), context.matchId, currentScheduledDate, currentScheduledTime, currentVenue,
          nextRevision, nextStatus, `provider:${input.providerId}`],
      );
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_status_applied", {
        before: { status: currentStatus }, after: { status: nextStatus }, snapshotId: input.snapshotId,
      });
      currentScheduleRevision = nextRevision;
      context.applied = true;
    }
  }

  if (fact.playedOn !== null) {
    const authority = await writeFieldAuthority(client, input, context.matchId, "playedOn", {
      preBindingMatch: context.preBindingMatch, hasExistingValue: match.played_on !== null,
    });
    if (authority !== "allowed") {
      await recordConflict(client, input, context.matchId, "played_date", authority, {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (fact.playedOn !== match.played_on) {
      await client.query("UPDATE matches SET played_on=$2::date, updated_at=now() WHERE id=$1", [context.matchId, fact.playedOn]);
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_played_date_applied", {
        before: { playedOn: match.played_on }, after: { playedOn: fact.playedOn }, snapshotId: input.snapshotId,
      });
      context.applied = true;
    }
  }

  if (fact.playedAtUtc !== null) {
    const instant = new Date(fact.playedAtUtc);
    const authority = await writeFieldAuthority(client, input, context.matchId, "playedAtUtc", {
      preBindingMatch: context.preBindingMatch, hasExistingValue: match.played_at_utc !== null,
    });
    if (authority !== "allowed") {
      await recordConflict(client, input, context.matchId, "played_at", authority, {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (match.played_at_utc === null || match.played_at_utc.getTime() !== instant.getTime()) {
      await client.query("UPDATE matches SET played_at_utc=$2, updated_at=now() WHERE id=$1", [context.matchId, instant.toISOString()]);
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_played_instant_applied", {
        before: { playedAtUtc: match.played_at_utc?.toISOString() ?? null },
        after: { playedAtUtc: instant.toISOString() },
        snapshotId: input.snapshotId,
      });
      context.applied = true;
    }
  }
}

interface MatchScoreState {
  home_participant_id: string | null;
  away_participant_id: string | null;
  our_participant_id: string | null;
}

/**
 * Apply any complete, numeric provider score for immediate public use while
 * preserving CSI officiality in its source kind. Admin-owned results always win.
 */
async function applyProviderScore(
  client: PoolClient,
  input: ApplySnapshotInput,
  context: ApplyState,
  match: MatchScoreState,
  fact: ProviderMatchFacts,
): Promise<void> {
  if (fact.manifest.score !== "complete" || fact.score === null) return;
  const sourceKind = fact.officiality === "confirmed" ? "external_official" : "external_unofficial";
  let target: {
    homeScore: number | null; awayScore: number | null;
    teamScore: number | null; opponentScore: number | null;
  } | null = null;
  let orientationError: string | null = null;
  if ("homeRef" in fact.score) {
    const links = await client.query<{ external_ref: string; internal_id: string }>(
      `SELECT external_ref, internal_id FROM provider_external_links
       WHERE binding_id=$1 AND entity_kind='participant' AND external_ref = ANY($2::text[])`,
      [input.bindingId, [fact.score.homeRef, fact.score.awayRef]],
    );
    const byRef = new Map(links.rows.map((row) => [row.external_ref, row.internal_id]));
    const homeId = byRef.get(fact.score.homeRef) ?? null;
    const awayId = byRef.get(fact.score.awayRef) ?? null;
    if (!homeId || !awayId || homeId === awayId
      || homeId !== match.home_participant_id || awayId !== match.away_participant_id) {
      orientationError = "score_participant_orientation_mismatch";
    } else {
      const ourId = match.our_participant_id;
      target = {
        homeScore: fact.score.homeScore,
        awayScore: fact.score.awayScore,
        teamScore: ourId === homeId ? fact.score.homeScore : ourId === awayId ? fact.score.awayScore : null,
        opponentScore: ourId === homeId ? fact.score.awayScore : ourId === awayId ? fact.score.homeScore : null,
      };
    }
  } else {
    const ourId = match.our_participant_id;
    const isHome = ourId !== null && ourId === match.home_participant_id;
    const isAway = ourId !== null && ourId === match.away_participant_id;
    if (!isHome && !isAway) {
      orientationError = "score_legacy_third_party_unsupported";
    } else {
      target = {
        homeScore: isHome ? fact.score.team : fact.score.opponent,
        awayScore: isHome ? fact.score.opponent : fact.score.team,
        teamScore: fact.score.team,
        opponentScore: fact.score.opponent,
      };
    }
  }
  if (!target) {
    await recordConflict(client, input, context.matchId, "score", orientationError ?? "score_orientation_unresolved", {
      matchRef: fact.matchRef, snapshotId: input.snapshotId,
    });
    context.conflicts += 1;
    return;
  }

  const stored = await client.query<{
    team_score: number | null; opponent_score: number | null;
    home_score: number | null; away_score: number | null;
    source_kind: "external_official" | "external_unofficial" | "admin_entry" | "admin_correction";
  }>(
    "SELECT team_score, opponent_score, home_score, away_score, source_kind FROM match_results WHERE match_id=$1 FOR UPDATE",
    [context.matchId],
  );
  const before = stored.rows[0] ?? null;
  const authority = await writeFieldAuthority(client, input, context.matchId, "result", {
    preBindingMatch: context.preBindingMatch, hasExistingValue: before !== null,
    sourceKind,
  });
  if (authority !== "allowed") {
    await recordConflict(client, input, context.matchId, "score", authority, {
      matchRef: fact.matchRef, snapshotId: input.snapshotId,
    });
    context.conflicts += 1;
    return;
  }
  const changed = !before
    || before.team_score !== target.teamScore
    || before.opponent_score !== target.opponentScore
    || before.home_score !== target.homeScore
    || before.away_score !== target.awayScore
    || before.source_kind !== sourceKind;
  if (changed) {
    await client.query(
      `INSERT INTO match_results
        (match_id, team_score, opponent_score, home_score, away_score, source_kind, recorded_by, source_reference, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (match_id) DO UPDATE
         SET team_score=EXCLUDED.team_score, opponent_score=EXCLUDED.opponent_score,
             home_score=EXCLUDED.home_score, away_score=EXCLUDED.away_score,
             source_kind=EXCLUDED.source_kind, recorded_by=EXCLUDED.recorded_by,
             source_reference=EXCLUDED.source_reference, observed_at=EXCLUDED.observed_at,
             revision=match_results.revision + 1, updated_at=now()`,
      [context.matchId, target.teamScore, target.opponentScore, target.homeScore, target.awayScore, sourceKind,
        `provider:${input.providerId}`, input.snapshotId],
    );
    await writeAudit(client, input.actorSubject, "match_result", context.matchId, "provider_result_applied", {
      before: before ? {
        team: before.team_score, opponent: before.opponent_score,
        home: before.home_score, away: before.away_score,
      } : null,
      after: {
        team: target.teamScore, opponent: target.opponentScore,
        home: target.homeScore, away: target.awayScore,
      },
      snapshotId: input.snapshotId,
      officiality: fact.officiality,
    }, sourceKind);
  }

  // Keep score-derived goals aligned even when a later daily snapshot repeats
  // the same score. Admin-corrected events count as detailed goals, so their
  // period/minute and any player assignment survive placeholder reconciliation.
  const placeholders = target.teamScore === null
    ? { inserted: 0, retired: 0 }
    : await syncScorePlaceholderGoals(client, context.matchId, input.actorSubject);
  if (placeholders.inserted > 0 || placeholders.retired > 0) {
    await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_score_goals_synchronized", {
      snapshotId: input.snapshotId,
      inserted: placeholders.inserted,
      retired: placeholders.retired,
    }, sourceKind);
  }
  context.applied = context.applied || changed || placeholders.inserted > 0 || placeholders.retired > 0;
}

async function applyMatchFact(
  pool: Pool,
  input: ApplySnapshotInput,
  fact: ProviderMatchFacts,
  snapshot: { validAcquisition: boolean },
  binding: { cutoffUtc: Date; timeZone: string | null },
): Promise<{ applied: boolean; conflicts: number; skipped: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const link = await client.query<{ internal_id: string | null }>(
      `SELECT internal_id FROM provider_external_links
       WHERE binding_id=$1 AND entity_kind='match' AND external_ref=$2 FOR UPDATE`,
      [input.bindingId, fact.matchRef],
    );
    const matchId = link.rows[0]?.internal_id ?? null;
    if (!matchId) {
      await recordConflict(client, input, null, "match", "match_link_missing", { matchRef: fact.matchRef });
      await client.query("COMMIT");
      return { applied: false, conflicts: 1, skipped: true };
    }
    const match = await client.query<{
      status: string; season_id: string;
      created_at: Date; archived_at: Date | null;
      home_participant_id: string | null; away_participant_id: string | null;
      our_participant_id: string | null;
      matchday_phase: "andata" | "ritorno" | null; matchday_number: number | null;
      scheduled_date: string | null; scheduled_time: string | null; venue: string | null;
      played_on: string | null; played_at_utc: Date | null; schedule_revision: number;
    }>(
      `SELECT m.status, m.season_id, m.created_at, m.archived_at,
              m.home_participant_id, m.away_participant_id, c.our_participant_id,
              m.matchday_phase, m.matchday_number,
              m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue,
              m.played_on::text AS played_on, m.played_at_utc, m.schedule_revision
       FROM matches m JOIN competitions c ON c.id=m.competition_id
       WHERE m.id=$1 FOR UPDATE OF m`,
      [matchId],
    );
    const matchRow = match.rows[0];
    if (!matchRow) throw new Error("provider_match_missing");
    if (matchRow.archived_at !== null) {
      await client.query("COMMIT");
      return { applied: false, conflicts: 0, skipped: true };
    }

    const live = await client.query("SELECT 1 FROM live_sessions WHERE match_id=$1 AND state='active' LIMIT 1", [matchId]);
    if (live.rowCount) {
      await recordConflict(client, input, matchId, "match", "live_session_active", {
        matchRef: fact.matchRef, status: matchRow.status,
      });
      await client.query("COMMIT");
      return { applied: false, conflicts: 1, skipped: true };
    }

    if (!snapshot.validAcquisition) {
      await client.query("COMMIT");
      return { applied: false, conflicts: 0, skipped: true };
    }

    const preBindingMatch = matchRow.created_at.getTime() < binding.cutoffUtc.getTime();
    const fieldState: MatchFieldState = {
      status: matchRow.status,
      matchday_phase: matchRow.matchday_phase,
      matchday_number: matchRow.matchday_number,
      scheduled_date: matchRow.scheduled_date,
      scheduled_time: matchRow.scheduled_time,
      venue: matchRow.venue,
      played_on: matchRow.played_on,
      played_at_utc: matchRow.played_at_utc,
      schedule_revision: matchRow.schedule_revision,
    };
    const fieldContext: ApplyState = {
      cl: client, input, matchId, matchRef: fact.matchRef, preBindingMatch,
      applied: false, conflicts: 0,
    };
    await applyAttestedMatchFields(client, input, fieldContext, fieldState, fact);
    // Complete provider scores feed Public/standings; officiality remains in
    // provenance, and explicit Admin values always win.
    await applyProviderScore(client, input, fieldContext, matchRow, fact);
    if (fieldContext.applied) {
      await client.query("UPDATE provider_bindings SET last_successful_snapshot_id=$2 WHERE id=$1", [
        input.bindingId, input.snapshotId,
      ]);
    }
    await client.query("COMMIT");
    return { applied: fieldContext.applied, conflicts: fieldContext.conflicts, skipped: false };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function applyProviderSnapshot(
  pool: Pool,
  input: ApplySnapshotInput,
): Promise<ApplySnapshotResult> {
  const snapshot = await pool.query<{ valid_acquisition: boolean; normalized_data: unknown }>(
    "SELECT valid_acquisition, normalized_data FROM provider_snapshots WHERE id=$1",
    [input.snapshotId],
  );
  const row = snapshot.rows[0];
  if (!row) throw new Error("provider_snapshot_not_found");
  const binding = await pool.query<{ cutoff_at_utc: Date; time_zone: string | null; competition_id: string }>(
    "SELECT cutoff_at_utc, time_zone, competition_id FROM provider_bindings WHERE id=$1",
    [input.bindingId],
  );
  const bindingRow = binding.rows[0];
  if (!bindingRow) throw new Error("provider_binding_not_found");
  if (bindingRow.competition_id !== input.competitionId) throw new Error("provider_binding_scope_mismatch");

  const facts = parseProviderFacts(row.normalized_data);
  await repairParticipantLinksAndCrests(pool, input, row.normalized_data);
  let appliedMatches = 0;
  let conflicts = 0;
  for (const fact of facts) {
    // Each match is independent: one failing match never blocks the others.
    const outcome = await applyMatchFact(pool, input, fact, {
      validAcquisition: row.valid_acquisition,
    }, { cutoffUtc: bindingRow.cutoff_at_utc, timeZone: bindingRow.time_zone });
    if (outcome.applied) appliedMatches += 1;
    conflicts += outcome.conflicts;
  }
  return { appliedMatches, conflicts, skipped: facts.length - appliedMatches };
}

/**
 * Participant links and crests are presentation metadata, not sport facts.
 * This repair is intentionally idempotent: it heals only missing opponent
 * links and empty logo slots, so Admin-curated names and crests always win.
 * It also upgrades competitions imported before migration 0044, which still
 * carry participant IDs but no permanent opponent records.
 */
export async function repairParticipantLinksAndCrests(
  pool: Pool,
  input: ApplySnapshotInput,
  normalizedData: unknown,
): Promise<void> {
  if (input.providerId !== "csi-mobile") return;
  const raw = normalizedData as { participants?: unknown } | null;
  if (!raw || !Array.isArray(raw.participants)) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const competition = await client.query<{ our_participant_id: string | null }>(
      "SELECT our_participant_id FROM competitions WHERE id=$1 FOR UPDATE",
      [input.competitionId],
    );
    const ourParticipantId = competition.rows[0]?.our_participant_id ?? null;
    if (!ourParticipantId) {
      await client.query("COMMIT");
      return;
    }

    for (const entry of raw.participants) {
      if (!entry || typeof entry !== "object") continue;
      const { ref, logoRef } = entry as { ref?: unknown; logoRef?: unknown };
      if (typeof ref !== "string" || !ref) continue;
      const participant = await client.query<{
        id: string; display_name: string; logo_ref: string | null; opponent_id: string | null;
      }>(
        `SELECT id, display_name, logo_ref, opponent_id
         FROM competition_participants
         WHERE competition_id=$1 AND provider_key=$2 AND external_ref=$3
         FOR UPDATE`,
        [input.competitionId, input.providerId, ref],
      );
      const row = participant.rows[0];
      if (!row) continue;

      let opponentId = row.opponent_id;
      if (!opponentId && row.id !== ourParticipantId) {
        // Reuse one exact-name opponent when the match is unambiguous. This
        // avoids duplicating an existing Admin anagraphic record without ever
        // guessing between two homonymous clubs.
        const candidates = await client.query<{ id: string }>(
          `SELECT o.id
           FROM opponents o
           WHERE lower(btrim(o.name)) = lower(btrim($1))
             AND NOT EXISTS (
               SELECT 1 FROM competition_participants linked
               WHERE linked.opponent_id = o.id
             )
           ORDER BY o.id
           LIMIT 2`,
          [row.display_name],
        );
        opponentId = candidates.rows.length === 1
          ? candidates.rows[0]!.id
          : randomUUID();
        if (candidates.rows.length !== 1) {
          await client.query(
            "INSERT INTO opponents (id, name, crest_url) VALUES ($1, $2, NULL)",
            [opponentId, row.display_name],
          );
        }
        await client.query(
          "UPDATE competition_participants SET opponent_id=$2 WHERE id=$1 AND opponent_id IS NULL",
          [row.id, opponentId],
        );
        await writeAudit(client, input.actorSubject, "competition_participant", row.id,
          "provider_opponent_repaired", {
            opponentId: { before: row.opponent_id, after: opponentId },
            providerId: input.providerId,
            externalParticipantRef: ref,
          });
      }

      let usableLogo: string | null = null;
      if (typeof logoRef === "string" && isUsableCsiCrestUrl(logoRef)) usableLogo = logoRef;
      if (usableLogo && (!row.logo_ref || !row.logo_ref.trim())) {
        await client.query(
          "UPDATE competition_participants SET logo_ref=$2 WHERE id=$1 AND (logo_ref IS NULL OR btrim(logo_ref) = '')",
          [row.id, usableLogo],
        );
      }
      if (opponentId && usableLogo) {
        await client.query(
          "UPDATE opponents SET crest_url=$2 WHERE id=$1 AND (crest_url IS NULL OR btrim(crest_url) = '')",
          [opponentId, usableLogo],
        );
      }
      if (opponentId && row.id !== ourParticipantId) {
        await client.query(
          `UPDATE matches
           SET opponent_id=$2, updated_at=now()
           WHERE competition_id=$1 AND opponent_id IS NULL
             AND ((home_participant_id=$3 AND away_participant_id=$4)
               OR (away_participant_id=$3 AND home_participant_id=$4))`,
          [input.competitionId, opponentId, ourParticipantId, row.id],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface ConflictResolutionInput {
  readonly bindingId: string;
  readonly snapshotId: string;
  readonly providerId: string;
  readonly actorSubject: string;
  readonly matchId: string;
  readonly matchRef: string;
  readonly kind: EventKind;
  readonly providerRefs: readonly string[];
  readonly localEventIds: readonly string[];
  readonly assignments: ReadonlyArray<{ readonly providerRef: string; readonly localEventId: string }>;
  readonly retireLocalEventIds: readonly string[];
}

/**
 * A4.5 §6 — an admin resolution applies exactly the chosen items. The caller
 * owns the transaction and must already have re-checked the LIVE fence, cutoff
 * and CAS revision. Only refs/candidates listed in the conflict may be used.
 */
export async function applyConflictResolution(
  client: PoolClient,
  input: ConflictResolutionInput,
): Promise<{ applied: number }> {
  const facts = parseProviderFacts(
    (await client.query<{ normalized_data: unknown }>(
      "SELECT normalized_data FROM provider_snapshots WHERE id=$1",
      [input.snapshotId],
    )).rows[0]?.normalized_data,
  );
  const matchFact = facts.find((fact) => fact.matchRef === input.matchRef)
    ?? facts.find((fact) => fact.events[input.kind].some((event) => input.providerRefs.includes(event.ref)));
  if (!matchFact) throw new Error("provider_conflict_snapshot_mismatch");
  let applied = 0;

  for (const assignment of input.assignments) {
    if (!input.providerRefs.includes(assignment.providerRef)) throw new Error("provider_conflict_candidate_invalid");
    if (!input.localEventIds.includes(assignment.localEventId)) throw new Error("provider_conflict_candidate_invalid");
    const event = matchFact.events[input.kind].find((entry) => entry.ref === assignment.providerRef);
    if (!event) throw new Error("provider_conflict_candidate_invalid");
    const local = await client.query<LocalEventRow>(
      `SELECT id, kind, credited_side, subtype, period, minute, subject_id, scorer_subject_id, player_id, source_kind
       FROM match_events WHERE id=$1 AND match_id=$2 AND kind=$3 AND retired_at IS NULL FOR UPDATE`,
      [assignment.localEventId, input.matchId, input.kind],
    );
    const row = local.rows[0];
    if (!row) throw new Error("provider_conflict_candidate_invalid");
    await client.query(
      `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
       VALUES ($1, $2, 'event', $3, $4, 'confirmed', 1)
       ON CONFLICT (binding_id, entity_kind, external_ref) DO UPDATE
         SET internal_id=EXCLUDED.internal_id, status='confirmed', confidence=1, updated_at=now()`,
      [randomUUID(), input.bindingId, event.ref, row.id],
    );
    if (row.source_kind === "admin_entry" || row.source_kind === "admin_correction") continue;
    await client.query(
      `UPDATE match_events
       SET credited_side=$2, team_side=$2, subtype=$3, period=$4, minute=$5,
           source_kind='external_official', recorded_by=$6, updated_at=now()
       WHERE id=$1`,
      [row.id, event.side, event.subtype ?? row.subtype, event.period ?? row.period, event.minute ?? row.minute,
        `provider:${input.providerId}`],
    );
    await writeAudit(client, input.actorSubject, "match_event", row.id, "provider_conflict_resolved_assignment", {
      providerRef: event.ref, localEventId: row.id, kind: input.kind, snapshotId: input.snapshotId,
    });
    applied += 1;
  }

  for (const localEventId of input.retireLocalEventIds) {
    if (!input.localEventIds.includes(localEventId)) throw new Error("provider_conflict_candidate_invalid");
    const retired = await client.query(
      `UPDATE match_events
       SET retired_at=now(), retired_by=$2, retired_reason='provider_conflict_resolution'
       WHERE id=$1 AND match_id=$3 AND kind=$4 AND source_kind='live_command' AND retired_at IS NULL`,
      [localEventId, `admin:${input.actorSubject}`, input.matchId, input.kind],
    );
    if (!retired.rowCount) throw new Error("provider_conflict_candidate_invalid");
    await writeAudit(client, input.actorSubject, "match_event", localEventId, "provider_conflict_resolved_retirement", {
      kind: input.kind, snapshotId: input.snapshotId,
    });
    applied += 1;
  }
  await syncScorePlaceholderGoals(client, input.matchId, input.actorSubject);
  return { applied };
}
