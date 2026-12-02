/** Apply current provider facts to their bound matches. Admin edits remain available in Core. */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { isUsableCsiCrestUrl } from "@myteam/integrations";
import { syncScorePlaceholderGoals } from "../score-placeholder-goals.js";

type ProviderEventSide = "team" | "opponent";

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
  readonly events: Readonly<Record<"goal" | "yellow_card" | "red_card", readonly ProviderEventFact[]>>;
}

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
  readonly skipped: number;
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
  readonly matchId: string;
  readonly adminOverrides: ReadonlySet<string>;
  applied: boolean;
}

/** Admin edits stay authoritative across later automatic provider snapshots. */
async function readAdminFieldOverrides(client: PoolClient, matchId: string): Promise<ReadonlySet<string>> {
  const result = await client.query<{ field_name: string }>(
    `SELECT field_name FROM csi_field_authority
     WHERE entity_type='match' AND entity_id=$1 AND is_admin_override=true FOR UPDATE`,
    [matchId],
  );
  return new Set(result.rows.map(({ field_name }) => field_name));
}

function isAdminOverride(context: ApplyState, ...fields: string[]): boolean {
  return fields.some((field) => context.adminOverrides.has(field));
}

/**
 * Apply the provider's latest schedule and effective-date facts in one revision.
 */
