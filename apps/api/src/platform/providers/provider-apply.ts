/**
 * A4.5 — apply one stored provider snapshot to the Core.
 *
 * Rules implemented here come from implementation/04-provider-csi.md §A4.5:
 *  - validity and officiality are separate; unofficial/unknown reports never
 *    mutate sport data;
 *  - the LIVE owner must have released the match (no active session);
 *  - per-field precedence is admin > provider official > LIVE;
 *  - a supported, complete category with an empty list means zero official
 *    events, unsupported/incomplete categories keep LIVE events untouched;
 *  - ambiguous components go to the conflict queue, certain subsets still apply;
 *  - score stays an autonomous field, never derived from goal counting.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { classifyCutoffEligibility } from "./provider-cutoff.js";
import {
  matchGroup,
  type MatchableCandidate,
  type MatchableFact,
  type ProviderEventSide,
} from "./provider-matchday.js";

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
  readonly officiality: "confirmed" | "unconfirmed" | "unknown" | null;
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

function parseOptionalInstant(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid();
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) invalid();
  return instant.toISOString();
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
    return {
      matchRef: fact.matchRef.trim(),
      officiality: officiality as ProviderMatchFacts["officiality"],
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

function normaliseName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface LocalEventRow extends QueryResultRow {
  id: string; kind: string; credited_side: string; subtype: string | null;
  period: number | null; minute: number | null; subject_id: string | null;
  scorer_subject_id: string | null; player_id: string | null; source_kind: string;
}

interface SubjectRow extends QueryResultRow {
  id: string; player_id: string | null; display_name: string | null;
  extra_first_name: string | null; extra_last_name: string | null;
}

async function writeAudit(
  client: PoolClient,
  actorSubject: string,
  entityType: string,
  entityId: string,
  operation: string,
  changes: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events
      (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
     VALUES ($1, $2, $3, $4, 'external_official', $5, 'provider_apply', $6::jsonb, clock_timestamp())`,
    [randomUUID(), entityType, entityId, operation, actorSubject, JSON.stringify(changes)],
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
  source_kind: string; is_admin_override: boolean;
}

async function writeFieldAuthority(
  client: PoolClient,
  input: ApplySnapshotInput,
  matchId: string,
  field: string,
): Promise<boolean> {
  const current = await client.query<AuthorityRow>(
    `SELECT source_kind, is_admin_override FROM csi_field_authority
     WHERE entity_type='match' AND entity_id=$1 AND field_name=$2 FOR UPDATE`,
    [matchId, field],
  );
  if (current.rows[0]?.is_admin_override) return false;
  await client.query(
    `INSERT INTO csi_field_authority
      (entity_type, entity_id, field_name, source_kind, source_reference, observed_at, is_admin_override, snapshot_id)
     VALUES ('match', $1, $2, 'external_official', $3, now(), false, $4)
     ON CONFLICT (entity_type, entity_id, field_name) DO UPDATE
       SET source_kind='external_official', source_reference=EXCLUDED.source_reference,
           observed_at=EXCLUDED.observed_at, snapshot_id=EXCLUDED.snapshot_id, updated_at=now()
       WHERE csi_field_authority.is_admin_override=false`,
    [matchId, field, input.snapshotId, input.snapshotId],
  );
  return true;
}

interface ApplyContext {
  readonly cl: PoolClient;
  readonly input: ApplySnapshotInput;
  readonly matchId: string;
  readonly matchRef: string;
  readonly subjects: readonly SubjectRow[];
  readonly subjectsByPlayer: Map<string, string[]>;
  readonly subjectByNormalisedName: Map<string, string[]>;
  readonly confirmedPersonPlayers: Map<string, string>;
  readonly eventLinks: Map<string, string>;
  applied: boolean;
  eventsApplied: boolean;
  conflicts: number;
}

function subjectIdsForEvent(context: ApplyContext, event: LocalEventRow): string[] {
  const ids = new Set<string>();
  if (event.scorer_subject_id) ids.add(event.scorer_subject_id);
  if (event.subject_id) ids.add(event.subject_id);
  if (event.player_id) {
    for (const subjectId of context.subjectsByPlayer.get(event.player_id) ?? []) ids.add(subjectId);
  }
  return [...ids];
}

function buildFact(context: ApplyContext, event: ProviderEventFact): MatchableFact {
  const confirmedSubjectIds: string[] = [];
  if (event.personRef) {
    const playerId = context.confirmedPersonPlayers.get(event.personRef);
    if (playerId) confirmedSubjectIds.push(...(context.subjectsByPlayer.get(playerId) ?? []));
  }
  let nameSubjectId: string | null = null;
  if (event.personName) {
    const matches = context.subjectByNormalisedName.get(normaliseName(event.personName)) ?? [];
    if (matches.length === 1) nameSubjectId = matches[0]!;
  }
  return {
    ref: event.ref,
    side: event.side,
    subtype: event.subtype,
    period: event.period,
    minute: event.minute,
    confirmedSubjectIds,
    nameSubjectId,
  };
}

function candidateFor(context: ApplyContext, row: LocalEventRow): MatchableCandidate {
  return {
    id: row.id,
    creditedSide: row.credited_side === "opponent" ? "opponent" : "team",
    subtype: row.subtype,
    period: row.period,
    minute: row.minute,
    subjectIds: subjectIdsForEvent(context, row),
    providerRef: context.eventLinks.get(row.id) ?? null,
  };
}

function preferredSubject(context: ApplyContext, event: ProviderEventFact): string | null {
  if (event.personRef) {
    const playerId = context.confirmedPersonPlayers.get(event.personRef);
    if (playerId) {
      const subjects = context.subjectsByPlayer.get(playerId) ?? [];
      if (subjects.length === 1) return subjects[0]!;
    }
  }
  if (event.personName) {
    const subjects = context.subjectByNormalisedName.get(normaliseName(event.personName)) ?? [];
    if (subjects.length === 1) return subjects[0]!;
  }
  return null;
}

async function applyCategory(
  context: ApplyContext,
  kind: EventKind,
  support: ProviderSupport | null,
  facts: readonly ProviderEventFact[],
): Promise<void> {
  if (support === "unsupported") return;
  if (support !== "complete") {
    // Missing or unproven completeness cannot mean "zero events".
    await recordConflict(context.cl, context.input, context.matchId, kind, "manifest_incomplete", {
      matchRef: context.matchRef,
      support: support ?? "missing",
    });
    context.conflicts += 1;
    return;
  }
  const rows = await context.cl.query<LocalEventRow>(
    `SELECT id, kind, credited_side, subtype, period, minute, subject_id, scorer_subject_id,
            player_id, source_kind
     FROM match_events
     WHERE match_id=$1 AND kind=$2 AND retired_at IS NULL
     ORDER BY id`,
    [context.matchId, kind],
  );
  const candidates = rows.rows.map((row) => candidateFor(context, row));
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  const outcome = matchGroup(facts.map((fact) => buildFact(context, fact)), candidates);

  for (const pair of outcome.pairs) {
    const local = byId.get(pair.candidateId)!;
    const fact = facts.find((entry) => entry.ref === pair.providerRef)!;
    const link = context.cl.query(
      `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
       VALUES ($1, $2, 'event', $3, $4, 'confirmed', $5)
       ON CONFLICT (binding_id, entity_kind, external_ref) DO NOTHING`,
      [randomUUID(), context.input.bindingId, fact.ref, local.id, Math.min(1, pair.score / 200)],
    );
    await link;
    // Admin entries and explicit corrections keep precedence: they are matched
    // (so no duplicate is inserted) but their fields are never overwritten.
    if (local.source_kind === "admin_entry" || local.source_kind === "admin_correction") continue;
    const subject = preferredSubject(context, fact);
    const nextPeriod = fact.period ?? local.period;
    const nextMinute = fact.minute ?? local.minute;
    const nextSubtype = fact.subtype ?? local.subtype;
    const scorerSubject = kind === "goal"
      ? (subject ?? local.scorer_subject_id)
      : (local.scorer_subject_id);
    const cardSubject = kind === "goal" ? local.subject_id : (subject ?? local.subject_id);
    await context.cl.query(
      `UPDATE match_events
       SET credited_side=$2, team_side=$2, subtype=$3, period=$4, minute=$5,
           scorer_subject_id=$6, subject_id=$7,
           source_kind='external_official', recorded_by=$8, updated_at=now()
       WHERE id=$1`,
      [local.id, fact.side, nextSubtype, nextPeriod, nextMinute, scorerSubject, cardSubject,
        `provider:${context.input.providerId}`],
    );
    await writeAudit(context.cl, context.input.actorSubject, "match_event", local.id, "provider_event_confirmed", {
      before: { creditedSide: local.credited_side, subtype: local.subtype, period: local.period, minute: local.minute },
      after: { creditedSide: fact.side, subtype: nextSubtype, period: nextPeriod, minute: nextMinute },
      providerRef: fact.ref, snapshotId: context.input.snapshotId,
    });
    context.applied = true;
    context.eventsApplied = true;
  }

  for (const ref of outcome.unmatchedProviderRefs) {
    const fact = facts.find((entry) => entry.ref === ref)!;
    if (fact.subtype === "own_goal" && fact.side !== "opponent") {
      await recordConflict(context.cl, context.input, context.matchId, kind, "own_goal_side_conflict", {
        providerRef: fact.ref, side: fact.side,
      });
      continue;
    }
    const subject = preferredSubject(context, fact);
    const eventId = randomUUID();
    const scorerSubject = kind === "goal" ? subject : null;
    const cardSubject = kind === "goal" ? null : subject;
    const inserted = await context.cl.query(
      `INSERT INTO match_events
        (id, match_id, kind, team_side, credited_side, subtype, period, minute,
         player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
         out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
       VALUES ($1,$2,$3,$4,$4,$5,$6,$7,NULL,NULL,$8,$9,NULL,NULL,NULL,NULL,'external_official',$10)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [eventId, context.matchId, kind, fact.side, fact.subtype, fact.period, fact.minute,
        cardSubject, scorerSubject, `provider:${context.input.providerId}`],
    );
    if (!inserted.rowCount) continue;
    const linked = await context.cl.query(
      `INSERT INTO provider_external_links (id, binding_id, entity_kind, external_ref, internal_id, status, confidence)
       VALUES ($1, $2, 'event', $3, $4, 'confirmed', 1)
       ON CONFLICT (binding_id, entity_kind, external_ref) DO NOTHING`,
      [randomUUID(), context.input.bindingId, fact.ref, eventId],
    );
    if (!linked.rowCount) {
      // The external ref was already linked by a previous run: keep the ledger
      // clean and drop the duplicate insert of this attempt.
      await context.cl.query("DELETE FROM match_events WHERE id=$1", [eventId]);
      continue;
    }
    await writeAudit(context.cl, context.input.actorSubject, "match_event", eventId, "provider_event_created", {
      kind, side: fact.side, subtype: fact.subtype, period: fact.period, minute: fact.minute,
      providerRef: fact.ref, snapshotId: context.input.snapshotId,
    });
    context.applied = true;
    context.eventsApplied = true;
  }

  for (const candidateId of outcome.unmatchedCandidateIds) {
    const local = byId.get(candidateId)!;
    if (local.source_kind !== "live_command") continue;
    await context.cl.query(
      `UPDATE match_events
       SET retired_at=now(), retired_by=$2, retired_reason=$3
       WHERE id=$1 AND retired_at IS NULL`,
      [local.id, `provider:${context.input.providerId}`, `provider_official_${kind}_excess`],
    );
    await writeAudit(context.cl, context.input.actorSubject, "match_event", local.id, "provider_event_retired", {
      kind, reason: "extra_live_event_not_in_official_report",
      providerSnapshotId: context.input.snapshotId,
    });
    context.applied = true;
    context.eventsApplied = true;
  }

  if (outcome.ambiguousProviderRefs.length > 0) {
    await recordConflict(context.cl, context.input, context.matchId, kind, "ambiguous_event_match", {
      matchRef: context.matchRef,
      providerRefs: outcome.ambiguousProviderRefs,
      localEventIds: outcome.ambiguousCandidateIds,
      matchingPolicyVersion: 1,
    });
    context.conflicts += 1;
  }
}

interface MatchFieldState {
  status: string;
  scheduled_date: string | null;
  scheduled_time: string | null;
  venue: string | null;
  played_on: string | null;
  played_at_utc: Date | null;
  schedule_revision: number;
}

/**
 * A4.5a point 3: apply attested calendar, venue and effective-date facts.
 * Omitted or null fields keep the stored value; a field owned by an explicit
 * admin override is skipped even when the provider snapshot is newer.
 */
