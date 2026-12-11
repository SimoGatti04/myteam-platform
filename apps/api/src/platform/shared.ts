import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  CompetitionParticipantDto,
  MatchDto,
  MatchStatusResponse,
  PublicMatchDto,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";

export interface AdminActor {
  subject: string;
}

export interface CompetitionParticipantRow extends QueryResultRow {
  id: string;
  competition_id: string;
  display_name: string;
  provider_key: string | null;
  external_ref: string | null;
  logo_ref: string | null;
  source_kind: CompetitionParticipantDto["sourceKind"];
}

export interface MatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  opponent_id: string | null;
  competition_id: string | null;
  home_participant_id?: string | null;
  away_participant_id?: string | null;
  our_participant_id?: string | null;
  home_display_name?: string | null;
  home_provider_key?: string | null;
  home_external_ref?: string | null;
  home_logo_ref?: string | null;
  home_source_kind?: CompetitionParticipantDto["sourceKind"] | null;
  away_display_name?: string | null;
  away_provider_key?: string | null;
  away_external_ref?: string | null;
  away_logo_ref?: string | null;
  away_source_kind?: CompetitionParticipantDto["sourceKind"] | null;
  is_official: boolean;
  scheduled_at: Date | string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  venue: string | null;
  schedule_revision: number;
  status: MatchStatusResponse;
  is_live?: boolean;
  published_at: Date | string | null;
  archived_at?: Date | string | null;
  is_provider_match?: boolean;
}

export interface PublicMatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  season_label?: string | null;
  opponent_id: string | null;
  competition_id: string | null;
  our_participant_id: string | null;
  home_participant_id: string | null;
  away_participant_id: string | null;
  opponent_name: string | null;
  opponent_crest_url: string | null;
  home_display_name: string | null;
  home_provider_key: string | null;
  home_external_ref: string | null;
  home_logo_ref: string | null;
  home_source_kind: CompetitionParticipantDto["sourceKind"] | null;
  away_display_name: string | null;
  away_provider_key: string | null;
  away_external_ref: string | null;
  away_logo_ref: string | null;
  away_source_kind: CompetitionParticipantDto["sourceKind"] | null;
  is_live?: boolean;
  matchday_phase: "andata" | "ritorno" | null;
  matchday_number: number | null;
  venue: string | null;
  competition_name: string | null;
  is_official: boolean;
  scheduled_at: Date | string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  status: MatchStatusResponse;
}

export interface AuditChange {
  before: unknown;
  after: unknown;
}

export type AuditChanges = Record<string, AuditChange>;

export async function inTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function inReadOnlySnapshot<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function toDateTime(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function textOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = value.trim();
  return normalized.length === 0 ? null : normalized;
}

export function validateHttpsUrl(value: string | null | undefined): string | null {
  const normalized = textOrNull(value);
  if (normalized === null) return null;
  try {
    const url = new URL(normalized);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("invalid URL");
  } catch {
    throw new DomainError(400, "crest_url_must_be_https");
  }
  return normalized;
}

export function validateSocialProfileUrl(value: string | null | undefined): string | null {
  const normalized = textOrNull(value);
  if (normalized === null) return null;
  try {
    const url = new URL(normalized);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("invalid URL");
  } catch {
    throw new DomainError(400, "social_profile_url_must_be_https");
  }
  return normalized;
}

export function validateMatchSchedule(scheduledAt: string | null, status: MatchStatusResponse): void {
  if (status === "scheduled" && scheduledAt === null) {
    throw new DomainError(400, "scheduled_match_requires_date");
  }
  if (status === "to_be_scheduled" && scheduledAt !== null) {
    throw new DomainError(400, "to_be_scheduled_match_must_not_have_date");
  }
  if (scheduledAt !== null && Number.isNaN(Date.parse(scheduledAt))) {
    throw new DomainError(400, "invalid_scheduled_at");
  }
}

export function changesBetween(before: Record<string, unknown>, after: Record<string, unknown>): AuditChanges {
  const changes: AuditChanges = {};
  for (const [field, nextValue] of Object.entries(after)) {
    const previousValue = before[field];
    if (JSON.stringify(previousValue) !== JSON.stringify(nextValue)) {
      changes[field] = { before: previousValue ?? null, after: nextValue ?? null };
    }
  }
  return changes;
}