async function applyAttestedMatchFields(
  client: PoolClient,
  input: ApplySnapshotInput,
  context: ApplyState,
  match: MatchFieldState,
  fact: ProviderMatchFacts,
): Promise<void> {
  if (!isAdminOverride(context, "matchday", "schedule")
      && fact.matchdayPhase !== null && fact.matchdayNumber !== null
      && (match.matchday_phase !== fact.matchdayPhase || match.matchday_number !== fact.matchdayNumber)) {
    await client.query(
      "UPDATE matches SET matchday_phase=$2, matchday_number=$3, updated_at=now() WHERE id=$1",
      [context.matchId, fact.matchdayPhase, fact.matchdayNumber],
    );
    await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_matchday_applied", {
      before: { matchdayPhase: match.matchday_phase, matchdayNumber: match.matchday_number },
      after: { matchdayPhase: fact.matchdayPhase, matchdayNumber: fact.matchdayNumber }, snapshotId: input.snapshotId,
    });
    context.applied = true;
  }

  const scheduleProtected = isAdminOverride(context, "schedule");
  const scheduledDate = scheduleProtected || isAdminOverride(context, "scheduledDate")
    ? match.scheduled_date : fact.scheduledDate ?? match.scheduled_date;
  const scheduledTime = scheduleProtected || isAdminOverride(context, "scheduledTime")
    ? match.scheduled_time
    : scheduledDate === null ? null : (fact.scheduledTime ?? match.scheduled_time);
  const venue = isAdminOverride(context, "venue") ? match.venue : fact.venue ?? match.venue;
  const status = scheduleProtected || isAdminOverride(context, "status") ? match.status : fact.status === "completed"
    ? "completed"
    : fact.status === "scheduled" && scheduledDate !== null
      ? "scheduled"
      : fact.status === null && scheduledDate !== null && ["unknown", "to_be_scheduled"].includes(match.status)
        ? "scheduled"
        : match.status;
  const scheduleChanged = scheduledDate !== match.scheduled_date || scheduledTime !== match.scheduled_time
    || venue !== match.venue || status !== match.status;
  if (scheduleChanged) {
    const revision = match.schedule_revision + 1;
    await client.query(
      `UPDATE matches SET scheduled_date=$2, scheduled_time=$3, venue=$4,
                          status=$5, schedule_revision=$6, updated_at=now() WHERE id=$1`,
      [context.matchId, scheduledDate, scheduledTime, venue, status, revision],
    );
    await client.query(
      `INSERT INTO match_schedule_history
        (id, match_id, scheduled_at, scheduled_date, scheduled_time, venue,
         schedule_revision, status, source_kind, actor_subject, reason)
       VALUES ($1, $2,
         CASE WHEN $3::date IS NOT NULL AND $4::text IS NOT NULL
           THEN (($3::date::text || ' ' || $4::text)::timestamp AT TIME ZONE 'Europe/Rome')
           ELSE NULL END,
         $3::date, $4, $5, $6, $7, 'external_official', $8, 'provider_snapshot_apply')`,
      [randomUUID(), context.matchId, scheduledDate, scheduledTime, venue, revision, status, `provider:${input.providerId}`],
    );
    await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_match_fields_applied", {
      before: { scheduledDate: match.scheduled_date, scheduledTime: match.scheduled_time, venue: match.venue, status: match.status },
      after: { scheduledDate, scheduledTime, venue, status }, snapshotId: input.snapshotId,
    });
    context.applied = true;
  }

  if (!isAdminOverride(context, "playedOn") && fact.playedOn !== null && fact.playedOn !== match.played_on) {
    await client.query("UPDATE matches SET played_on=$2::date, updated_at=now() WHERE id=$1", [context.matchId, fact.playedOn]);
    await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_played_date_applied", {
      before: { playedOn: match.played_on }, after: { playedOn: fact.playedOn }, snapshotId: input.snapshotId,
    });
    context.applied = true;
  }
  if (!isAdminOverride(context, "playedAtUtc") && fact.playedAtUtc !== null) {
    const instant = new Date(fact.playedAtUtc);
    if (match.played_at_utc === null || match.played_at_utc.getTime() !== instant.getTime()) {
      await client.query("UPDATE matches SET played_at_utc=$2, updated_at=now() WHERE id=$1", [context.matchId, instant.toISOString()]);
      await writeAudit(client, input.actorSubject, "match", context.matchId, "provider_played_instant_applied", {
        before: { playedAtUtc: match.played_at_utc?.toISOString() ?? null },
        after: { playedAtUtc: instant.toISOString() }, snapshotId: input.snapshotId,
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
 * Apply the provider's numeric score immediately while preserving its source kind.
 */
async function applyProviderScore(
  client: PoolClient,
  input: ApplySnapshotInput,
  context: ApplyState,
  match: MatchScoreState,
  fact: ProviderMatchFacts,
): Promise<void> {
  if (isAdminOverride(context, "result")) return;
  if (fact.score === null) return;
  const sourceKind = fact.officiality === "confirmed" ? "external_official" : "external_unofficial";
  let target: {
    homeScore: number | null; awayScore: number | null;
    teamScore: number | null; opponentScore: number | null;
  } | null = null;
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
      return;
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
      return;
    } else {
      target = {
        homeScore: isHome ? fact.score.team : fact.score.opponent,
        awayScore: isHome ? fact.score.opponent : fact.score.team,
        teamScore: fact.score.team,
        opponentScore: fact.score.opponent,
      };
    }
  }
  if (!target) return;

  const stored = await client.query<{
    team_score: number | null; opponent_score: number | null;
    home_score: number | null; away_score: number | null;
    source_kind: "external_official" | "external_unofficial" | "admin_entry" | "admin_correction";
  }>(
    "SELECT team_score, opponent_score, home_score, away_score, source_kind FROM match_results WHERE match_id=$1 FOR UPDATE",
    [context.matchId],
  );
  const before = stored.rows[0] ?? null;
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
): Promise<{ applied: boolean; skipped: boolean }> {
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
      await client.query("COMMIT");
      return { applied: false, skipped: true };
    }
    const match = await client.query<{
      status: string; archived_at: Date | null;
      home_participant_id: string | null; away_participant_id: string | null;
      our_participant_id: string | null;
      matchday_phase: "andata" | "ritorno" | null; matchday_number: number | null;
      scheduled_date: string | null; scheduled_time: string | null; venue: string | null;
      played_on: string | null; played_at_utc: Date | null; schedule_revision: number;
    }>(
      `SELECT m.status, m.archived_at,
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
      return { applied: false, skipped: true };
    }

    const live = await client.query("SELECT 1 FROM live_sessions WHERE match_id=$1 AND state='active' LIMIT 1", [matchId]);
    if (live.rowCount) {
      await client.query("COMMIT");
      return { applied: false, skipped: true };
    }

    if (!snapshot.validAcquisition) {
      await client.query("COMMIT");
      return { applied: false, skipped: true };
    }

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
      matchId,
      adminOverrides: await readAdminFieldOverrides(client, matchId),
      applied: false,
    };
    await applyAttestedMatchFields(client, input, fieldContext, fieldState, fact);
    // Provider scores feed Public and standings; officiality remains in provenance.
    await applyProviderScore(client, input, fieldContext, matchRow, fact);
    if (fieldContext.applied) {
      await client.query("UPDATE provider_bindings SET last_successful_snapshot_id=$2 WHERE id=$1", [
        input.bindingId, input.snapshotId,
      ]);
    }
    await client.query("COMMIT");
    return { applied: fieldContext.applied, skipped: false };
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
  const binding = await pool.query<{ competition_id: string }>(
    "SELECT competition_id FROM provider_bindings WHERE id=$1",
    [input.bindingId],
  );
  const bindingRow = binding.rows[0];
  if (!bindingRow) throw new Error("provider_binding_not_found");
  if (bindingRow.competition_id !== input.competitionId) throw new Error("provider_binding_scope_mismatch");

  const facts = parseProviderFacts(row.normalized_data);
  await repairParticipantLinksAndCrests(pool, input, row.normalized_data);
  let appliedMatches = 0;
  let skipped = 0;
  for (const fact of facts) {
    // Each match is independent: one failing match never blocks the others.
    const outcome = await applyMatchFact(pool, input, fact, {
      validAcquisition: row.valid_acquisition,
    });
    if (outcome.applied) appliedMatches += 1;
    if (outcome.skipped) skipped += 1;
  }
  return { appliedMatches, skipped };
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