async function applyAttestedMatchFields(
  client: PoolClient,
  input: ApplySnapshotInput,
  context: ApplyContext,
  match: MatchFieldState,
  fact: ProviderMatchFacts,
): Promise<void> {
  // Venue first: the calendar history row records the venue that is current
  // after this apply, and a venue-only change must not create a calendar row.
  let currentVenue = match.venue;
  if (fact.venue !== null) {
    if (match.status === "completed") {
      await recordConflict(client, input, context.matchId, "venue", "completed_match_schedule_is_immutable", {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (!(await writeFieldAuthority(client, input, context.matchId, "venue"))) {
      await recordConflict(client, input, context.matchId, "venue", "admin_override_protected", {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (fact.venue !== match.venue) {
      await client.query("UPDATE matches SET venue=$2, updated_at=now() WHERE id=$1", [context.matchId, fact.venue]);
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_venue_applied", {
        before: { venue: match.venue }, after: { venue: fact.venue }, snapshotId: input.snapshotId,
      });
      currentVenue = fact.venue;
      context.applied = true;
    }
  }

  if (fact.scheduledDate !== null || fact.scheduledTime !== null) {
    if (match.status === "completed") {
      await recordConflict(client, input, context.matchId, "schedule", "completed_match_schedule_is_immutable", {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else if (match.status === "to_be_scheduled") {
      // The provider cannot attest a status transition, so giving calendar
      // fields to a TBD match would invent one and violate the W9 CHECK.
      await recordConflict(client, input, context.matchId, "schedule", "to_be_scheduled_match_has_no_date", {
        matchRef: context.matchRef, snapshotId: input.snapshotId,
      });
      context.conflicts += 1;
    } else {
      const tentativeDate = fact.scheduledDate ?? match.scheduled_date;
      const tentativeTime = fact.scheduledTime ?? match.scheduled_time;
      if (tentativeTime !== null && tentativeDate === null) {
        await recordConflict(client, input, context.matchId, "schedule", "scheduled_time_requires_date", {
          matchRef: context.matchRef, snapshotId: input.snapshotId,
        });
        context.conflicts += 1;
      } else {
        const dateAllowed = fact.scheduledDate === null
          ? false
          : await writeFieldAuthority(client, input, context.matchId, "scheduledDate");
        const timeAllowed = fact.scheduledTime === null
          ? false
          : await writeFieldAuthority(client, input, context.matchId, "scheduledTime");
        if ((fact.scheduledDate !== null && !dateAllowed) || (fact.scheduledTime !== null && !timeAllowed)) {
          await recordConflict(client, input, context.matchId, "schedule", "admin_override_protected", {
            matchRef: context.matchRef,
            blocked: [
              ...(fact.scheduledDate !== null && !dateAllowed ? ["scheduledDate"] : []),
              ...(fact.scheduledTime !== null && !timeAllowed ? ["scheduledTime"] : []),
            ],
            snapshotId: input.snapshotId,
          });
          context.conflicts += 1;
        }
        const nextDate = dateAllowed ? fact.scheduledDate : match.scheduled_date;
        const nextTime = timeAllowed ? fact.scheduledTime : match.scheduled_time;
        if (nextTime !== null && nextDate === null) {
          // The only field still allowed would leave a time without a date.
          await recordConflict(client, input, context.matchId, "schedule", "scheduled_time_requires_date", {
            matchRef: context.matchRef, snapshotId: input.snapshotId,
          });
          context.conflicts += 1;
        } else if (nextDate !== match.scheduled_date || nextTime !== match.scheduled_time) {
          const nextRevision = match.schedule_revision + 1;
          await client.query(
            `UPDATE matches
             SET scheduled_date=$2, scheduled_time=$3, schedule_revision=$4, updated_at=now()
             WHERE id=$1`,
            [context.matchId, nextDate, nextTime, nextRevision],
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
            [randomUUID(), context.matchId, nextDate, nextTime, currentVenue, nextRevision, match.status,
              `provider:${input.providerId}`],
          );
          await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_schedule_applied", {
            before: { scheduledDate: match.scheduled_date, scheduledTime: match.scheduled_time },
            after: { scheduledDate: nextDate, scheduledTime: nextTime },
            snapshotId: input.snapshotId,
          });
          context.applied = true;
        }
      }
    }
  }

  if (fact.playedOn !== null) {
    if (!(await writeFieldAuthority(client, input, context.matchId, "playedOn"))) {
      await recordConflict(client, input, context.matchId, "played_date", "admin_override_protected", {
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
    if (!(await writeFieldAuthority(client, input, context.matchId, "playedAtUtc"))) {
      await recordConflict(client, input, context.matchId, "played_at", "admin_override_protected", {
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

async function applyMatchFact(
  pool: Pool,
  input: ApplySnapshotInput,
  fact: ProviderMatchFacts,
  snapshot: { validAcquisition: boolean; officialityByMatch: Record<string, string>; observedAt: Date | null },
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
      home_participant_id: string | null; away_participant_id: string | null;
      our_participant_id: string | null;
      scheduled_date: string | null; scheduled_time: string | null; venue: string | null;
      played_on: string | null; played_at_utc: Date | null; schedule_revision: number;
    }>(
      `SELECT m.status, m.season_id, m.home_participant_id, m.away_participant_id, c.our_participant_id,
              m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue,
              m.played_on::text AS played_on, m.played_at_utc, m.schedule_revision
       FROM matches m JOIN competitions c ON c.id=m.competition_id
       WHERE m.id=$1 FOR UPDATE OF m`,
      [matchId],
    );
    const matchRow = match.rows[0];
    if (!matchRow) throw new Error("provider_match_missing");

    const live = await client.query("SELECT 1 FROM live_sessions WHERE match_id=$1 AND state='active' LIMIT 1", [matchId]);
    if (live.rowCount) {
      await recordConflict(client, input, matchId, "match", "live_session_active", {
        matchRef: fact.matchRef, status: matchRow.status,
      });
      await client.query("COMMIT");
      return { applied: false, conflicts: 1, skipped: true };
    }

    // Omitted effective-date facts keep the stored value for the forward-only
    // cutoff as well; without either source the match stays ambiguous.
    const playedAtUtc = fact.playedAtUtc ? new Date(fact.playedAtUtc) : matchRow.played_at_utc;
    const playedOn = fact.playedOn ?? matchRow.played_on;
    const cutoff = classifyCutoffEligibility({
      cutoffUtc: binding.cutoffUtc,
      playedAtUtc,
      playedOn,
      timeZone: binding.timeZone,
    });
    if (cutoff.decision === "excluded") {
      await client.query("COMMIT");
      return { applied: false, conflicts: 0, skipped: true };
    }
    if (cutoff.decision !== "eligible") {
      await recordConflict(client, input, matchId, "match", cutoff.reasonCode ?? "cutoff_unknown", {
        matchRef: fact.matchRef, playedOn: fact.playedOn,
      });
      await client.query("COMMIT");
      return { applied: false, conflicts: 1, skipped: true };
    }

    const officiality = fact.officiality ?? (snapshot.officialityByMatch[fact.matchRef] as ProviderMatchFacts["officiality"]) ?? "unknown";
    if (!snapshot.validAcquisition || officiality !== "confirmed") {
      // Unofficial or unknown reports never mutate sport data; they also never
      // erase previously acquired official data.
      await client.query("COMMIT");
      return { applied: false, conflicts: 0, skipped: true };
    }

    const missingManifest = (["score", "goal", "yellow_card", "red_card"] as const)
      .filter((key) => fact.manifest[key] === null);
    if (missingManifest.length > 0) {
      await recordConflict(client, input, matchId, "manifest", "manifest_missing", {
        matchRef: fact.matchRef, attributes: missingManifest,
      });
      await client.query("COMMIT");
      return { applied: false, conflicts: 1, skipped: true };
    }

    const subjects = await client.query<SubjectRow>(
      `SELECT s.id, s.player_id, p.display_name, s.extra_first_name, s.extra_last_name
       FROM match_lineup_subjects s
       LEFT JOIN players p ON p.id = s.player_id
       WHERE s.match_id = $1`,
      [matchId],
    );
    const subjectsByPlayer = new Map<string, string[]>();
    const subjectByNormalisedName = new Map<string, string[]>();
    for (const subject of subjects.rows) {
      if (subject.player_id) {
        const list = subjectsByPlayer.get(subject.player_id) ?? [];
        list.push(subject.id);
        subjectsByPlayer.set(subject.player_id, list);
      }
      const name = subject.display_name
        ?? [subject.extra_first_name, subject.extra_last_name].filter(Boolean).join(" ");
      if (name && name.trim()) {
        const key = normaliseName(name);
        const list = subjectByNormalisedName.get(key) ?? [];
        list.push(subject.id);
        subjectByNormalisedName.set(key, list);
      }
    }
    const personLinks = await client.query<{ external_ref: string; internal_id: string }>(
      `SELECT external_ref, internal_id FROM provider_external_links
       WHERE binding_id=$1 AND entity_kind='person' AND status='confirmed' AND internal_id IS NOT NULL`,
      [input.bindingId],
    );
    const eventLinks = await client.query<{ external_ref: string; internal_id: string }>(
      `SELECT external_ref, internal_id FROM provider_external_links
       WHERE binding_id=$1 AND entity_kind='event' AND status='confirmed' AND internal_id IS NOT NULL`,
      [input.bindingId],
    );

    const context: ApplyContext = {
      cl: client,
      input,
      matchId,
      matchRef: fact.matchRef,
      subjects: subjects.rows,
      subjectsByPlayer,
      subjectByNormalisedName,
      confirmedPersonPlayers: new Map(personLinks.rows.map((row) => [row.external_ref, row.internal_id])),
      eventLinks: new Map(eventLinks.rows.map((row) => [row.internal_id, row.external_ref])),
      applied: false,
      eventsApplied: false,
      conflicts: 0,
    };

    if (fact.manifest.score === "complete" && fact.score) {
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
            || homeId !== matchRow.home_participant_id || awayId !== matchRow.away_participant_id) {
          orientationError = "score_participant_orientation_mismatch";
        } else {
          const ourId = matchRow.our_participant_id;
          target = {
            homeScore: fact.score.homeScore,
            awayScore: fact.score.awayScore,
            teamScore: ourId === homeId ? fact.score.homeScore : ourId === awayId ? fact.score.awayScore : null,
            opponentScore: ourId === homeId ? fact.score.awayScore : ourId === awayId ? fact.score.homeScore : null,
          };
        }
      } else {
        const ourId = matchRow.our_participant_id;
        const isHome = ourId !== null && ourId === matchRow.home_participant_id;
        const isAway = ourId !== null && ourId === matchRow.away_participant_id;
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
        await recordConflict(client, input, matchId, "score", orientationError ?? "score_orientation_unresolved", {
          matchRef: fact.matchRef, snapshotId: input.snapshotId,
        });
        await client.query("COMMIT");
        return { applied: false, conflicts: 1, skipped: true };
      }
      const authority = await writeFieldAuthority(client, input, matchId, "result");
      if (authority) {
        const stored = await client.query<{
          team_score: number | null; opponent_score: number | null;
          home_score: number | null; away_score: number | null;
        }>(
          "SELECT team_score, opponent_score, home_score, away_score FROM match_results WHERE match_id=$1 FOR UPDATE",
          [matchId],
        );
        const before = stored.rows[0] ?? null;
        const changed = !before
          || before.team_score !== target.teamScore
          || before.opponent_score !== target.opponentScore
          || before.home_score !== target.homeScore
          || before.away_score !== target.awayScore;
        if (changed) {
          await client.query(
            `INSERT INTO match_results
              (match_id, team_score, opponent_score, home_score, away_score, source_kind, recorded_by, source_reference, observed_at)
             VALUES ($1, $2, $3, $4, $5, 'external_official', $6, $7, now())
             ON CONFLICT (match_id) DO UPDATE
               SET team_score=EXCLUDED.team_score, opponent_score=EXCLUDED.opponent_score,
                   home_score=EXCLUDED.home_score, away_score=EXCLUDED.away_score,
                   source_kind='external_official', recorded_by=EXCLUDED.recorded_by,
                   source_reference=EXCLUDED.source_reference, observed_at=EXCLUDED.observed_at, updated_at=now()`,
            [matchId, target.teamScore, target.opponentScore, target.homeScore, target.awayScore,
             `provider:${input.providerId}`, input.snapshotId],
          );
          await writeAudit(client, input.actorSubject, "match_result", matchId, "provider_result_applied", {
            before: before ? {
              team: before.team_score, opponent: before.opponent_score,
              home: before.home_score, away: before.away_score,
            } : null,
            after: {
              team: target.teamScore, opponent: target.opponentScore,
              home: target.homeScore, away: target.awayScore,
            },
            snapshotId: input.snapshotId,
          });
          context.applied = true;
        }
      } else {
        await recordConflict(client, input, matchId, "score", "admin_override_protected", {
          providerRef: fact.matchRef, snapshotId: input.snapshotId,
        });
        context.conflicts += 1;
      }
    } else if (fact.manifest.score === "complete") {
      await recordConflict(client, input, matchId, "score", "score_missing_in_complete_manifest", {
        matchRef: fact.matchRef,
      });
      context.conflicts += 1;
    }

    await applyAttestedMatchFields(client, input, context, matchRow, fact);

    for (const kind of EVENT_KINDS) {
      await applyCategory(context, kind, fact.manifest[kind], fact.events[kind]);
    }

    if (context.eventsApplied) {
      await writeFieldAuthority(client, input, matchId, "events");
    }
    if (context.applied) {
      await client.query("UPDATE provider_bindings SET last_successful_snapshot_id=$2 WHERE id=$1", [
        input.bindingId, input.snapshotId,
      ]);
    }
    await client.query("COMMIT");
    return { applied: context.applied, conflicts: context.conflicts, skipped: false };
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
  const snapshot = await pool.query<{
    valid_acquisition: boolean; officiality_by_match: Record<string, string>;
    normalized_data: unknown; acquired_at: Date;
  }>("SELECT valid_acquisition, officiality_by_match, normalized_data, acquired_at FROM provider_snapshots WHERE id=$1", [input.snapshotId]);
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
  let appliedMatches = 0;
  let conflicts = 0;
  for (const fact of facts) {
    // Each match is independent: one failing match never blocks the others.
    const outcome = await applyMatchFact(pool, input, fact, {
      validAcquisition: row.valid_acquisition,
      officialityByMatch: row.officiality_by_match ?? {},
      observedAt: row.acquired_at,
    }, { cutoffUtc: bindingRow.cutoff_at_utc, timeZone: bindingRow.time_zone });
    if (outcome.applied) appliedMatches += 1;
    conflicts += outcome.conflicts;
  }
  return { appliedMatches, conflicts, skipped: facts.length - appliedMatches };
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
  return { applied };
}