/**
 * A4.5a point 4: an explicit admin write establishes authority for the same
 * canonical field under the match lock, so a later provider snapshot cannot
 * overwrite it even when the provider observation is newer.
 */
export async function markAdminFieldAuthority(
  client: PoolClient,
  matchId: string,
  fields: readonly string[],
  actor: AdminActor,
  reason: string | null = null,
): Promise<void> {
  if (fields.length === 0) return;
  for (const field of fields) {
    await client.query(
      `INSERT INTO csi_field_authority
        (entity_type, entity_id, field_name, source_kind, observed_at, is_admin_override)
       VALUES ('match', $1, $2, 'admin_correction', now(), true)
       ON CONFLICT (entity_type, entity_id, field_name) DO UPDATE
         SET source_kind='admin_correction', observed_at=now(),
             is_admin_override=true, updated_at=now()`,
      [matchId, field],
    );
  }
  await appendAudit(client, actor, "match", matchId, "field_authority_admin", {
    fields: { before: null, after: [...fields] },
  }, reason);
}

export async function appendAudit(
  client: PoolClient,
  actor: AdminActor,
  entityType: string,
  entityId: string,
  operation: string,
  changes: AuditChanges,
  reason: string | null = null,
  sourceKind: "admin_entry" | "live_command" = "admin_entry",
): Promise<void> {
  if (Object.keys(changes).length === 0) return;
  // clock_timestamp() instead of the column's now() default: several audit rows
  // can be written inside one transaction (e.g. auto-close then announce) and
  // now() would give them the same value, leaving their order undetermined.
  await client.query(
    `INSERT INTO audit_events
      (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, clock_timestamp())`,
    [randomUUID(), entityType, entityId, operation, sourceKind, actor.subject, reason, JSON.stringify(changes)],
  );
}

export function matchDisplayStatus(row: Pick<MatchRow, "status" | "is_live">) {
  return row.is_live === true ? "in_progress" : row.status;
}

export function publicMatchDto(row: PublicMatchRow): PublicMatchDto {
  return {
    id: row.id,
    seasonId: row.season_id,
    seasonLabel: row.season_label ?? null,
    opponentId: row.opponent_id,
    competitionId: row.competition_id,
    homeParticipant: matchParticipantDto(row, "home"),
    awayParticipant: matchParticipantDto(row, "away"),
    isOurTeam: row.home_participant_id == null && row.away_participant_id == null
      ? row.opponent_id !== null
      : row.our_participant_id !== null &&
        (row.home_participant_id === row.our_participant_id || row.away_participant_id === row.our_participant_id),
    ourSide: row.our_participant_id !== null && row.home_participant_id === row.our_participant_id
      ? "home"
      : row.our_participant_id !== null && row.away_participant_id === row.our_participant_id
        ? "away"
        : null,
    isLive: row.is_live === true,
    matchdayPhase: row.matchday_phase ?? null,
    matchdayNumber: row.matchday_number == null ? null : Number(row.matchday_number),
    opponentName: row.opponent_name,
    ...(row.opponent_crest_url ? { crestUrl: row.opponent_crest_url } : {}),
    venue: row.venue,
    competitionName: row.competition_name,
    isOfficial: row.is_official,
    scheduledAt: toDateTime(row.scheduled_at),
    scheduledDate: row.scheduled_date ?? null,
    scheduledTime: row.scheduled_time ?? null,
    status: matchDisplayStatus(row),
  };
}

export function matchDto(row: MatchRow): MatchDto {
  return {
    id: row.id,
    seasonId: row.season_id,
    opponentId: row.opponent_id,
    competitionId: row.competition_id,
    homeParticipant: matchParticipantDto(row, "home"),
    awayParticipant: matchParticipantDto(row, "away"),
    isOurTeam: row.home_participant_id == null && row.away_participant_id == null
      ? row.opponent_id !== null
      : row.our_participant_id != null &&
        (row.home_participant_id === row.our_participant_id || row.away_participant_id === row.our_participant_id),
    isOfficial: row.is_official,
    scheduledAt: toDateTime(row.scheduled_at),
    scheduledDate: row.scheduled_date ?? null,
    scheduledTime: row.scheduled_time ?? null,
    venue: row.venue ?? null,
    scheduleRevision: row.schedule_revision ?? 0,
    status: matchDisplayStatus(row),
    publishedAt: toDateTime(row.published_at),
    archivedAt: toDateTime(row.archived_at ?? null),
    isProviderMatch: row.is_provider_match === true,
  };
}

export function matchParticipantDto(
  row: MatchRow | PublicMatchRow,
  side: "home" | "away",
): CompetitionParticipantDto | null {
  const id = side === "home" ? row.home_participant_id : row.away_participant_id;
  const displayName = side === "home" ? row.home_display_name : row.away_display_name;
  if (id == null || displayName == null) return null;
  return {
    id,
    competitionId: row.competition_id!,
    displayName,
    providerKey: side === "home" ? row.home_provider_key ?? null : row.away_provider_key ?? null,
    externalRef: side === "home" ? row.home_external_ref ?? null : row.away_external_ref ?? null,
    logoRef: side === "home" ? row.home_logo_ref ?? null : row.away_logo_ref ?? null,
    sourceKind: (side === "home" ? row.home_source_kind : row.away_source_kind) ?? "admin_entry",
  };
}

export const MATCH_DETAIL_COLUMNS = `m.id, m.season_id, m.opponent_id, m.competition_id,
  m.home_participant_id, m.away_participant_id, c.our_participant_id,
  CASE WHEN hp.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.name),''), hp.display_name)
       ELSE COALESCE(NULLIF(btrim(hp_opponent.name),''), hp.display_name) END AS home_display_name,
  hp.provider_key AS home_provider_key,
  hp.external_ref AS home_external_ref,
  CASE WHEN hp.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.crest_url),''), hp.logo_ref)
       ELSE COALESCE(NULLIF(btrim(hp_opponent.crest_url),''), hp.logo_ref) END AS home_logo_ref,
  hp.source_kind AS home_source_kind,
  CASE WHEN ap.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.name),''), ap.display_name)
       ELSE COALESCE(NULLIF(btrim(ap_opponent.name),''), ap.display_name) END AS away_display_name,
  ap.provider_key AS away_provider_key,
  ap.external_ref AS away_external_ref,
  CASE WHEN ap.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.crest_url),''), ap.logo_ref)
       ELSE COALESCE(NULLIF(btrim(ap_opponent.crest_url),''), ap.logo_ref) END AS away_logo_ref,
  ap.source_kind AS away_source_kind,
  m.is_official, m.scheduled_at, m.scheduled_date::text AS scheduled_date,
  m.scheduled_time, m.venue, m.schedule_revision, m.status, m.published_at, m.archived_at,
  EXISTS (SELECT 1 FROM provider_external_links pel
          WHERE pel.entity_kind='match' AND pel.internal_id=m.id) AS is_provider_match,
  EXISTS (SELECT 1 FROM live_sessions ls WHERE ls.match_id = m.id AND ls.state = 'active') AS is_live`;

export const MATCH_DETAIL_JOINS = `FROM matches m
  LEFT JOIN competitions c ON c.id = m.competition_id
  LEFT JOIN competition_participants hp ON hp.id = m.home_participant_id
  LEFT JOIN opponents hp_opponent ON hp_opponent.id = hp.opponent_id
  LEFT JOIN competition_participants ap ON ap.id = m.away_participant_id
  LEFT JOIN opponents ap_opponent ON ap_opponent.id = ap.opponent_id
  LEFT JOIN team_profile tp ON tp.id = 1`;

export const PUBLIC_MATCH_DETAIL_COLUMNS = `${MATCH_DETAIL_COLUMNS}, s.label AS season_label,
  m.matchday_phase, m.matchday_number`;
export const PUBLIC_MATCH_DETAIL_JOINS = `${MATCH_DETAIL_JOINS} LEFT JOIN seasons s ON s.id = m.season_id`;

export async function readMatchDto(pool: Pool | PoolClient, matchId: string): Promise<MatchDto> {
  const row = (await pool.query<MatchRow>(
    `SELECT ${MATCH_DETAIL_COLUMNS} ${MATCH_DETAIL_JOINS} WHERE m.id = $1`,
    [matchId],
  )).rows[0];
  if (!row) throw new DomainError(404, "match_not_found");
  return matchDto(row);
}
