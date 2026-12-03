import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  AdminMatchesQuery,
  AdminRosterMembershipsQuery,
  CompetitionCreateRequest,
  CompetitionClockSettings,
  CompetitionDto,
  CompetitionParticipantDto,
  AdminCompetitionParticipantsDto,
  MatchCreateRequest,
  MatchDto,
  MatchEventCreateRequest,
  MatchEventCorrectionRequest,
  MatchEventDto,
  MatchEventSubtype,
  MatchParticipationDto,
  MatchParticipationFactClearRequest,
  MatchParticipationFactUpsertRequest,
  MatchResultSourceKind,
  LiveMatchState,
  LiveMatchScore,
  LiveMatchScoreAck,
  LiveMatchEventScore,
  LiveMatchScoreCommand,
  LiveMatchClock,
  LiveMatchClockAck,
  LiveMatchClockCommand,
  MatchEventKind,
  MatchEventSide,
  MatchResultDto,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
  MatchRescheduleRequest,
  SeasonArchiveRequest,
  SeasonReopenRequest,
  SeasonStatus,
  AdminPollDto,
  PollAnnounceRequest,
  PollCancelRequest,
  PollCreateRequest,
  PollDto,
  PollOpenRequest,
  PollOptionInput,
  PollVoteRequest,
  PollVoteResponse,
  PublicPollsDto,
  MatchStatus,
  MatchStatusResponse,
  PublicMatchScoreboardDto,
  OpponentCreateRequest,
  OpponentCorrectionRequest,
  OpponentDto,
  PlayerCreateRequest,
  PlayerCorrectionRequest,
  PlayerDto,
  AdminPlayerReferencesDto,
  AdminPlayerReferenceGroup,
  AdminPlayerReferenceItem,
  PublicMatchDto,
  PublicMatchesDto,
  PublicRosterDto,
  PublicTeamDto,
  RosterMembershipCreateRequest,
  RosterMembershipCorrectionRequest,
  RosterMembershipDto,
  RosterMembershipEndRequest,
  RosterMembershipRestoreRequest,
  RosterMembershipJerseyUpdateRequest,
  SeasonCreateRequest,
  SeasonRenameRequest,
  SeasonRosterInitializeRequest,
  SeasonRosterInitializeResult,
  SeasonDto,
  TeamConfigurationRequest,
  AdminTeamDto,
} from "@myteam/contracts";
import { DomainError, isPostgresErrorCode } from "./errors.js";
import { isValidCalendarDate } from "../domain/roster-membership-validation.js";
import { eligiblePollCandidateIds } from "./poll-eligibility.js";
import { lockMatchIdentityCandidate } from "./match-identity-lock.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import { getMatchVisibilityRules, isVisibilityHidden } from "./visibility.js";
import { syncScorePlaceholderGoals } from "./score-placeholder-goals.js";
import {
  clearMatchParticipationFact,
  freezeClockAndCloseParticipation,
  readMatchParticipation,
  upsertMatchParticipationFact,
} from "./match-participation.js";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import {
  MAX_CANDIDATES_PER_POLL,
  MIN_CANDIDATES_TO_OPEN,
  adminCandidateDto,
  adminPollDto,
  assertAnnouncementPolicy,
  assertAnnounceRequest,
  validatePollOptions,
  hashVoterKey,
  isVoteWindowOpen,
  pollDto,
  publicPollDto,
  publicSummaryDto,
  validateCancelReason,
  validateOpenRequest,
  validatePollCreateRequest,
  type CandidateRowLike,
} from "./polls.js";

import { capturePeriodMatches } from "./recognitions.js";
import { retainClosedPollBallots } from "./poll-retention.js";
import { issueVoterToken, readVoterToken } from "./voter-cookie.js";

export interface AdminActor {
  subject: string;
}

interface SeasonRow extends QueryResultRow {
  id: string;
  label: string;
  starts_on: string;
  ends_on: string;
  status: SeasonStatus;
  archived_at: Date | string | null;
}

interface TeamRow extends QueryResultRow {
  id: number;
  name: string | null;
  crest_url: string | null;
  social_profile_url: string | null;
  current_season_id: string | null;
  published_at: Date | string | null;
}

interface PlayerRow extends QueryResultRow {
  id: string;
  display_name: string;
  first_name: string | null;
  last_name: string | null;
}

interface MembershipRow extends QueryResultRow {
  id: string;
  player_id: string;
  season_id: string;
  jersey_number: number | null;
  active_from: string;
  active_until: string | null;
  archived_at: string | Date | null;
}

interface OpponentRow extends QueryResultRow {
  id: string;
  name: string;
  crest_url: string | null;
}

interface CompetitionRow extends QueryResultRow {
  id: string;
  season_id: string | null;
  name: string;
  category: CompetitionDto["category"];
  is_official: boolean;
  number_of_periods: number | null;
  period_duration_seconds: number | null;
  match_count: number;
}

interface CompetitionParticipantRow extends QueryResultRow {
  id: string;
  competition_id: string;
  display_name: string;
  provider_key: string | null;
  external_ref: string | null;
  logo_ref: string | null;
  source_kind: CompetitionParticipantDto["sourceKind"];
}

interface MatchRow extends QueryResultRow {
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

interface LiveSessionSnapshotRow extends QueryResultRow {
  id: string;
  match_id: string;
  client_id: string;
  state: "active" | "terminated";
  started_at: Date | string;
  auto_close_at: Date | string | null;
  ended_at: Date | string | null;
}

interface LiveScoreRow extends QueryResultRow {
  team_score: number;
  opponent_score: number;
  updated_at: Date | string;
  source_kind: string;
  live_command_id: string | null;
}

interface LiveClockRow extends QueryResultRow {
  session_id: string;
  command_id: string;
  period: number;
  elapsed_seconds: number;
  running: boolean;
  recorded_at: Date | string;
}

interface LiveClockCommandRow extends QueryResultRow {
  command_id: string;
  receipt_id: string;
  match_id: string;
  session_id: string;
  client_id: string;
  owner_subject: string;
  expected_previous_command_id: string | null;
  period: number;
  elapsed_seconds: number;
  running: boolean;
  recorded_at: Date | string;
}

interface LiveScoreCommandRow extends QueryResultRow {
  command_id: string;
  receipt_id: string;
  match_id: string;
  session_id: string;
  client_id: string;
  owner_subject: string;
  team_score: number;
  opponent_score: number;
  applied_at: Date | string;
}

interface MatchResultRow extends QueryResultRow {
  match_id: string;
  team_score: number | null;
  opponent_score: number | null;
  home_score: number | null;
  away_score: number | null;
  revision: number;
  source_kind: MatchResultSourceKind;
  live_command_id?: string | null;
  is_our_team?: boolean;
  recorded_at: Date | string;
  updated_at: Date | string;
}

interface MatchEventRow extends QueryResultRow {
  id: string;
  match_id: string;
  kind: MatchEventKind;
  team_side: MatchEventSide;
  credited_side: MatchEventSide;
  subtype: MatchEventSubtype | null;
  period: number | null;
  minute: number | null;
  player_id: string | null;
  player_name: string | null;
  assist_player_id: string | null;
  assist_player_name: string | null;
  subject_id: string | null;
  subject_player_id: string | null;
  subject_name: string | null;
  scorer_subject_id: string | null;
  scorer_subject_player_id: string | null;
  scorer_subject_name: string | null;
  assist_subject_id: string | null;
  assist_subject_player_id: string | null;
  assist_subject_name: string | null;
  out_subject_id: string | null;
  out_subject_player_id: string | null;
  out_subject_name: string | null;
  in_subject_id: string | null;
  in_subject_player_id: string | null;
  in_subject_name: string | null;
  client_event_id: string | null;
  source_kind: string;
  created_at: Date | string;
}

interface PublicMatchRow extends QueryResultRow {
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

async function inReadOnlySnapshot<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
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

function toDateTime(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function textOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = value.trim();
  return normalized.length === 0 ? null : normalized;
}

function validateHttpsUrl(value: string | null | undefined): string | null {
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

function validateSocialProfileUrl(value: string | null | undefined): string | null {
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

function validateMatchSchedule(scheduledAt: string | null, status: MatchStatusResponse): void {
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

export interface ValidatedMatchEventInput {
  kind: MatchEventKind;
  teamSide: MatchEventSide;
  creditedSide: MatchEventSide;
  subtype: MatchEventSubtype | null;
  period: number | null;
  minute: number | null;
  playerId: string | null;
  assistPlayerId: string | null;
  subjectId: string | null;
  scorerSubjectId: string | null;
  assistSubjectId: string | null;
  outSubjectId: string | null;
  inSubjectId: string | null;
  clientEventId: string | null;
}

/**
 * Pure normalization of the unified event contract.
 *
 * Legacy `side`/`period`/`playerId` and canonical
 * `creditedSide`/`periodIndex`/subject IDs are both accepted. Database-backed
 * subject resolution happens later inside the event transaction; this function
 * only enforces field combinations that do not require reading the lineup.
 */
export function validateMatchEventCreateInput(input: MatchEventCreateRequest): ValidatedMatchEventInput {
  const kind = input.kind;
  const subtype = input.subtype ?? null;
  const playerId = input.playerId ?? null;
  const assistPlayerId = input.assistPlayerId ?? null;
  const subjectId = input.subjectId ?? null;
  const scorerSubjectId = input.scorerSubjectId ?? null;
  const assistSubjectId = input.assistSubjectId ?? null;
  const outSubjectId = input.outSubjectId ?? null;
  const inSubjectId = input.inSubjectId ?? null;

  if (kind !== "goal" && subtype !== null) {
    throw new DomainError(400, "match_event_subtype_not_allowed");
  }

  const hasLegacySide = input.side !== undefined && input.side !== null;
  const hasCreditedSide = input.creditedSide !== undefined && input.creditedSide !== null;
  if (hasLegacySide && hasCreditedSide && input.side !== input.creditedSide) {
    // An own goal is an action by one side credited to the other.
    const ownGoalSidePair = subtype === "own_goal";
    if (!ownGoalSidePair) throw new DomainError(400, "match_event_side_conflict");
  }

  const hasTeamIdentity = playerId !== null || subjectId !== null || scorerSubjectId !== null
    || outSubjectId !== null || inSubjectId !== null;
  const creditedSide = input.creditedSide ?? input.side
    ?? (kind === "substitution" ? "team" : undefined);
  if (creditedSide === undefined) throw new DomainError(400, "match_event_side_required");
  const inferredSide: MatchEventSide = subtype === "own_goal"
    ? (creditedSide === "team" ? "opponent" : "team")
    : kind === "substitution" || hasTeamIdentity ? "team" : creditedSide;
  const teamSide: MatchEventSide = input.side ?? inferredSide;

  if (kind === "goal" && subtype === "own_goal" && creditedSide === teamSide) {
    throw new DomainError(400, "own_goal_requires_opposite_credit");
  }

  if (kind === "substitution") {
    if (outSubjectId === null || inSubjectId === null) {
      throw new DomainError(400, "match_event_substitution_subjects_required");
    }
    if (outSubjectId === inSubjectId) {
      throw new DomainError(400, "match_event_substitution_subjects_must_differ");
    }
    if (creditedSide !== "team") {
      throw new DomainError(400, "match_event_opponent_substitution_not_allowed");
    }
    if (playerId !== null || subjectId !== null || scorerSubjectId !== null || assistSubjectId !== null || assistPlayerId !== null) {
      throw new DomainError(400, "match_event_substitution_identity_not_allowed");
    }
  }

  if (kind === "goal") {
    if (subjectId !== null || outSubjectId !== null || inSubjectId !== null) {
      throw new DomainError(400, "match_event_subject_not_allowed");
    }
    if (creditedSide === "opponent" && subtype !== "own_goal"
        && (playerId !== null || scorerSubjectId !== null)) {
      throw new DomainError(400, "match_event_opponent_scorer_not_allowed");
    }
    if (subtype === "own_goal" && (playerId !== null || scorerSubjectId !== null || assistPlayerId !== null || assistSubjectId !== null)) {
      throw new DomainError(400, "match_event_own_goal_identity_not_allowed");
    }
    const hasAssist = assistPlayerId !== null || assistSubjectId !== null;
    if (hasAssist) {
      if (creditedSide !== "team" || subtype === "own_goal" || subtype === "penalty") {
        throw new DomainError(400, "match_event_assist_requires_team_goal");
      }
      if (playerId !== null && assistPlayerId !== null && playerId === assistPlayerId) {
        throw new DomainError(400, "match_event_assist_must_differ");
      }
      if (scorerSubjectId !== null && assistSubjectId !== null && scorerSubjectId === assistSubjectId) {
        throw new DomainError(400, "match_event_assist_must_differ");
      }
    }
  }

  if (kind === "yellow_card" || kind === "red_card") {
    if (scorerSubjectId !== null || assistSubjectId !== null || assistPlayerId !== null
        || outSubjectId !== null || inSubjectId !== null) {
      throw new DomainError(400, "match_event_assist_requires_goal");
    }
    if (creditedSide === "opponent" && (subjectId !== null || playerId !== null)) {
      throw new DomainError(400, "match_event_opponent_subject_not_allowed");
    }
  }

  const hasLegacyPeriod = input.period !== undefined && input.period !== null;
  const hasCanonicalPeriod = input.periodIndex !== undefined && input.periodIndex !== null;
  if (hasLegacyPeriod && hasCanonicalPeriod && input.period !== input.periodIndex) {
    throw new DomainError(400, "match_event_period_conflict");
  }
  const period = hasLegacyPeriod ? input.period! : hasCanonicalPeriod ? input.periodIndex! : null;
  const minute = input.minute ?? null;
  if (minute !== null && period === null) {
    throw new DomainError(422, "event_period_required_for_minute");
  }

  return {
    kind,
    teamSide,
    creditedSide,
    subtype,
    period,
    minute,
    playerId,
    assistPlayerId,
    subjectId,
    scorerSubjectId,
    assistSubjectId,
    outSubjectId,
    inSubjectId,
    clientEventId: textOrNull(input.clientEventId),
  };
}

function changesBetween(before: Record<string, unknown>, after: Record<string, unknown>): AuditChanges {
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
async function markAdminFieldAuthority(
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

function seasonDto(row: SeasonRow): SeasonDto {
  return {
    id: row.id,
    label: row.label,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    status: row.status,
    archivedAt: toDateTime(row.archived_at),
  };
}

function adminTeamDto(row: TeamRow): AdminTeamDto {
  return {
    id: 1,
    name: row.name,
    crestUrl: row.crest_url,
    socialProfileUrl: row.social_profile_url,
    currentSeasonId: row.current_season_id,
    publishedAt: toDateTime(row.published_at),
  };
}

function membershipDto(row: MembershipRow): RosterMembershipDto {
  return {
    id: row.id,
    playerId: row.player_id,
    seasonId: row.season_id,
    jerseyNumber: row.jersey_number,
    activeFrom: row.active_from,
    activeUntil: row.active_until,
    archivedAt: row.archived_at === null
      ? null
      : row.archived_at instanceof Date
        ? row.archived_at.toISOString()
        : row.archived_at,
  };
}

/**
 * Activate a player in a season: insert a new active membership, restore the
 * latest archived one, or keep the current active one. Adding a player is the
 * only creation path for the active roster; archive and restore are explicit
 * moves and never delete sport history.
 */
async function activateRosterMembership(
  client: PoolClient,
  playerId: string,
  seasonId: string,
  jerseyNumber: number | null | undefined,
  actor: AdminActor,
): Promise<RosterMembershipDto> {
  const season = (await client.query<{ starts_on: string }>(
    "SELECT starts_on::text FROM seasons WHERE id = $1",
    [seasonId],
  )).rows[0];
  if (!season) throw new DomainError(404, "season_not_found");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `roster:${playerId}:${seasonId}`,
  ]);

  const current = (await client.query<MembershipRow>(
    `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
     FROM season_roster_memberships
     WHERE player_id = $1 AND season_id = $2 AND archived_at IS NULL AND active_until IS NULL
     FOR UPDATE`,
    [playerId, seasonId],
  )).rows[0];
  if (current) {
    const nextJersey = jerseyNumber === undefined ? current.jersey_number : jerseyNumber;
    if (nextJersey === current.jersey_number) return membershipDto(current);
    const updated = (await client.query<MembershipRow>(
      `UPDATE season_roster_memberships SET jersey_number = $2
       WHERE id = $1
       RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
      [current.id, nextJersey],
    )).rows[0]!;
    await appendAudit(client, actor, "roster_membership", current.id, "update", {
      jerseyNumber: { before: current.jersey_number, after: updated.jersey_number },
    });
    return membershipDto(updated);
  }

  const archived = (await client.query<MembershipRow>(
    `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
     FROM season_roster_memberships
     WHERE player_id = $1 AND season_id = $2 AND archived_at IS NOT NULL
     ORDER BY archived_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [playerId, seasonId],
  )).rows[0];
  if (archived) {
    const nextJersey = jerseyNumber === undefined ? archived.jersey_number : jerseyNumber;
    const restored = (await client.query<MembershipRow>(
      `UPDATE season_roster_memberships
       SET archived_at = NULL, active_until = NULL, jersey_number = $2
       WHERE id = $1
       RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
      [archived.id, nextJersey],
    )).rows[0]!;
    await appendAudit(client, actor, "roster_membership", archived.id, "restore", {
      archivedAt: { before: archived.archived_at, after: null },
      activeUntil: { before: archived.active_until, after: null },
      jerseyNumber: { before: archived.jersey_number, after: restored.jersey_number },
    });
    return membershipDto(restored);
  }

  const initialized = await client.query(
    "SELECT 1 FROM season_roster_initializations WHERE season_id = $1",
    [seasonId],
  );
  if (initialized.rowCount === 0) {
    const anyMembership = await client.query(
      "SELECT 1 FROM season_roster_memberships WHERE season_id = $1 LIMIT 1",
      [seasonId],
    );
    if (anyMembership.rowCount === 0) {
      await client.query(
        `INSERT INTO season_roster_initializations
          (season_id, mode, source_season_id, selected_player_ids, initialized_by)
         VALUES ($1, 'empty', NULL, '{}'::uuid[], $2)`,
        [seasonId, actor.subject],
      );
      await appendAudit(client, actor, "season_roster", seasonId, "initialize", {
        mode: { before: null, after: "empty" },
        sourceSeasonId: { before: null, after: null },
        playerIds: { before: null, after: [] },
      });
    }
  }

  const id = randomUUID();
  const row = (await client.query<MembershipRow>(
    `INSERT INTO season_roster_memberships
      (id, player_id, season_id, jersey_number, active_from, active_until)
     VALUES ($1, $2, $3, $4, $5, NULL)
     RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
    [id, playerId, seasonId, jerseyNumber ?? null, season.starts_on],
  )).rows[0];
  if (!row) throw new Error("Roster membership insert returned no row");
  await appendAudit(client, actor, "roster_membership", id, "create", {
    playerId: { before: null, after: row.player_id },
    seasonId: { before: null, after: row.season_id },
    jerseyNumber: { before: null, after: row.jersey_number },
    activeFrom: { before: null, after: row.active_from },
  });
  return membershipDto(row);
}

function matchDisplayStatus(row: Pick<MatchRow, "status" | "is_live">) {
  return row.is_live === true ? "in_progress" : row.status;
}

function publicMatchDto(row: PublicMatchRow): PublicMatchDto {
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

function matchDto(row: MatchRow): MatchDto {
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

function matchParticipantDto(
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

const MATCH_DETAIL_COLUMNS = `m.id, m.season_id, m.opponent_id, m.competition_id,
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

const MATCH_DETAIL_JOINS = `FROM matches m
  LEFT JOIN competitions c ON c.id = m.competition_id
  LEFT JOIN competition_participants hp ON hp.id = m.home_participant_id
  LEFT JOIN opponents hp_opponent ON hp_opponent.id = hp.opponent_id
  LEFT JOIN competition_participants ap ON ap.id = m.away_participant_id
  LEFT JOIN opponents ap_opponent ON ap_opponent.id = ap.opponent_id
  LEFT JOIN team_profile tp ON tp.id = 1`;

const PUBLIC_MATCH_DETAIL_COLUMNS = `${MATCH_DETAIL_COLUMNS}, s.label AS season_label,
  m.matchday_phase, m.matchday_number`;
const PUBLIC_MATCH_DETAIL_JOINS = `${MATCH_DETAIL_JOINS} LEFT JOIN seasons s ON s.id = m.season_id`;

async function readMatchDto(pool: Pool | PoolClient, matchId: string): Promise<MatchDto> {
  const row = (await pool.query<MatchRow>(
    `SELECT ${MATCH_DETAIL_COLUMNS} ${MATCH_DETAIL_JOINS} WHERE m.id = $1`,
    [matchId],
  )).rows[0];
  if (!row) throw new DomainError(404, "match_not_found");
  return matchDto(row);
}

function matchResultDto(row: MatchResultRow): MatchResultDto {
  const recordedAt = toDateTime(row.recorded_at);
  const updatedAt = toDateTime(row.updated_at);
  if (recordedAt === null || updatedAt === null) throw new Error("Match result timestamps missing");
  return {
    matchId: row.match_id,
    teamScore: row.team_score,
    opponentScore: row.opponent_score,
    homeScore: row.home_score,
    awayScore: row.away_score,
    revision: row.revision,
    sourceKind: row.source_kind,
    recordedAt,
    updatedAt,
  };
}

function liveMatchScore(row: LiveScoreRow, matchStatus: MatchStatusResponse): LiveMatchScore {
  const provenance = row.source_kind === "live_goal" || row.source_kind === "live_score_command"
    ? "live_command"
    : row.source_kind === "admin_entry"
      ? (row.live_command_id ? "live_command" : "admin_entry")
      : row.source_kind === "external_official" ? "external_official" : "external_unofficial";
  return {
    teamScore: row.team_score,
    opponentScore: row.opponent_score,
    updatedAt: toDateTime(row.updated_at)!,
    isFinal: matchStatus === "completed",
    provenance,
    commandId: row.live_command_id,
  };
}

function liveMatchClock(row: LiveClockRow): LiveMatchClock {
  return {
    sessionId: row.session_id,
    commandId: row.command_id,
    period: row.period as 1 | 2,
    elapsedSeconds: row.elapsed_seconds,
    running: false,
    recordedAt: toDateTime(row.recorded_at)!,
  };
}

function sameClockCommand(
  row: LiveClockCommandRow,
  matchId: string,
  input: LiveMatchClockCommand,
  actor: AdminActor,
  proof: LiveSessionOwnership,
): boolean {
  return row.match_id === matchId
    && row.command_id === input.commandId
    && row.expected_previous_command_id === input.expectedPreviousCommandId
    && row.period === input.period
    && row.elapsed_seconds === input.elapsedSeconds
    && row.running === input.running
    && row.owner_subject === actor.subject
    && row.session_id === proof.sessionId
    && row.client_id === proof.clientId;
}

function liveClockAck(row: LiveClockCommandRow): LiveMatchClockAck {
  return {
    receiptId: row.receipt_id,
    commandId: row.command_id,
    sessionId: row.session_id,
    matchId: row.match_id,
    clientId: row.client_id,
    kind: "match.clock",
    status: "applied",
    recordedAt: toDateTime(row.recorded_at)!,
    period: row.period as 1 | 2,
    elapsedSeconds: row.elapsed_seconds,
    running: false,
  };
}

function sameScoreCommand(
  row: LiveScoreCommandRow,
  matchId: string,
  input: LiveMatchScoreCommand,
  actor: AdminActor,
  proof: LiveSessionOwnership,
): boolean {
  return row.match_id === matchId
    && row.command_id === input.commandId
    && row.team_score === input.teamScore
    && row.opponent_score === input.opponentScore
    && row.owner_subject === actor.subject
    && row.session_id === proof.sessionId
    && row.client_id === proof.clientId;
}

function scoreCommandAck(row: LiveScoreCommandRow): LiveMatchScoreAck {
  return {
    receiptId: row.receipt_id,
    commandId: row.command_id,
    sessionId: row.session_id,
    matchId: row.match_id,
    clientId: row.client_id,
    kind: "match.score",
    status: "applied",
    receivedAt: toDateTime(row.applied_at)!,
    teamScore: row.team_score,
    opponentScore: row.opponent_score,
  };
}

function identityMatches(
  existingSubjectId: string | null,
  existingPlayerId: string | null,
  inputSubjectId: string | null,
  inputPlayerId: string | null,
): boolean {
  if (inputSubjectId !== null) {
    if (existingSubjectId !== inputSubjectId) return false;
    return inputPlayerId === null || existingPlayerId === inputPlayerId;
  }
  if (inputPlayerId !== null) return existingPlayerId === inputPlayerId;
  return existingSubjectId === null && existingPlayerId === null;
}

function sameMatchEventPayload(existing: MatchEventRow, input: ValidatedMatchEventInput): boolean {
  const scorerMatches = input.kind === "goal"
    ? identityMatches(existing.scorer_subject_id, existing.player_id, input.scorerSubjectId, input.playerId)
    : identityMatches(existing.subject_id, existing.player_id, input.subjectId, input.playerId);
  const hasAssist = input.assistSubjectId !== null || input.assistPlayerId !== null;
  const assistMatches = input.kind === "goal"
    ? (hasAssist
        ? identityMatches(existing.assist_subject_id, existing.assist_player_id, input.assistSubjectId, input.assistPlayerId)
        : existing.assist_subject_id === null && existing.assist_player_id === null)
    : existing.assist_subject_id === null && existing.assist_player_id === null;
  return existing.kind === input.kind
    && existing.team_side === input.teamSide
    && existing.credited_side === input.creditedSide
    && existing.subtype === input.subtype
    && existing.period === input.period
    && existing.minute === input.minute
    && scorerMatches
    && assistMatches
    && existing.out_subject_id === input.outSubjectId
    && existing.in_subject_id === input.inSubjectId;
}

function matchEventSubjectDto(
  subjectId: string | null,
  playerId: string | null,
  displayName: string | null,
): MatchEventDto["subject"] {
  if (subjectId === null) return null;
  return {
    subjectId,
    playerId,
    displayName: displayName ?? "Giocatore",
  };
}

function matchEventDto(row: MatchEventRow): MatchEventDto {
  return {
    id: row.id,
    matchId: row.match_id,
    kind: row.kind,
    side: row.team_side,
    creditedSide: row.credited_side,
    subtype: row.subtype,
    period: row.period,
    periodIndex: row.period,
    minute: row.minute,
    player: row.player_id !== null && row.player_name !== null
      ? { id: row.player_id, displayName: row.player_name }
      : null,
    assist: row.assist_player_id !== null && row.assist_player_name !== null
      ? { id: row.assist_player_id, displayName: row.assist_player_name }
      : null,
    subject: matchEventSubjectDto(row.subject_id, row.subject_player_id, row.subject_name),
    scorerSubject: matchEventSubjectDto(row.scorer_subject_id, row.scorer_subject_player_id, row.scorer_subject_name),
    assistSubject: matchEventSubjectDto(row.assist_subject_id, row.assist_subject_player_id, row.assist_subject_name),
    outSubject: matchEventSubjectDto(row.out_subject_id, row.out_subject_player_id, row.out_subject_name),
    inSubject: matchEventSubjectDto(row.in_subject_id, row.in_subject_player_id, row.in_subject_name),
  };
}

const MATCH_EVENT_COLUMNS = `e.id, e.match_id, e.kind, e.team_side, e.credited_side, e.subtype,
  e.period, e.minute,
  e.player_id, p.display_name AS player_name,
  e.assist_player_id, a.display_name AS assist_player_name,
  e.subject_id, subj.player_id AS subject_player_id,
  COALESCE(subj_player.display_name, NULLIF(btrim(concat_ws(' ', subj.extra_first_name, subj.extra_last_name)), ''), 'Giocatore') AS subject_name,
  e.scorer_subject_id, scorer.player_id AS scorer_subject_player_id,
  COALESCE(scorer_player.display_name, NULLIF(btrim(concat_ws(' ', scorer.extra_first_name, scorer.extra_last_name)), ''), 'Giocatore') AS scorer_subject_name,
  e.assist_subject_id, assist_subj.player_id AS assist_subject_player_id,
  COALESCE(assist_player.display_name, NULLIF(btrim(concat_ws(' ', assist_subj.extra_first_name, assist_subj.extra_last_name)), ''), 'Giocatore') AS assist_subject_name,
  e.out_subject_id, out_subj.player_id AS out_subject_player_id,
  COALESCE(out_player.display_name, NULLIF(btrim(concat_ws(' ', out_subj.extra_first_name, out_subj.extra_last_name)), ''), 'Giocatore') AS out_subject_name,
  e.in_subject_id, in_subj.player_id AS in_subject_player_id,
  COALESCE(in_player.display_name, NULLIF(btrim(concat_ws(' ', in_subj.extra_first_name, in_subj.extra_last_name)), ''), 'Giocatore') AS in_subject_name,
  e.client_event_id, e.source_kind, e.created_at`;
const MATCH_EVENT_RELATED_JOINS = `
  LEFT JOIN players p ON p.id = e.player_id
  LEFT JOIN players a ON a.id = e.assist_player_id
  LEFT JOIN match_lineup_subjects subj ON subj.id = e.subject_id AND subj.match_id = e.match_id
  LEFT JOIN players subj_player ON subj_player.id = subj.player_id
  LEFT JOIN match_lineup_subjects scorer ON scorer.id = e.scorer_subject_id AND scorer.match_id = e.match_id
  LEFT JOIN players scorer_player ON scorer_player.id = scorer.player_id
  LEFT JOIN match_lineup_subjects assist_subj ON assist_subj.id = e.assist_subject_id AND assist_subj.match_id = e.match_id
  LEFT JOIN players assist_player ON assist_player.id = assist_subj.player_id
  LEFT JOIN match_lineup_subjects out_subj ON out_subj.id = e.out_subject_id AND out_subj.match_id = e.match_id
  LEFT JOIN players out_player ON out_player.id = out_subj.player_id
  LEFT JOIN match_lineup_subjects in_subj ON in_subj.id = e.in_subject_id AND in_subj.match_id = e.match_id
  LEFT JOIN players in_player ON in_player.id = in_subj.player_id`;
const MATCH_EVENT_JOINS = `FROM (SELECT * FROM match_events WHERE retired_at IS NULL) e${MATCH_EVENT_RELATED_JOINS}`;
const MATCH_EVENT_COMMAND_JOINS = `FROM match_events e${MATCH_EVENT_RELATED_JOINS}`;

interface ResolvedLineupSubject {
  subjectId: string;
  playerId: string | null;
}

/**
 * Resolve a legacy player or canonical subject to the stable match subject.
 * Ambiguous or unmapped legacy references fail closed instead of guessing.
 */
export async function resolveLineupSubject(
  client: PoolClient,
  matchId: string,
  subjectId: string | null,
  playerId: string | null,
): Promise<ResolvedLineupSubject | null> {
  if (subjectId === null && playerId === null) return null;
  const row = subjectId !== null
    ? (await client.query<{ id: string; player_id: string | null }>(
        "SELECT id, player_id FROM match_lineup_subjects WHERE match_id = $1 AND id = $2",
        [matchId, subjectId],
      )).rows[0]
    : (await client.query<{ id: string; player_id: string | null }>(
        "SELECT id, player_id FROM match_lineup_subjects WHERE match_id = $1 AND player_id = $2",
        [matchId, playerId],
      )).rows[0];
  if (!row) {
    if (subjectId !== null) throw new DomainError(404, "lineup_subject_not_found");
    throw new DomainError(409, "lineup_subject_resolution_required");
  }
  if (subjectId !== null && playerId !== null && row.player_id !== playerId) {
    throw new DomainError(400, "match_event_identity_conflict");
  }
  const current = await client.query(
    `SELECT 1
     FROM match_lineup_entries entry
     JOIN match_lineups lineup ON lineup.id = entry.lineup_id
     WHERE lineup.match_id = $1 AND entry.subject_id = $2
       AND lineup.revision = (SELECT max(revision) FROM match_lineups WHERE match_id = $1)`,
    [matchId, row.id],
  );
  if (current.rowCount === 0) {
    if (subjectId !== null) throw new DomainError(404, "lineup_subject_not_found");
    throw new DomainError(409, "lineup_subject_resolution_required");
  }
  return { subjectId: row.id, playerId: row.player_id };
}

interface ResolvedEventIdentities {
  subjectId: string | null;
  subjectPlayerId: string | null;
  scorerSubjectId: string | null;
  scorerPlayerId: string | null;
  assistSubjectId: string | null;
  assistPlayerId: string | null;
  outSubjectId: string | null;
  inSubjectId: string | null;
}

async function resolveMatchEventIdentities(
  client: PoolClient,
  matchId: string,
  input: ValidatedMatchEventInput,
): Promise<ResolvedEventIdentities> {
  const empty: ResolvedEventIdentities = {
    subjectId: null, subjectPlayerId: null,
    scorerSubjectId: null, scorerPlayerId: null,
    assistSubjectId: null, assistPlayerId: null,
    outSubjectId: null, inSubjectId: null,
  };
  if (input.kind === "goal") {
    const scorer = await resolveLineupSubject(client, matchId, input.scorerSubjectId, input.playerId);
    const assist = await resolveLineupSubject(client, matchId, input.assistSubjectId, input.assistPlayerId);
    if (assist !== null && scorer === null) throw new DomainError(400, "match_event_assist_requires_scorer");
    if (assist !== null && scorer !== null && assist.subjectId === scorer.subjectId) {
      throw new DomainError(400, "match_event_assist_must_differ");
    }
    return {
      ...empty,
      scorerSubjectId: scorer?.subjectId ?? null,
      scorerPlayerId: scorer?.playerId ?? null,
      assistSubjectId: assist?.subjectId ?? null,
      assistPlayerId: assist?.playerId ?? null,
    };
  }
  if (input.kind === "substitution") {
    const outSubject = await resolveLineupSubject(client, matchId, input.outSubjectId, null);
    const inSubject = await resolveLineupSubject(client, matchId, input.inSubjectId, null);
    if (outSubject === null || inSubject === null) {
      throw new DomainError(400, "match_event_substitution_subjects_required");
    }
    return {
      ...empty,
      outSubjectId: outSubject.subjectId,
      inSubjectId: inSubject.subjectId,
    };
  }
  const subject = await resolveLineupSubject(client, matchId, input.subjectId, input.playerId);
  return {
    ...empty,
    subjectId: subject?.subjectId ?? null,
    subjectPlayerId: subject?.playerId ?? null,
  };
}

interface GoalScoreOutcome {
  score: LiveMatchEventScore;
  revisionBefore: number;
  revisionAfter: number;
}

/**
 * Increment exactly one authoritative side once and persist the receipt delta
 * in the same transaction as the event row. `match_results` is never derived
 * from counting events: an admin correction changes the baseline, and later
 * goals add to that baseline.
 */
async function applyGoalScoreDelta(
  client: PoolClient,
  match: MatchRow,
  eventId: string,
  commandId: string | null,
  creditedSide: MatchEventSide,
  actor: AdminActor,
  sourceKind: "admin_entry" | "live_command",
): Promise<GoalScoreOutcome> {
  const current = (await client.query<MatchResultRow>(
    `SELECT match_id, team_score, opponent_score, home_score, away_score, revision, source_kind, recorded_at, updated_at
     FROM match_results WHERE match_id = $1 FOR UPDATE`,
    [match.id],
  )).rows[0];

  const participantMatch = match.home_participant_id != null && match.away_participant_id != null;
  const ourParticipant = match.our_participant_id ?? null;
  const ourIsHome = participantMatch && ourParticipant !== null && match.home_participant_id === ourParticipant;
  const ourIsAway = participantMatch && ourParticipant !== null && match.away_participant_id === ourParticipant;
  const ourSideKnown = ourIsHome || ourIsAway;

  let teamScore = current?.team_score ?? null;
  let opponentScore = current?.opponent_score ?? null;
  let homeScore = current?.home_score ?? null;
  let awayScore = current?.away_score ?? null;
  if (teamScore === null && homeScore !== null && awayScore !== null && ourSideKnown) {
    teamScore = ourIsHome ? homeScore : awayScore;
    opponentScore = ourIsHome ? awayScore : homeScore;
  }
  if (teamScore === null) teamScore = 0;
  if (opponentScore === null) opponentScore = 0;
  if (creditedSide === "team") teamScore += 1;
  else opponentScore += 1;
  if (teamScore > 99 || opponentScore > 99) throw new DomainError(409, "match_score_limit_reached");
  if (ourSideKnown) {
    homeScore = ourIsHome ? teamScore : opponentScore;
    awayScore = ourIsHome ? opponentScore : teamScore;
  }

  const revisionBefore = current?.revision ?? 0;
  // A goal written by the owning LIVE session derives the score as a LIVE
  // command; a goal inserted through an administrative path is an admin entry.
  const resultSourceKind: MatchResultSourceKind = sourceKind === "live_command" ? "live_goal" : "admin_entry";
  const updated = (await client.query<MatchResultRow>(
    `INSERT INTO match_results
       (match_id, team_score, opponent_score, home_score, away_score, source_kind, recorded_by, revision)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
     ON CONFLICT (match_id) DO UPDATE
       SET team_score = EXCLUDED.team_score,
           opponent_score = EXCLUDED.opponent_score,
           home_score = EXCLUDED.home_score,
           away_score = EXCLUDED.away_score,
           source_kind = EXCLUDED.source_kind,
           recorded_by = EXCLUDED.recorded_by,
           revision = match_results.revision + 1,
           updated_at = now()
     RETURNING match_id, team_score, opponent_score, home_score, away_score, revision, source_kind, recorded_at, updated_at`,
    [match.id, teamScore, opponentScore, homeScore, awayScore, resultSourceKind, actor.subject],
  )).rows[0]!;

  await client.query(
    `INSERT INTO match_score_deltas
       (id, match_id, event_id, command_id, credited_side, team_delta, opponent_delta,
        result_revision_before, result_revision_after,
        team_score_after, opponent_score_after, home_score_after, away_score_after,
        source_kind, actor_subject, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      randomUUID(),
      match.id,
      eventId,
      commandId,
      creditedSide,
      creditedSide === "team" ? 1 : 0,
      creditedSide === "opponent" ? 1 : 0,
      revisionBefore,
      updated.revision,
      updated.team_score,
      updated.opponent_score,
      updated.home_score,
      updated.away_score,
      sourceKind,
      actor.subject,
      `goal_event:${eventId}`,
    ],
  );

  await appendAudit(
    client,
    actor,
    "match_result",
    match.id,
    current ? "update" : "create",
    current
      ? changesBetween(
          {
            teamScore: current.team_score,
            opponentScore: current.opponent_score,
            homeScore: current.home_score,
            awayScore: current.away_score,
            revision: current.revision,
          },
          {
            teamScore: updated.team_score,
            opponentScore: updated.opponent_score,
            homeScore: updated.home_score,
            awayScore: updated.away_score,
            revision: updated.revision,
          },
        )
      : {
          teamScore: { before: null, after: updated.team_score },
          opponentScore: { before: null, after: updated.opponent_score },
          ...(updated.home_score === null ? {} : { homeScore: { before: null, after: updated.home_score } }),
          ...(updated.away_score === null ? {} : { awayScore: { before: null, after: updated.away_score } }),
          revision: { before: null, after: updated.revision },
        },
    `goal_event:${eventId}`,
    sourceKind,
  );

  return {
    score: {
      teamScore: updated.team_score,
      opponentScore: updated.opponent_score,
      homeScore: updated.home_score,
      awayScore: updated.away_score,
      revision: updated.revision,
    },
    revisionBefore,
    revisionAfter: updated.revision,
  };
}

async function readGoalScoreSnapshot(
  client: PoolClient,
  matchId: string,
  eventId: string,
): Promise<LiveMatchEventScore | null> {
  const row = (await client.query<{
    team_score_after: number | null;
    opponent_score_after: number | null;
    home_score_after: number | null;
    away_score_after: number | null;
    result_revision_after: number;
  }>(
    `SELECT team_score_after, opponent_score_after, home_score_after, away_score_after, result_revision_after
     FROM match_score_deltas WHERE match_id = $1 AND event_id = $2`,
    [matchId, eventId],
  )).rows[0];
  if (!row) return null;
  return {
    teamScore: row.team_score_after,
    opponentScore: row.opponent_score_after,
    homeScore: row.home_score_after,
    awayScore: row.away_score_after,
    revision: row.result_revision_after,
  };
}

interface PollRow extends QueryResultRow {
  id: string;
  kind: "potm" | "player_of_month" | "generic";
  title: string;
  description: string | null;
  status: "draft" | "open" | "closed" | "announced" | "cancelled";
  vote_mode: "anonymous" | "named";
  match_id: string | null;
  period_start: string | null;
  period_end: string | null;
  opens_at: Date | string | null;
  scheduled_opens_at: Date | string | null;
  closes_at: Date | string | null;
  candidates_frozen_at: Date | string | null;
  closed_at: Date | string | null;
  announced_at: Date | string | null;
  result_visibility: "hidden" | "full" | "winners";
  recognition_match_ids: string[] | null;
  cover_image_url: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PollCandidateRow extends QueryResultRow, CandidateRowLike {}

const POLL_COLUMNS = `id, kind, title, description, status, vote_mode, match_id, period_start, period_end,
  opens_at, scheduled_opens_at, closes_at, candidates_frozen_at, closed_at, announced_at, result_visibility, recognition_match_ids, cover_image_url, created_at, updated_at`;

const POLL_CANDIDATE_COLUMNS = `c.id, c.player_id, COALESCE(c.option_label, p.display_name) AS display_name, c.sort_order,
  COALESCE(v.vote_count, 0)::int AS vote_count`;

const POLL_CANDIDATE_JOINS = `FROM poll_candidates c
  LEFT JOIN players p ON p.id = c.player_id
  LEFT JOIN (
    SELECT candidate_id, sum(votes)::bigint AS vote_count FROM (
             SELECT candidate_id, count(*)::bigint AS votes FROM poll_votes WHERE poll_id = $1 GROUP BY candidate_id
             UNION ALL
             SELECT candidate_id, vote_count AS votes FROM poll_vote_aggregates WHERE poll_id = $1
           ) totals GROUP BY candidate_id
  ) v ON v.candidate_id = c.id
  WHERE c.poll_id = $1`;

const PLAYER_REFERENCE_ITEM_LIMIT = 8;

interface PlayerMatchReferenceRow extends QueryResultRow {
  scheduled_date: string | null;
  scheduled_time: string | null;
  scheduled_at: Date | string | null;
  status: string;
  home_display_name: string | null;
  away_display_name: string | null;
  legacy_team_name: string | null;
  legacy_opponent_name: string | null;
  total_count: number;
}

interface PlayerRosterReferenceRow extends QueryResultRow {
  label: string;
  active_from: string;
  active_until: string | null;
  total_count: number;
}

interface PlayerPollReferenceRow extends QueryResultRow {
  title: string;
  status: string;
  period_start: string | null;
  period_end: string | null;
  total_count: number;
}

interface PlayerRecognitionReferenceRow extends QueryResultRow {
  kind: string;
  reference_kind: "match" | "period";
  period_start: string | null;
  period_end: string | null;
  status: string;
  total_count: number;
}

interface PlayerPhotoReferenceRow extends QueryResultRow {
  updated_at: Date | string;
  total_count: number;
}

function italianReferenceDate(value: string | Date | null): string | null {
  if (value === null) return null;
  const iso = value instanceof Date ? value.toISOString() : value;
  const day = iso.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : null;
}

function referenceDetail(parts: Array<string | null>): string | null {
  const value = parts.filter((part): part is string => Boolean(part)).join(" · ");
  return value || null;
}

function playerMatchStatusLabel(status: string): string {
  switch (status) {
    case "scheduled": return "Programmata";
    case "to_be_scheduled": return "Da programmare";
    case "postponed": return "Rinviata";
    case "cancelled": return "Annullata";
    case "completed": return "Completata";
    default: return "Stato non disponibile";
  }
}

function playerPollStatusLabel(status: string): string {
  switch (status) {
    case "draft": return "Bozza";
    case "open": return "Aperta";
    case "closed": return "Chiusa";
    case "announced": return "Annunciata";
    case "cancelled": return "Annullata";
    default: return "Stato non disponibile";
  }
}

function playerRecognitionStatusLabel(status: string): string {
  switch (status) {
    case "private": return "Privato";
    case "published": return "Pubblicato";
    case "revoked": return "Revocato";
    default: return "Stato non disponibile";
  }
}

function referenceGroup(
  kind: AdminPlayerReferenceGroup["kind"],
  label: string,
  count: number,
  items: AdminPlayerReferenceItem[],
  blocksDeletion: boolean,
): AdminPlayerReferenceGroup {
  return { kind, label, count, items, truncated: count > items.length, blocksDeletion };
}

/**
 * A player is a durable identity shared by the roster, match history and
 * awards. The deletion preview is deliberately grouped and human-readable so
 * the Admin can see exactly what would be removed or what keeps the identity
 * alive, without exposing database identifiers.
 */
async function readPlayerReferences(
  reader: Pool | PoolClient,
  player: PlayerRow,
): Promise<AdminPlayerReferencesDto> {
  const matchResult = await reader.query<PlayerMatchReferenceRow>(
    `WITH referenced_matches AS (
       SELECT entry.match_id
       FROM match_lineup_entries entry
       JOIN match_lineups lineup ON lineup.id = entry.lineup_id
       WHERE entry.player_id = $1
         AND entry.present
         AND lineup.revision = (
           SELECT max(current_lineup.revision)
           FROM match_lineups current_lineup
           WHERE current_lineup.match_id = entry.match_id
         )
       UNION
       SELECT interval.match_id
       FROM match_participation_intervals interval
       JOIN match_lineup_subjects subject ON subject.id = interval.lineup_subject_id
       WHERE subject.player_id = $1
       UNION
       SELECT fact.match_id
       FROM match_participation_facts fact
       JOIN match_lineup_subjects subject ON subject.id = fact.lineup_subject_id
       WHERE subject.player_id = $1
       UNION
       SELECT event.match_id
       FROM match_events event
       WHERE event.player_id = $1
          OR event.assist_player_id = $1
          OR EXISTS (
            SELECT 1
            FROM match_lineup_subjects subject
            WHERE subject.match_id = event.match_id
              AND subject.player_id = $1
              AND subject.id IN (
                event.subject_id, event.scorer_subject_id, event.assist_subject_id,
                event.out_subject_id, event.in_subject_id
              )
          )
     )
     SELECT m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.scheduled_at, m.status,
            CASE WHEN hp.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.name), ''), hp.display_name)
                 ELSE COALESCE(NULLIF(btrim(ho.name), ''), hp.display_name) END AS home_display_name,
            CASE WHEN ap.id = c.our_participant_id THEN COALESCE(NULLIF(btrim(tp.name), ''), ap.display_name)
                 ELSE COALESCE(NULLIF(btrim(ao.name), ''), ap.display_name) END AS away_display_name,
            NULLIF(btrim(tp.name), '') AS legacy_team_name,
            o.name AS legacy_opponent_name,
            count(*) OVER()::int AS total_count
     FROM referenced_matches ref
     JOIN matches m ON m.id = ref.match_id
     LEFT JOIN competitions c ON c.id = m.competition_id
     LEFT JOIN team_profile tp ON tp.id = 1
     LEFT JOIN competition_participants hp ON hp.id = m.home_participant_id
     LEFT JOIN opponents ho ON ho.id = hp.opponent_id
     LEFT JOIN competition_participants ap ON ap.id = m.away_participant_id
     LEFT JOIN opponents ao ON ao.id = ap.opponent_id
     LEFT JOIN opponents o ON o.id = m.opponent_id
     ORDER BY COALESCE(m.scheduled_date, (m.scheduled_at AT TIME ZONE 'UTC')::date) DESC NULLS LAST, m.id
     LIMIT $2`,
    [player.id, PLAYER_REFERENCE_ITEM_LIMIT],
  );
  const matchItems: AdminPlayerReferenceItem[] = matchResult.rows.map((row) => {
    const home = row.home_display_name ?? row.legacy_team_name;
    const away = row.away_display_name ?? row.legacy_opponent_name;
    const scheduledAt = !row.scheduled_date && row.scheduled_at
      ? new Date(row.scheduled_at instanceof Date ? row.scheduled_at.toISOString() : row.scheduled_at)
      : null;
    return {
      label: home && away ? `${home} – ${away}` : "Partita",
      detail: referenceDetail([
        italianReferenceDate(row.scheduled_date ?? scheduledAt),
        row.scheduled_time ?? (scheduledAt
          ? scheduledAt.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Rome" })
          : null),
        playerMatchStatusLabel(row.status),
      ]),
    };
  });
  const matchCount = matchResult.rows[0]?.total_count ?? 0;

  const rosterResult = await reader.query<PlayerRosterReferenceRow>(
    `SELECT s.label, membership.active_from::text, membership.active_until::text,
            count(*) OVER()::int AS total_count
     FROM season_roster_memberships membership
     JOIN seasons s ON s.id = membership.season_id
     WHERE membership.player_id = $1
     ORDER BY s.starts_on DESC, membership.active_from DESC, membership.id
     LIMIT $2`,
    [player.id, PLAYER_REFERENCE_ITEM_LIMIT],
  );
  const rosterItems: AdminPlayerReferenceItem[] = rosterResult.rows.map((row) => ({
    label: row.label,
    detail: referenceDetail([
      `dal ${italianReferenceDate(row.active_from)}`,
      row.active_until ? `al ${italianReferenceDate(row.active_until)}` : "attivo",
    ]),
  }));
  const rosterCount = rosterResult.rows[0]?.total_count ?? 0;

  const pollResult = await reader.query<PlayerPollReferenceRow>(
    `SELECT poll.title, poll.status, poll.period_start::text, poll.period_end::text,
            count(*) OVER()::int AS total_count
     FROM poll_candidates candidate
     JOIN polls poll ON poll.id = candidate.poll_id
     WHERE candidate.player_id = $1
     ORDER BY poll.created_at DESC, poll.id
     LIMIT $2`,
    [player.id, PLAYER_REFERENCE_ITEM_LIMIT],
  );
  const pollItems: AdminPlayerReferenceItem[] = pollResult.rows.map((row) => ({
    label: row.title,
    detail: referenceDetail([
      row.period_start && row.period_end
        ? `${italianReferenceDate(row.period_start)} – ${italianReferenceDate(row.period_end)}`
        : null,
      playerPollStatusLabel(row.status),
    ]),
  }));
  const pollCount = pollResult.rows[0]?.total_count ?? 0;

  const recognitionResult = await reader.query<PlayerRecognitionReferenceRow>(
    `SELECT recognition.kind, recognition.reference_kind, recognition.period_start::text,
            recognition.period_end::text, recognition.status, count(*) OVER()::int AS total_count
     FROM recognition_players recipient
     JOIN recognitions recognition ON recognition.id = recipient.recognition_id
     WHERE recipient.player_id = $1
     ORDER BY recognition.created_at DESC, recognition.id
     LIMIT $2`,
    [player.id, PLAYER_REFERENCE_ITEM_LIMIT],
  );
  const recognitionItems: AdminPlayerReferenceItem[] = recognitionResult.rows.map((row) => ({
    label: row.kind,
    detail: referenceDetail([
      row.reference_kind === "period" && row.period_start && row.period_end
        ? `${italianReferenceDate(row.period_start)} – ${italianReferenceDate(row.period_end)}`
        : "Riconoscimento legato alla partita",
      playerRecognitionStatusLabel(row.status),
    ]),
  }));
  const recognitionCount = recognitionResult.rows[0]?.total_count ?? 0;

  const photoResult = await reader.query<PlayerPhotoReferenceRow>(
    `SELECT updated_at, count(*) OVER()::int AS total_count
     FROM current_media_photos
     WHERE resource_type = 'player' AND resource_id = $1`,
    [player.id],
  );
  const photoCount = photoResult.rows[0]?.total_count ?? 0;
  const photoItems: AdminPlayerReferenceItem[] = photoCount > 0
    ? [{ label: "Foto profilo", detail: "Verrà rimossa con il giocatore" }]
    : [];

  const references = [
    referenceGroup("matches", "Partite", matchCount, matchItems, true),
    referenceGroup("polls", "Votazioni", pollCount, pollItems, true),
    referenceGroup("recognitions", "Riconoscimenti", recognitionCount, recognitionItems, true),
    referenceGroup("roster", "Rose stagionali", rosterCount, rosterItems, false),
    referenceGroup("photo", "Foto", photoCount, photoItems, false),
  ].filter((group) => group.count > 0);

  return {
    playerId: player.id,
    displayName: player.display_name,
    canDelete: references.every((group) => !group.blocksDeletion),
    references,
  };
}

export class PlatformService {
  constructor(private readonly pool: Pool) {}

  async listAdminSeasons(): Promise<SeasonDto[]> {
    const result = await this.pool.query<SeasonRow>(
      `SELECT id, label, starts_on::text, ends_on::text, status, archived_at
       FROM seasons
       ORDER BY starts_on DESC, ends_on DESC, lower(label), label, id`,
    );
    return result.rows.map(seasonDto);
  }

  async listAdminPlayers(): Promise<PlayerDto[]> {
    const result = await this.pool.query<PlayerRow>(
      `SELECT id, display_name, first_name, last_name
       FROM players
       ORDER BY lower(display_name), display_name, id`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      firstName: row.first_name,
      lastName: row.last_name,
    }));
  }

  async listAdminRosterMemberships(query: AdminRosterMembershipsQuery): Promise<RosterMembershipDto[]> {
    const result = await this.pool.query<MembershipRow>(
      `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
       FROM season_roster_memberships
       WHERE ($1::uuid IS NULL OR season_id = $1::uuid)
         AND ($2::uuid IS NULL OR player_id = $2::uuid)
       ORDER BY season_id, active_from, id`,
      [query.seasonId ?? null, query.playerId ?? null],
    );
    return result.rows.map(membershipDto);
  }

  async listAdminOpponents(): Promise<OpponentDto[]> {
    const result = await this.pool.query<OpponentRow>(
      `SELECT id, name, crest_url
       FROM opponents
       ORDER BY lower(name), name, id`,
    );
    return result.rows.map((row) => ({ id: row.id, name: row.name, crestUrl: row.crest_url }));
  }

  async listAdminCompetitions(): Promise<CompetitionDto[]> {
    const result = await this.pool.query<CompetitionRow>(
      `SELECT c.id, c.season_id, c.name, c.category, c.is_official, c.number_of_periods, c.period_duration_seconds,
              (SELECT count(*)::int FROM matches m WHERE m.competition_id = c.id) AS match_count
       FROM competitions c
       ORDER BY lower(c.name), c.name, c.category, c.id`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      seasonId: row.season_id,
      name: row.name,
      category: row.category,
      isOfficial: row.is_official,
      numberOfPeriods: row.number_of_periods,
      periodDurationSeconds: row.period_duration_seconds,
      matchCount: row.match_count,
    }));
  }

  async listAdminMatches(query: AdminMatchesQuery): Promise<MatchDto[]> {
    const result = await this.pool.query<MatchRow>(
      `SELECT ${MATCH_DETAIL_COLUMNS}
       ${MATCH_DETAIL_JOINS}
       WHERE ($1::uuid IS NULL OR m.season_id = $1::uuid)
         AND ($2::boolean OR m.archived_at IS NULL)
       ORDER BY m.scheduled_date ASC NULLS LAST, m.scheduled_time ASC NULLS LAST, m.id`,
      [query.seasonId ?? null, query.includeArchived === true],
    );
    return result.rows.map(matchDto);
  }

  async archiveMatch(matchId: string, reason: string, actor: AdminActor): Promise<MatchDto> {
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MatchRow & { active_live: boolean }>(
        `SELECT ${MATCH_DETAIL_COLUMNS},
                EXISTS (SELECT 1 FROM live_sessions ls WHERE ls.match_id=m.id AND ls.state='active') AS active_live
         ${MATCH_DETAIL_JOINS} WHERE m.id=$1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (!current.is_provider_match) throw new DomainError(409, "manual_match_must_be_deleted");
      if (current.active_live) throw new DomainError(409, "match_live_session_active");
      if (current.archived_at) return matchDto(current);
      const updated = await client.query<MatchRow>(
        "UPDATE matches SET archived_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=$1 RETURNING id",
        [matchId],
      );
      if (!updated.rowCount) throw new DomainError(404, "match_not_found");
      await appendAudit(client, actor, "match", matchId, "archive", {
        archivedAt: { before: null, after: new Date().toISOString() },
      }, reason);
      return readMatchDto(client, matchId);
    });
  }

  async unarchiveMatch(matchId: string, reason: string, actor: AdminActor): Promise<MatchDto> {
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MatchRow>(
        `SELECT ${MATCH_DETAIL_COLUMNS} ${MATCH_DETAIL_JOINS} WHERE m.id=$1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (!current.is_provider_match) throw new DomainError(409, "manual_match_must_be_deleted");
      if (!current.archived_at) return matchDto(current);
      await client.query("UPDATE matches SET archived_at=NULL, updated_at=clock_timestamp() WHERE id=$1", [matchId]);
      await appendAudit(client, actor, "match", matchId, "unarchive", {
        archivedAt: { before: toDateTime(current.archived_at), after: null },
      }, reason);
      return readMatchDto(client, matchId);
    });
  }

  async deleteManualMatch(matchId: string, reason: string, actor: AdminActor): Promise<{ id: string; deleted: true }> {
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MatchRow & { active_live: boolean }>(
        `SELECT ${MATCH_DETAIL_COLUMNS},
                EXISTS (SELECT 1 FROM live_sessions ls WHERE ls.match_id=m.id AND ls.state='active') AS active_live
         ${MATCH_DETAIL_JOINS} WHERE m.id=$1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (current.is_provider_match) throw new DomainError(409, "provider_match_must_be_archived");
      if (current.active_live) throw new DomainError(409, "match_live_session_active");

      const scopedRecognitions = await client.query<{ id: string; match_ids: string[] }>(
        `SELECT id, match_ids FROM recognitions WHERE $1::uuid = ANY(match_ids) FOR UPDATE`, [matchId],
      );
      for (const recognition of scopedRecognitions.rows) {
        const nextIds = recognition.match_ids.filter((id) => id !== matchId);
        await client.query(
          "UPDATE recognitions SET match_ids=$2::uuid[], updated_at=clock_timestamp() WHERE id=$1",
          [recognition.id, nextIds],
        );
        await appendAudit(client, actor, "recognition", recognition.id, "match_scope_member_removed", {
          matchIds: { before: recognition.match_ids, after: nextIds },
        }, reason);
      }
      await client.query("DELETE FROM visibility_overrides WHERE scope_type='match' AND scope_id=$1", [matchId]);
      await client.query("DELETE FROM csi_field_authority WHERE entity_type='match' AND entity_id=$1", [matchId]);
      await appendAudit(client, actor, "match", matchId, "delete", {
        seasonId: { before: current.season_id, after: null },
        competitionId: { before: current.competition_id, after: null },
        status: { before: current.status, after: null },
        scheduledDate: { before: current.scheduled_date, after: null },
        scheduledTime: { before: current.scheduled_time, after: null },
        archivedAt: { before: toDateTime(current.archived_at ?? null), after: null },
        associatedData: { before: "retained", after: "cascade_deleted" },
      }, reason);
      await client.query("DELETE FROM matches WHERE id=$1", [matchId]);
      return { id: matchId, deleted: true };
    });
  }

  async archiveSeason(seasonId: string, input: SeasonArchiveRequest, actor: AdminActor): Promise<SeasonDto> {
    return this.transitionSeasonStatus(seasonId, "active", "archived", input.expectedStatus, input.reason, actor);
  }

  async renameSeason(seasonId: string, input: SeasonRenameRequest, actor: AdminActor): Promise<SeasonDto> {
    const label = input.label.trim();
    if (!label) throw new DomainError(400, "invalid_season_label");

    try {
      return await inTransaction(this.pool, async (client) => {
        const current = (await client.query<SeasonRow>(
          `SELECT id, label, starts_on::text, ends_on::text, status, archived_at
           FROM seasons WHERE id = $1 FOR UPDATE`,
          [seasonId],
        )).rows[0];
        if (!current) throw new DomainError(404, "season_not_found");
        if (current.label !== input.expectedLabel) throw new DomainError(409, "season_label_conflict");

        const result = await client.query<SeasonRow>(
          `UPDATE seasons SET label = $2
           WHERE id = $1
           RETURNING id, label, starts_on::text, ends_on::text, status, archived_at`,
          [seasonId, label],
        );
        const row = result.rows[0];
        if (!row) throw new Error("Season rename returned no row");
        if (current.label !== row.label) {
          await appendAudit(client, actor, "season", seasonId, "rename", {
            label: { before: current.label, after: row.label },
          });
        }
        return seasonDto(row);
      });
    } catch (error) {
      if (isPostgresErrorCode(error, "23505")) throw new DomainError(409, "season_label_exists");
      throw error;
    }
  }

  async reopenSeason(seasonId: string, input: SeasonReopenRequest, actor: AdminActor): Promise<SeasonDto> {
    return this.transitionSeasonStatus(seasonId, "archived", "active", input.expectedStatus, input.reason, actor);
  }

  private async transitionSeasonStatus(
    seasonId: string,
    from: SeasonStatus,
    to: SeasonStatus,
    expectedStatus: SeasonStatus,
    reason: string | undefined,
    actor: AdminActor,
  ): Promise<SeasonDto> {
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<SeasonRow>(
        `SELECT id, label, starts_on::text, ends_on::text, status, archived_at
         FROM seasons WHERE id = $1 FOR UPDATE`,
        [seasonId],
      )).rows[0];
      if (!current) throw new DomainError(404, "season_not_found");
      if (current.status !== expectedStatus) throw new DomainError(409, "season_status_conflict");
      if (current.status !== from) throw new DomainError(409, "season_status_conflict");
      const result = await client.query<SeasonRow>(
        `UPDATE seasons
         SET status = $2::text, archived_at = CASE WHEN $2::text = 'archived' THEN now() ELSE NULL END
         WHERE id = $1
         RETURNING id, label, starts_on::text, ends_on::text, status, archived_at`,
        [seasonId, to],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Season status update returned no row");
      const operation = to === "archived" ? "archive" : "reopen";
      await appendAudit(client, actor, "season", seasonId, operation, {
        status: { before: current.status, after: row.status },
        archivedAt: { before: toDateTime(current.archived_at), after: toDateTime(row.archived_at) },
      }, textOrNull(reason));
      return seasonDto(row);
    });
  }

  /**
   * Only automatic provider synchronisation stops for an archived season.
   * Manual `sync-now` remains allowed with an active binding.
   */
  async isSeasonSyncAllowed(seasonId: string, trigger: "automatic" | "manual"): Promise<boolean> {
    const row = (await this.pool.query<{ status: SeasonStatus }>(
      "SELECT status FROM seasons WHERE id = $1",
      [seasonId],
    )).rows[0];
    if (!row) throw new DomainError(404, "season_not_found");
    return trigger === "manual" || row.status === "active";
  }

  async createSeason(input: SeasonCreateRequest, actor: AdminActor): Promise<SeasonDto> {
    if (!isValidCalendarDate(input.startsOn) || !isValidCalendarDate(input.endsOn)) {
      throw new DomainError(400, "invalid_season_date");
    }
    if (input.endsOn < input.startsOn) throw new DomainError(400, "season_end_before_start");
    const id = randomUUID();
    try {
      return await inTransaction(this.pool, async (client) => {
        const result = await client.query<SeasonRow>(
          `INSERT INTO seasons (id, label, starts_on, ends_on)
           VALUES ($1, $2, $3, $4)
           RETURNING id, label, starts_on::text, ends_on::text, status, archived_at`,
          [id, input.label.trim(), input.startsOn, input.endsOn],
        );
        const row = result.rows[0];
        if (!row) throw new Error("Season insert returned no row");
        await appendAudit(client, actor, "season", id, "create", {
          label: { before: null, after: row.label },
          startsOn: { before: null, after: row.starts_on },
          endsOn: { before: null, after: row.ends_on },
        });
        return seasonDto(row);
      });
    } catch (error) {
      if (isPostgresErrorCode(error, "23505")) throw new DomainError(409, "season_label_exists");
      throw error;
    }
  }

  async getAdminTeam(): Promise<AdminTeamDto | null> {
    const result = await this.pool.query<TeamRow>(
      `SELECT id, name, crest_url, social_profile_url, current_season_id, published_at
       FROM team_profile WHERE id = 1`,
    );
    const row = result.rows[0];
    return row ? adminTeamDto(row) : null;
  }

  async configureTeam(input: TeamConfigurationRequest, actor: AdminActor): Promise<AdminTeamDto> {
    return inTransaction(this.pool, async (client) => {
      // Create the singleton row before locking it so concurrent first writes serialize too.
      await client.query("INSERT INTO team_profile (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
      const currentRow = (await client.query<TeamRow>(
        `SELECT id, name, crest_url, social_profile_url, current_season_id, published_at
         FROM team_profile WHERE id = 1 FOR UPDATE`,
      )).rows[0];
      const base = currentRow
        ? adminTeamDto(currentRow)
        : {
            id: 1 as const,
            name: null,
            crestUrl: null,
            socialProfileUrl: null,
            currentSeasonId: null,
            publishedAt: null,
          };
      const next = {
        name: Object.hasOwn(input, "name") ? textOrNull(input.name) : base.name,
        crestUrl: Object.hasOwn(input, "crestUrl") ? validateHttpsUrl(input.crestUrl) : base.crestUrl,
        socialProfileUrl: Object.hasOwn(input, "socialProfileUrl")
          ? validateSocialProfileUrl(input.socialProfileUrl)
          : base.socialProfileUrl,
        currentSeasonId: Object.hasOwn(input, "currentSeasonId") ? input.currentSeasonId ?? null : base.currentSeasonId,
      };

      if (base.publishedAt !== null && (!next.name || !next.crestUrl)) {
        throw new DomainError(400, "team_name_and_crest_required_when_published");
      }

      if (next.currentSeasonId !== null) {
        const season = await client.query("SELECT 1 FROM seasons WHERE id = $1", [next.currentSeasonId]);
        if (season.rowCount === 0) throw new DomainError(404, "season_not_found");
      }

      const result = await client.query<TeamRow>(
        `INSERT INTO team_profile
          (id, name, crest_url, current_season_id, social_profile_url)
         VALUES (1, $1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          crest_url = EXCLUDED.crest_url,
          social_profile_url = EXCLUDED.social_profile_url,
          current_season_id = EXCLUDED.current_season_id,
          updated_at = now()
         RETURNING id, name, crest_url, social_profile_url, current_season_id, published_at`,
        [next.name, next.crestUrl, next.currentSeasonId, next.socialProfileUrl],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Team configuration upsert returned no row");
      const changes = changesBetween(
        {
          name: base.name,
          crestUrl: base.crestUrl,
          socialProfileUrl: base.socialProfileUrl,
          currentSeasonId: base.currentSeasonId,
        },
        next,
      );
      await appendAudit(client, actor, "team", "1", "configure", changes);
      return adminTeamDto(row);
    });
  }

  async publishTeam(actor: AdminActor): Promise<AdminTeamDto> {
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<TeamRow>(
        `SELECT id, name, crest_url, social_profile_url, current_season_id, published_at
         FROM team_profile WHERE id = 1 FOR UPDATE`,
      )).rows[0];
      if (!current) throw new DomainError(404, "team_not_configured");
      if (current.published_at !== null) return adminTeamDto(current);
      const name = textOrNull(current.name);
      const crestUrl = validateHttpsUrl(current.crest_url);
      if (!name) throw new DomainError(400, "team_name_required_for_publication");
      if (!crestUrl) throw new DomainError(400, "team_crest_required_for_publication");

      const result = await client.query<TeamRow>(
        `UPDATE team_profile SET published_at = now(), updated_at = now()
         WHERE id = 1
         RETURNING id, name, crest_url, social_profile_url, current_season_id, published_at`,
      );
      const row = result.rows[0];
      if (!row) throw new Error("Team publication returned no row");
      const publishedAt = toDateTime(row.published_at);
      await appendAudit(client, actor, "team", "1", "publish", {
        publishedAt: { before: toDateTime(current.published_at), after: publishedAt },
      });
      return adminTeamDto(row);
    });
  }

  async createPlayer(input: PlayerCreateRequest, actor: AdminActor): Promise<PlayerDto> {
    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim();
    if (!firstName || !lastName) throw new DomainError(400, "player_name_required");
    const displayName = `${firstName} ${lastName}`;
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<PlayerRow>(
        `INSERT INTO players (id, display_name, first_name, last_name)
         VALUES ($1, $2, $3, $4)
         RETURNING id, display_name, first_name, last_name`,
        [id, displayName, firstName, lastName],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Player insert returned no row");
      await appendAudit(client, actor, "player", id, "create", {
        firstName: { before: null, after: row.first_name },
        lastName: { before: null, after: row.last_name },
        displayName: { before: null, after: row.display_name },
        seasonId: { before: null, after: input.seasonId ?? null },
      });
      // A player created from the active roster is rostered in the same
      // transaction. If the membership cannot be created, the player row is
      // rolled back too: the UI must never report a successful add while
      // leaving an orphan identity behind.
      if (input.seasonId) {
        await activateRosterMembership(client, id, input.seasonId, input.jerseyNumber, actor);
      }
      return { id: row.id, displayName: row.display_name, firstName: row.first_name, lastName: row.last_name };
    });
  }

  async correctPlayer(id: string, input: PlayerCorrectionRequest, actor: AdminActor): Promise<PlayerDto> {
    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim();
    const reason = textOrNull(input.reason);
    if (!firstName || !lastName) throw new DomainError(400, "player_name_required");
    const displayName = `${firstName} ${lastName}`;
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<PlayerRow>(
        `SELECT id, display_name, first_name, last_name FROM players WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "player_not_found");
      if (current.first_name === firstName && current.last_name === lastName) {
        return { id, displayName: current.display_name, firstName: current.first_name, lastName: current.last_name };
      }
      const updated = (await client.query<PlayerRow>(
        `UPDATE players SET first_name = $2, last_name = $3, display_name = $4, updated_at = now()
         WHERE id = $1 RETURNING id, display_name, first_name, last_name`,
        [id, firstName, lastName, displayName],
      )).rows[0]!;
      await appendAudit(client, actor, "player", id, "correct", changesBetween(
        { firstName: current.first_name, lastName: current.last_name, displayName: current.display_name },
        { firstName: updated.first_name, lastName: updated.last_name, displayName: updated.display_name },
      ), reason);
      return { id, displayName: updated.display_name, firstName: updated.first_name, lastName: updated.last_name };
    });
  }

  async getPlayerReferences(id: string): Promise<AdminPlayerReferencesDto> {
    const player = (await this.pool.query<PlayerRow>(
      `SELECT id, display_name, first_name, last_name FROM players WHERE id = $1`,
      [id],
    )).rows[0];
    if (!player) throw new DomainError(404, "player_not_found");
    return readPlayerReferences(this.pool, player);
  }

  async deletePlayer(id: string, actor: AdminActor): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      const current = (await client.query<PlayerRow>(
        `SELECT id, display_name, first_name, last_name
         FROM players
         WHERE id = $1
         FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "player_not_found");

      const references = await readPlayerReferences(client, current);
      if (!references.canDelete) throw new DomainError(409, "player_in_use");

      // Roster membership and the current portrait are owned by the identity,
      // not by match history. They can be removed with the player; all other
      // relational references remain authoritative and block deletion.
      const removedMemberships = await client.query(
        "DELETE FROM season_roster_memberships WHERE player_id = $1",
        [id],
      );
      const removedPhoto = await client.query(
        "DELETE FROM current_media_photos WHERE resource_type = 'player' AND resource_id = $1",
        [id],
      );
      // Stale lineup revisions may still point at the player even when the
      // current lineup has zero convocati. With no current participation or
      // event reference, these rows are disposable history of the same
      // identity and must go before the RESTRICTed player row.
      const removedLineupEntries = await client.query(
        "DELETE FROM match_lineup_entries WHERE player_id = $1",
        [id],
      );
      const removedLineupSubjects = await client.query(
        "DELETE FROM match_lineup_subjects WHERE player_id = $1",
        [id],
      );

      try {
        await client.query("DELETE FROM players WHERE id = $1", [id]);
      } catch (error) {
        // A concurrent write may add a match, poll or award after the preview.
        // All relational player references stay RESTRICT and roll the whole
        // transaction back, leaving the identity and its owned rows intact.
        if (isPostgresErrorCode(error, "23503")) throw new DomainError(409, "player_in_use");
        throw error;
      }

      await appendAudit(client, actor, "player", id, "delete", {
        firstName: { before: current.first_name, after: null },
        lastName: { before: current.last_name, after: null },
        displayName: { before: current.display_name, after: null },
        removedRosterMemberships: { before: removedMemberships.rowCount ?? 0, after: null },
        removedPhoto: { before: (removedPhoto.rowCount ?? 0) > 0, after: null },
        removedLineupEntries: { before: removedLineupEntries.rowCount ?? 0, after: null },
        removedLineupSubjects: { before: removedLineupSubjects.rowCount ?? 0, after: null },
      });
    });
  }

  async initializeSeasonRoster(
    seasonId: string,
    input: SeasonRosterInitializeRequest,
    actor: AdminActor,
  ): Promise<SeasonRosterInitializeResult> {
    const mode = input.mode;
    const sourceSeasonId = input.mode === "select_previous" ? input.sourceSeasonId : null;
    const playerIds = input.mode === "select_previous" ? [...input.playerIds].sort() : [];
    return inTransaction(this.pool, async (client) => {
      const season = (await client.query<{ id: string; starts_on: string; ends_on: string }>(
        "SELECT id, starts_on::text, ends_on::text FROM seasons WHERE id = $1 FOR UPDATE",
        [seasonId],
      )).rows[0];
      if (!season) throw new DomainError(404, "season_not_found");

      const prior = (await client.query<{
        mode: "empty" | "select_previous";
        source_season_id: string | null;
        selected_player_ids: string[];
      }>(
        `SELECT mode, source_season_id, selected_player_ids
         FROM season_roster_initializations WHERE season_id = $1`,
        [seasonId],
      )).rows[0];
      if (prior) {
        const priorIds = [...prior.selected_player_ids].sort();
        if (prior.mode !== mode || prior.source_season_id !== sourceSeasonId ||
            JSON.stringify(priorIds) !== JSON.stringify(playerIds)) {
          throw new DomainError(409, "season_roster_already_initialized");
        }
        return { seasonId, mode, sourceSeasonId, playerIds, initialized: false };
      }

      const existingMemberships = await client.query(
        "SELECT 1 FROM season_roster_memberships WHERE season_id = $1 LIMIT 1",
        [seasonId],
      );
      if (existingMemberships.rowCount !== 0) throw new DomainError(409, "season_roster_already_populated");

      if (input.mode === "select_previous") {
        const source = (await client.query<{ id: string; starts_on: string; ends_on: string }>(
          "SELECT id, starts_on::text, ends_on::text FROM seasons WHERE id = $1 FOR SHARE",
          [input.sourceSeasonId],
        )).rows[0];
        if (!source) throw new DomainError(404, "source_season_not_found");
        if (source.ends_on >= season.starts_on) throw new DomainError(409, "source_season_not_previous");

        const sourceRoster = await client.query<{ player_id: string; jersey_number: number | null }>(
          `SELECT DISTINCT ON (player_id) player_id, jersey_number
           FROM season_roster_memberships
           WHERE season_id = $1 AND player_id = ANY($2::uuid[])
             AND archived_at IS NULL AND active_until IS NULL
           ORDER BY player_id, active_until NULLS FIRST, active_from DESC, id DESC`,
          [source.id, playerIds],
        );
        if (sourceRoster.rowCount !== playerIds.length) {
          throw new DomainError(422, "roster_copy_player_not_in_source_season");
        }
        for (const member of sourceRoster.rows) {
          await client.query(
            `INSERT INTO season_roster_memberships
              (id, player_id, season_id, jersey_number, active_from, active_until)
             VALUES ($1, $2, $3, $4, $5, NULL)`,
            [randomUUID(), member.player_id, season.id, member.jersey_number, season.starts_on],
          );
        }
      }

      await client.query(
        `INSERT INTO season_roster_initializations
          (season_id, mode, source_season_id, selected_player_ids, initialized_by)
         VALUES ($1, $2, $3, $4::uuid[], $5)`,
        [season.id, mode, sourceSeasonId, playerIds, actor.subject],
      );
      await appendAudit(client, actor, "season_roster", season.id, "initialize", {
        mode: { before: null, after: mode },
        sourceSeasonId: { before: null, after: sourceSeasonId },
        playerIds: { before: null, after: playerIds },
      });
      return { seasonId, mode, sourceSeasonId, playerIds, initialized: true };
    });
  }

  async createRosterMembership(
    input: RosterMembershipCreateRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    return inTransaction(this.pool, async (client) => {
      const player = await client.query("SELECT 1 FROM players WHERE id = $1", [input.playerId]);
      if (player.rowCount === 0) throw new DomainError(404, "player_not_found");
      return activateRosterMembership(
        client,
        input.playerId,
        input.seasonId,
        input.jerseyNumber,
        actor,
      );
    });
  }

  async archiveRosterMembership(
    id: string,
    input: RosterMembershipEndRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MembershipRow>(
        `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
         FROM season_roster_memberships WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "roster_membership_not_found");
      if (current.archived_at !== null) return membershipDto(current);

      let activeUntil = input.activeUntil ?? null;
      if (activeUntil !== null) {
        if (!isValidCalendarDate(activeUntil)) {
          throw new DomainError(400, "roster_membership_active_until_invalid");
        }
        const season = (await client.query<{ ends_on: string }>(
          "SELECT ends_on::text FROM seasons WHERE id = $1",
          [current.season_id],
        )).rows[0];
        if (!season || activeUntil < current.active_from || activeUntil > season.ends_on) {
          throw new DomainError(422, "roster_membership_active_until_out_of_season");
        }
      } else {
        activeUntil = current.active_until;
      }

      const updated = (await client.query<MembershipRow>(
        `UPDATE season_roster_memberships
         SET archived_at = now(), active_until = $2
         WHERE id = $1
         RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
        [current.id, activeUntil],
      )).rows[0]!;
      await appendAudit(client, actor, "roster_membership", current.id, "archive", {
        archivedAt: { before: current.archived_at, after: updated.archived_at },
        activeUntil: { before: current.active_until, after: updated.active_until },
      }, reason);
      return membershipDto(updated);
    });
  }

  async restoreRosterMembership(
    id: string,
    input: RosterMembershipRestoreRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MembershipRow>(
        `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
         FROM season_roster_memberships WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "roster_membership_not_found");
      if (current.archived_at === null) return membershipDto(current);

      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `roster:${current.player_id}:${current.season_id}`,
      ]);
      const active = await client.query(
        `SELECT 1 FROM season_roster_memberships
         WHERE player_id = $1 AND season_id = $2 AND archived_at IS NULL AND active_until IS NULL
           AND id <> $3
         LIMIT 1`,
        [current.player_id, current.season_id, current.id],
      );
      if (active.rowCount !== 0) throw new DomainError(409, "roster_membership_already_active");

      const nextJersey = input.jerseyNumber === undefined ? current.jersey_number : input.jerseyNumber;
      try {
        const restored = (await client.query<MembershipRow>(
          `UPDATE season_roster_memberships
           SET archived_at = NULL, active_until = NULL, jersey_number = $2
           WHERE id = $1
           RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
          [current.id, nextJersey],
        )).rows[0]!;
        await appendAudit(client, actor, "roster_membership", current.id, "restore", {
          archivedAt: { before: current.archived_at, after: null },
          activeUntil: { before: current.active_until, after: null },
          jerseyNumber: { before: current.jersey_number, after: restored.jersey_number },
        }, reason);
        return membershipDto(restored);
      } catch (error) {
        if (isPostgresErrorCode(error, "23505")) {
          throw new DomainError(409, "roster_membership_already_active");
        }
        throw error;
      }
    });
  }

  async updateRosterMembershipJersey(
    id: string,
    input: RosterMembershipJerseyUpdateRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MembershipRow>(
        `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
         FROM season_roster_memberships WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "roster_membership_not_found");
      if (current.jersey_number === input.jerseyNumber) return membershipDto(current);
      const updated = (await client.query<MembershipRow>(
        `UPDATE season_roster_memberships SET jersey_number = $2
         WHERE id = $1
         RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at`,
        [current.id, input.jerseyNumber],
      )).rows[0]!;
      await appendAudit(client, actor, "roster_membership", current.id, "update_jersey", {
        jerseyNumber: { before: current.jersey_number, after: updated.jersey_number },
      }, reason);
      return membershipDto(updated);
    });
  }

  async correctRosterMembership(
    id: string,
    input: RosterMembershipCorrectionRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    const reason = textOrNull(input.reason);
    if (!reason) throw new DomainError(400, "roster_membership_correction_reason_required");
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MembershipRow>(
        `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text, archived_at
         FROM season_roster_memberships WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "roster_membership_not_found");
      const lineupUse = await client.query(
        `SELECT 1 FROM match_lineup_entries entry
         JOIN matches match ON match.id = entry.match_id
         WHERE entry.player_id = $1 AND match.season_id = $2 LIMIT 1`,
        [current.player_id, current.season_id],
      );
      const eventUse = await client.query(
        `SELECT 1 FROM match_events event
         JOIN matches match ON match.id = event.match_id
         WHERE match.season_id = $2
           AND event.retired_at IS NULL
           AND (event.player_id = $1 OR event.assist_player_id = $1)
         LIMIT 1`,
        [current.player_id, current.season_id],
      );
      const participationTable = (await client.query<{ relation: string | null }>(
        "SELECT to_regclass('match_participation_intervals')::text AS relation",
      )).rows[0]?.relation;
      let participationUse = false;
      if (participationTable) {
        participationUse = (await client.query(
          `SELECT 1 FROM match_participation_intervals interval
           JOIN match_lineup_subjects subject ON subject.id = interval.lineup_subject_id
           JOIN matches match ON match.id = interval.match_id
           WHERE subject.player_id = $1 AND match.season_id = $2 LIMIT 1`,
          [current.player_id, current.season_id],
        )).rowCount !== 0;
      }
      if (lineupUse.rowCount !== 0 || eventUse.rowCount !== 0 || participationUse) {
        throw new DomainError(409, "roster_membership_in_use");
      }
      await client.query("DELETE FROM season_roster_memberships WHERE id = $1", [id]);
      await appendAudit(client, actor, "roster_membership", id, "correct_remove", {
        playerId: { before: current.player_id, after: null },
        seasonId: { before: current.season_id, after: null },
        jerseyNumber: { before: current.jersey_number, after: null },
      }, reason);
      return membershipDto(current);
    });
  }

  async createOpponent(input: OpponentCreateRequest, actor: AdminActor): Promise<OpponentDto> {
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "opponent_name_required");
    const crestUrl = validateHttpsUrl(input.crestUrl);
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<OpponentRow>(
        `INSERT INTO opponents (id, name, crest_url) VALUES ($1, $2, $3) RETURNING id, name, crest_url`,
        [id, name, crestUrl],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Opponent insert returned no row");
      await appendAudit(client, actor, "opponent", id, "create", {
        name: { before: null, after: row.name },
        crestUrl: { before: null, after: row.crest_url },
      });
      return { id: row.id, name: row.name, crestUrl: row.crest_url };
    });
  }

  async correctOpponent(id: string, input: OpponentCorrectionRequest, actor: AdminActor): Promise<OpponentDto> {
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "opponent_name_required");
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<OpponentRow>(
        "SELECT id, name, crest_url FROM opponents WHERE id = $1 FOR UPDATE",
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "opponent_not_found");
      const crestUrl = Object.hasOwn(input, "crestUrl") ? validateHttpsUrl(input.crestUrl) : current.crest_url;
      if (current.name === name && current.crest_url === crestUrl) {
        return { id: current.id, name: current.name, crestUrl: current.crest_url };
      }

      const updated = (await client.query<OpponentRow>(
        `UPDATE opponents SET name = $2, crest_url = $3, updated_at = now()
         WHERE id = $1 RETURNING id, name, crest_url`,
        [id, name, crestUrl],
      )).rows[0];
      if (!updated) throw new Error("Opponent update returned no row");
      await appendAudit(client, actor, "opponent", id, "correct", {
        name: { before: current.name, after: updated.name },
        crestUrl: { before: current.crest_url, after: updated.crest_url },
      });
      return { id: updated.id, name: updated.name, crestUrl: updated.crest_url };
    });
  }

  async deleteOpponent(id: string, actor: AdminActor): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      const current = (await client.query<OpponentRow>(
        "SELECT id, name FROM opponents WHERE id = $1 FOR UPDATE",
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "opponent_not_found");
      try {
        await client.query("DELETE FROM opponents WHERE id = $1", [id]);
      } catch (error) {
        if (isPostgresErrorCode(error, "23503")) throw new DomainError(409, "opponent_in_use");
        throw error;
      }
      await appendAudit(client, actor, "opponent", id, "delete", {
        name: { before: current.name, after: null },
      });
    });
  }

  async createCompetition(input: CompetitionCreateRequest, actor: AdminActor): Promise<CompetitionDto> {
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "competition_name_required");
    if ((input.numberOfPeriods === undefined) !== (input.periodDurationSeconds === undefined)) throw new DomainError(400, "competition_clock_settings_pair_required");
    const normalizedParticipants = input.participants.map((participant) => ({
      ref: participant.ref.trim(),
      displayName: participant.displayName.trim(),
      id: randomUUID(),
    }));
    if (normalizedParticipants.some((participant) => !participant.ref || !participant.displayName)) {
      throw new DomainError(400, "competition_participant_invalid");
    }
    if (new Set(normalizedParticipants.map((participant) => participant.ref)).size !== normalizedParticipants.length) {
      throw new DomainError(400, "competition_participant_ref_duplicated");
    }
    const ourParticipant = normalizedParticipants.find((participant) => participant.ref === input.ourParticipantRef.trim());
    if (!ourParticipant) throw new DomainError(400, "competition_our_participant_required");
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const season = await client.query("SELECT 1 FROM seasons WHERE id = $1 FOR SHARE", [input.seasonId]);
      if (season.rowCount === 0) throw new DomainError(404, "season_not_found");
      const result = await client.query<CompetitionRow>(
        `INSERT INTO competitions (id, season_id, name, category, is_official, number_of_periods, period_duration_seconds)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, season_id, name, category, is_official, number_of_periods, period_duration_seconds,
                   (SELECT count(*)::int FROM matches m WHERE m.competition_id = competitions.id) AS match_count`,
        [id, input.seasonId, name, input.category, input.isOfficial, input.numberOfPeriods ?? null, input.periodDurationSeconds ?? null],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Competition insert returned no row");
      for (const participant of normalizedParticipants) {
        await client.query(
          `INSERT INTO competition_participants
            (id, competition_id, display_name, source_kind)
           VALUES ($1, $2, $3, 'admin_entry')`,
          [participant.id, id, participant.displayName],
        );
      }
      await client.query(
        "UPDATE competitions SET our_participant_id = $2 WHERE id = $1",
        [id, ourParticipant.id],
      );
      await client.query(
        `INSERT INTO competition_rule_sets (competition_id, updated_by)
         VALUES ($1, $2)`, [id, actor.subject],
      );
      await appendAudit(client, actor, "competition", id, "create", {
        seasonId: { before: null, after: row.season_id },
        name: { before: null, after: row.name },
        category: { before: null, after: row.category },
        isOfficial: { before: null, after: row.is_official },
        ourParticipantId: { before: null, after: ourParticipant.id },
        participants: {
          before: null,
          after: normalizedParticipants.map(({ id: participantId, displayName }) => ({ id: participantId, displayName })),
        },
      });
      return { id: row.id, seasonId: row.season_id, name: row.name, category: row.category, isOfficial: row.is_official, numberOfPeriods: row.number_of_periods, periodDurationSeconds: row.period_duration_seconds, matchCount: row.match_count };
    });
  }

  async updateCompetitionClockSettings(competitionId: string, input: CompetitionClockSettings, actor: AdminActor): Promise<CompetitionDto> {
    return inTransaction(this.pool, async (client) => {
      const previous = (await client.query<{ number_of_periods: number | null; period_duration_seconds: number | null }>(
        "SELECT number_of_periods, period_duration_seconds FROM competitions WHERE id = $1 FOR UPDATE", [competitionId],
      )).rows[0];
      if (!previous) throw new DomainError(404, "competition_not_found");
      const result = await client.query<CompetitionRow>(
        `UPDATE competitions SET number_of_periods = $2, period_duration_seconds = $3
         WHERE id = $1
         RETURNING id, season_id, name, category, is_official, number_of_periods, period_duration_seconds,
                   (SELECT count(*)::int FROM matches m WHERE m.competition_id = competitions.id) AS match_count`,
        [competitionId, input.numberOfPeriods, input.periodDurationSeconds],
      );
      const row = result.rows[0];
      if (!row) throw new DomainError(404, "competition_not_found");
      await appendAudit(client, actor, "competition", competitionId, "clock_settings_update", {
        numberOfPeriods: { before: previous.number_of_periods, after: row.number_of_periods },
        periodDurationSeconds: { before: previous.period_duration_seconds, after: row.period_duration_seconds },
      });
      return { id: row.id, seasonId: row.season_id, name: row.name, category: row.category, isOfficial: row.is_official, numberOfPeriods: row.number_of_periods, periodDurationSeconds: row.period_duration_seconds, matchCount: row.match_count };
    });
  }

  async deleteCompetition(competitionId: string, actor: AdminActor): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      const competition = (await client.query<{ id: string; name: string; season_id: string | null }>(
        "SELECT id, name, season_id FROM competitions WHERE id = $1 FOR UPDATE",
        [competitionId],
      )).rows[0];
      if (!competition) throw new DomainError(404, "competition_not_found");

      // Archived matches are still matches: the competition cannot be removed
      // while any historical fixture points at it.
      const matchCount = (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM matches WHERE competition_id = $1",
        [competitionId],
      )).rows[0]?.count ?? 0;
      if (matchCount > 0) throw new DomainError(409, "competition_not_empty");

      const bindingIds = "SELECT id FROM provider_bindings WHERE competition_id = $1";

      // Provider snapshots and import requests are audit evidence: detach them
      // instead of deleting them when the competition disappears. Snapshot
      // binding_id is nullable by design; import request competition_id too.
      await client.query(
        "UPDATE provider_bindings SET last_successful_snapshot_id = NULL WHERE competition_id = $1",
        [competitionId],
      );
      await client.query(
        `UPDATE csi_field_authority authority
         SET snapshot_id = NULL
         FROM provider_snapshots snapshot
         JOIN provider_bindings binding ON binding.id = snapshot.binding_id
         WHERE authority.snapshot_id = snapshot.id AND binding.competition_id = $1`,
        [competitionId],
      );
      await client.query(
        "UPDATE provider_import_requests SET competition_id = NULL WHERE competition_id = $1",
        [competitionId],
      );
      await client.query(
        `UPDATE provider_snapshots SET binding_id = NULL WHERE binding_id IN (${bindingIds})`,
        [competitionId],
      );

      // Operational rows are tied to the binding with NOT NULL FKs, so they
      // necessarily leave together with the binding.
      await client.query(
        `DELETE FROM provider_sync_runs WHERE binding_id IN (${bindingIds})`,
        [competitionId],
      );
      await client.query(
        `DELETE FROM provider_external_links WHERE binding_id IN (${bindingIds})`,
        [competitionId],
      );
      await client.query(
        "DELETE FROM provider_bindings WHERE competition_id = $1",
        [competitionId],
      );

      await client.query(
        `DELETE FROM csi_field_authority
         WHERE (entity_type = 'competition_standing' AND entity_id = $1)
            OR (entity_type = 'competition_standings_rules' AND entity_id = $2)`,
        [`${competition.season_id ?? ""}:${competitionId}`, competitionId],
      );

      await client.query(
        `DELETE FROM competition_standing_rows
         WHERE standing_id IN (SELECT id FROM competition_standings WHERE competition_id = $1)`,
        [competitionId],
      );
      await client.query("DELETE FROM competition_standings WHERE competition_id = $1", [competitionId]);
      await client.query("DELETE FROM competition_point_adjustments WHERE competition_id = $1", [competitionId]);
      await client.query("DELETE FROM competition_rule_sets WHERE competition_id = $1", [competitionId]);
      await client.query("UPDATE competitions SET our_participant_id = NULL WHERE id = $1", [competitionId]);
      await client.query("DELETE FROM competition_participants WHERE competition_id = $1", [competitionId]);
      await client.query("DELETE FROM competitions WHERE id = $1", [competitionId]);

      await appendAudit(client, actor, "competition", competitionId, "delete", {
        seasonId: { before: competition.season_id, after: null },
        name: { before: competition.name, after: null },
      });
    });
  }

  async listAdminCompetitionParticipants(competitionId: string): Promise<AdminCompetitionParticipantsDto> {
    const competition = await this.pool.query<{ id: string; our_participant_id: string | null }>(
      "SELECT id, our_participant_id FROM competitions WHERE id = $1",
      [competitionId],
    );
    const row = competition.rows[0];
    if (!row) throw new DomainError(404, "competition_not_found");
    const participants = await this.pool.query<CompetitionParticipantRow>(
      `SELECT p.id, p.competition_id,
              CASE WHEN p.id = c.our_participant_id
                THEN COALESCE(NULLIF(btrim(tp.name), ''), p.display_name)
                ELSE COALESCE(NULLIF(btrim(o.name), ''), p.display_name)
              END AS display_name,
              p.provider_key, p.external_ref,
              CASE WHEN p.id = c.our_participant_id
                THEN COALESCE(NULLIF(btrim(tp.crest_url), ''), p.logo_ref)
                ELSE COALESCE(NULLIF(btrim(o.crest_url), ''), p.logo_ref)
              END AS logo_ref,
              p.source_kind
       FROM competition_participants p
       JOIN competitions c ON c.id = p.competition_id
       LEFT JOIN team_profile tp ON tp.id = 1
       LEFT JOIN opponents o ON o.id = p.opponent_id
       WHERE p.competition_id = $1
       ORDER BY lower(CASE WHEN p.id = c.our_participant_id
                           THEN COALESCE(NULLIF(btrim(tp.name), ''), p.display_name)
                           ELSE COALESCE(NULLIF(btrim(o.name), ''), p.display_name) END),
                p.display_name, p.id`,
      [competitionId],
    );
    return {
      competitionId: row.id,
      ourParticipantId: row.our_participant_id,
      participants: participants.rows.map((participant) => ({
        id: participant.id,
        competitionId: participant.competition_id,
        displayName: participant.display_name,
        providerKey: participant.provider_key,
        externalRef: participant.external_ref,
        logoRef: participant.logo_ref,
        sourceKind: participant.source_kind,
      })),
    };
  }

  async createMatch(input: MatchCreateRequest, actor: AdminActor): Promise<MatchDto> {
    const scheduledAt = input.scheduledAt ?? null;
    const scheduledDate = input.scheduledDate ?? null;
    const scheduledTime = input.scheduledTime ?? null;
    if (scheduledAt !== null && (input.scheduledDate !== undefined || input.scheduledTime !== undefined)) {
      throw new DomainError(400, "match_schedule_formats_are_mutually_exclusive");
    }
    if (scheduledTime !== null && scheduledDate === null && scheduledAt === null) {
      throw new DomainError(400, "scheduled_time_requires_date");
    }
    const hasDate = scheduledAt !== null || scheduledDate !== null;
    const status = input.status ?? (hasDate ? "scheduled" : "to_be_scheduled");
    if (status !== "scheduled" && status !== "to_be_scheduled") {
      throw new DomainError(400, "new_match_must_start_scheduled_or_to_be_scheduled");
    }
    if (status === "scheduled" && !hasDate) throw new DomainError(400, "scheduled_match_requires_date");
    if (status === "to_be_scheduled" && (hasDate || scheduledTime !== null)) {
      throw new DomainError(400, "to_be_scheduled_match_must_not_have_date");
    }
    if (scheduledAt !== null) validateMatchSchedule(scheduledAt, status);
    const id = randomUUID();

    return inTransaction(this.pool, async (client) => {
      const season = await client.query("SELECT 1 FROM seasons WHERE id = $1", [input.seasonId]);
      if (season.rowCount === 0) throw new DomainError(404, "season_not_found");
      let opponentId: string | null = null;
      let homeParticipantId: string | null = null;
      let awayParticipantId: string | null = null;
      let competitionId = input.competitionId ?? null;
      let ourParticipantId: string | null = null;
      if ("opponentId" in input) {
        opponentId = input.opponentId;
        const opponent = await client.query("SELECT 1 FROM opponents WHERE id = $1", [opponentId]);
        if (opponent.rowCount === 0) throw new DomainError(404, "opponent_not_found");
        if (competitionId) {
          const competition = (await client.query<{ season_id: string | null }>(
            "SELECT season_id FROM competitions WHERE id = $1",
            [competitionId],
          )).rows[0];
          if (!competition) throw new DomainError(404, "competition_not_found");
          if (competition.season_id !== null && competition.season_id !== input.seasonId) {
            throw new DomainError(409, "match_competition_season_conflict");
          }
        }
        await lockMatchIdentityCandidate(client, { seasonId: input.seasonId, competitionId, opponentId, scheduledAt });
      } else {
        competitionId = input.competitionId;
        homeParticipantId = input.homeParticipantId;
        awayParticipantId = input.awayParticipantId;
        if (homeParticipantId === awayParticipantId) throw new DomainError(400, "match_participants_must_differ");
        const competition = (await client.query<{ id: string; season_id: string | null; our_participant_id: string | null }>(
          "SELECT id, season_id, our_participant_id FROM competitions WHERE id = $1 FOR SHARE",
          [competitionId],
        )).rows[0];
        if (!competition) throw new DomainError(404, "competition_not_found");
        if (competition.season_id !== input.seasonId) throw new DomainError(409, "match_competition_season_conflict");
        if (competition.our_participant_id === null) throw new DomainError(409, "competition_our_participant_unresolved");
        ourParticipantId = competition.our_participant_id;
        const participants = await client.query<{ id: string }>(
          `SELECT id FROM competition_participants
           WHERE competition_id = $1 AND id = ANY($2::uuid[])`,
          [competitionId, [homeParticipantId, awayParticipantId]],
        );
        if (participants.rowCount !== 2) throw new DomainError(422, "match_participant_not_in_competition");
        const orderedParticipantIds = [homeParticipantId, awayParticipantId].sort();
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `match-candidate:${JSON.stringify([input.seasonId, competitionId, orderedParticipantIds, scheduledAt === null ? null : new Date(scheduledAt).toISOString()])}`,
        ]);
      }

      const result = await client.query<MatchRow>(
        `INSERT INTO matches
          (id, season_id, opponent_id, competition_id, home_participant_id, away_participant_id,
           is_official, scheduled_at, scheduled_date, scheduled_time, status, published_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
         RETURNING id, season_id, opponent_id, competition_id, home_participant_id, away_participant_id,
                   is_official, scheduled_at, status, published_at`,
        [id, input.seasonId, opponentId, competitionId, homeParticipantId, awayParticipantId, input.isOfficial, scheduledAt, scheduledDate, scheduledTime, status],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Match insert returned no row");
      await client.query(
        `INSERT INTO match_schedule_history
          (id, match_id, scheduled_at, scheduled_date, scheduled_time, status, source_kind, actor_subject)
         VALUES ($1, $2, $3, $4, $5, $6, 'admin_entry', $7)`,
        [randomUUID(), id, row.scheduled_at, scheduledDate, scheduledTime, status, actor.subject],
      );
      await appendAudit(client, actor, "match", id, "create", {
        seasonId: { before: null, after: row.season_id },
        opponentId: { before: null, after: row.opponent_id },
        competitionId: { before: null, after: row.competition_id },
        homeParticipantId: { before: null, after: homeParticipantId },
        awayParticipantId: { before: null, after: awayParticipantId },
        isOurTeam: { before: null, after: ourParticipantId !== null && [homeParticipantId, awayParticipantId].includes(ourParticipantId) },
        isOfficial: { before: null, after: row.is_official },
        scheduledAt: { before: null, after: toDateTime(row.scheduled_at) },
        status: { before: null, after: row.status },
        publishedAt: { before: null, after: toDateTime(row.published_at) },
      });
      await markAdminFieldAuthority(client, id, [
        "status", "schedule",
        ...(hasDate ? ["scheduledDate"] : []),
        ...(scheduledTime !== null ? ["scheduledTime"] : []),
      ], actor);
      return readMatchDto(client, id);
    });
  }

  async updateMatchSchedule(
    id: string,
    input: MatchSchedulePatchRequest,
    actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
  ): Promise<MatchDto> {
    if (!Object.hasOwn(input, "scheduledAt") && !Object.hasOwn(input, "status")) {
      throw new DomainError(400, "schedule_change_required");
    }
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, id, liveProof);
      const current = (await client.query<MatchRow>(
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at,
                scheduled_date::text AS scheduled_date, scheduled_time, status, published_at
         FROM matches WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (current.status === "completed") {
        throw new DomainError(400, "completed_match_schedule_is_immutable");
      }

      const nextScheduledAt = Object.hasOwn(input, "scheduledAt")
        ? input.scheduledAt ?? null
        : toDateTime(current.scheduled_at);
      const nextStatus = input.status ?? current.status;
      if (nextStatus === "completed") throw new DomainError(400, "completed_match_schedule_is_immutable");
      validateMatchSchedule(nextScheduledAt, nextStatus);
      const clearCalendar = nextStatus === "to_be_scheduled" && current.scheduled_date !== null;
      if (nextScheduledAt === toDateTime(current.scheduled_at) && nextStatus === current.status && !clearCalendar) {
        return readMatchDto(client, id);
      }

      const result = await client.query<MatchRow>(
        `UPDATE matches SET scheduled_at = $2, status = $3, updated_at = now(),
           scheduled_date = CASE WHEN $4 THEN NULL ELSE scheduled_date END,
           scheduled_time = CASE WHEN $4 THEN NULL ELSE scheduled_time END,
           schedule_revision = schedule_revision + CASE WHEN $4 THEN 1 ELSE 0 END
         WHERE id = $1
         RETURNING id, season_id, opponent_id, competition_id, is_official, scheduled_at,
                   scheduled_date::text AS scheduled_date, scheduled_time, status, published_at`,
        [id, nextScheduledAt, nextStatus, clearCalendar],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Match schedule update returned no row");
      await client.query(
        `INSERT INTO match_schedule_history
          (id, match_id, scheduled_at, status, source_kind, actor_subject, reason)
         VALUES ($1, $2, $3, $4, 'admin_entry', $5, $6)`,
        [randomUUID(), id, row.scheduled_at, row.status, actor.subject, reason],
      );
      await appendAudit(
        client,
        actor,
        "match",
        id,
        "reschedule",
        changesBetween(
          { scheduledAt: toDateTime(current.scheduled_at), scheduledDate: current.scheduled_date, scheduledTime: current.scheduled_time, status: current.status },
          { scheduledAt: toDateTime(row.scheduled_at), scheduledDate: row.scheduled_date, scheduledTime: row.scheduled_time, status: row.status },
        ),
        reason,
      );
      await markAdminFieldAuthority(client, id, [
        ...(Object.hasOwn(input, "scheduledAt") || clearCalendar ? ["scheduledDate", "scheduledTime", "schedule"] : []),
        ...(nextStatus === current.status ? [] : ["status", "schedule"]),
      ], actor, reason);
      return readMatchDto(client, id);
    });
  }

  /** W9 calendar correction with an explicit optimistic revision. */
  async rescheduleMatch(
    id: string,
    input: MatchRescheduleRequest,
    actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
  ): Promise<MatchDto> {
    const reason = input.reason.trim();
    if (!reason) throw new DomainError(400, "match_reschedule_reason_required");
    const hasDate = Object.hasOwn(input, "scheduledDate");
    const hasTime = Object.hasOwn(input, "scheduledTime");
    const hasVenue = Object.hasOwn(input, "venue");
    if (!hasDate && !hasTime && !hasVenue) throw new DomainError(400, "reschedule_change_required");

    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, id, liveProof);
      const current = (await client.query<MatchRow>(
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at,
                scheduled_date::text AS scheduled_date, scheduled_time, venue, schedule_revision,
                status, published_at
         FROM matches WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (current.status === "completed") {
        throw new DomainError(400, "completed_match_schedule_is_immutable");
      }
      if (current.schedule_revision !== input.expectedRevision) {
        throw new DomainError(409, "match_schedule_revision_conflict");
      }

      const nextDate = hasDate ? input.scheduledDate ?? null : current.scheduled_date;
      const nextTime = hasTime ? input.scheduledTime ?? null : current.scheduled_time;
      const nextVenue = hasVenue ? textOrNull(input.venue) : current.venue;
      if (nextDate !== null && !isValidCalendarDate(nextDate)) throw new DomainError(400, "invalid_scheduled_date");
      if (nextTime !== null && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(nextTime)) {
        throw new DomainError(400, "invalid_scheduled_time");
      }
      if (nextTime !== null && nextDate === null) throw new DomainError(400, "scheduled_time_requires_date");
      // A1: postponing without a new date clears the current slot (the previous
      // one stays in match_schedule_history) and moves the match to `postponed`;
      // giving a date again returns it to `scheduled`.
      let nextStatus = current.status;
      let effectiveTime = nextTime;
      if (current.status === "scheduled" && nextDate === null) {
        nextStatus = "postponed";
        effectiveTime = null;
      } else if ((current.status === "postponed" || current.status === "to_be_scheduled" || current.status === "unknown") && nextDate !== null) {
        nextStatus = "scheduled";
      }

      if (nextDate === current.scheduled_date && effectiveTime === current.scheduled_time
        && nextVenue === current.venue && nextStatus === current.status) {
        return readMatchDto(client, id);
      }

      const nextRevision = current.schedule_revision + 1;
      await client.query(
        `UPDATE matches
         SET scheduled_date = $2, scheduled_time = $3, venue = $4,
             status = $6, schedule_revision = $5, updated_at = now()
         WHERE id = $1`,
        [id, nextDate, effectiveTime, nextVenue, nextRevision, nextStatus],
      );
      await client.query(
        `INSERT INTO match_schedule_history
          (id, match_id, scheduled_at, scheduled_date, scheduled_time, venue,
           schedule_revision, status, source_kind, actor_subject, reason)
         VALUES ($1, $2,
           CASE WHEN $3::date IS NOT NULL AND $4::text IS NOT NULL
             THEN (($3::date::text || ' ' || $4::text)::timestamp AT TIME ZONE 'Europe/Rome')
             ELSE NULL END,
           $3::date, $4, $5, $6, $7, 'admin_entry', $8, $9)`,
        [randomUUID(), id, nextDate, effectiveTime, nextVenue, nextRevision, nextStatus, actor.subject, reason],
      );
      await appendAudit(client, actor, "match", id, "reschedule", {
        scheduledDate: { before: current.scheduled_date, after: nextDate },
        scheduledTime: { before: current.scheduled_time, after: effectiveTime },
        status: { before: current.status, after: nextStatus },
        venue: { before: current.venue, after: nextVenue },
        scheduleRevision: { before: current.schedule_revision, after: nextRevision },
      }, reason);
      await markAdminFieldAuthority(client, id, [
        ...(hasDate ? ["scheduledDate", "schedule"] : []),
        ...(hasTime ? ["scheduledTime", "schedule"] : []),
        ...(hasVenue ? ["venue"] : []),
        ...(nextStatus === current.status ? [] : ["status", "schedule"]),
      ], actor, reason);
      return readMatchDto(client, id);
    });
  }

  async getMatchPlayedOn(id: string): Promise<{ playedOn: string | null }> {
    const row = (await this.pool.query<{ played_on: string | null }>(
      "SELECT played_on::text FROM matches WHERE id = $1", [id],
    )).rows[0];
    if (!row) throw new DomainError(404, "match_not_found");
    return { playedOn: row.played_on };
  }

  async updateMatchPlayedOn(
    id: string, playedOn: string | null, reason: string, actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
  ): Promise<{ playedOn: string | null }> {
    const explanation = reason.trim();
    if (!explanation) throw new DomainError(400, "match_played_date_reason_required");
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, id, liveProof);
      const current = (await client.query<{ played_on: string | null }>(
        "SELECT played_on::text FROM matches WHERE id = $1 FOR UPDATE", [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      await client.query("UPDATE matches SET played_on = $2::date, updated_at = now() WHERE id = $1", [id, playedOn]);
      await appendAudit(client, actor, "match", id, "played_date_correct", {
        playedOn: { before: current.played_on, after: playedOn },
      }, explanation);
      await markAdminFieldAuthority(client, id, ["playedOn"], actor, explanation);
      return { playedOn };
    });
  }

  async publishMatch(id: string, actor: AdminActor, liveProof: LiveSessionOwnership | null = null): Promise<MatchDto> {
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, id, liveProof);
      const current = (await client.query<MatchRow>(
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
         FROM matches WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "match_not_found");
      if (current.published_at !== null) return readMatchDto(client, id);
      validateMatchSchedule(toDateTime(current.scheduled_at), current.status);

      const result = await client.query<MatchRow>(
        `UPDATE matches SET published_at = now(), updated_at = now()
         WHERE id = $1
         RETURNING id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at`,
        [id],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Match publication returned no row");
      await appendAudit(client, actor, "match", id, "publish", {
        publishedAt: { before: null, after: toDateTime(row.published_at) },
      });
      return readMatchDto(client, id);
    });
  }

  async upsertMatchResult(
    matchId: string,
    input: MatchResultUpsertRequest,
    actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
  ): Promise<MatchResultDto> {
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, liveProof);
      const match = (await client.query<MatchRow>(
        `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, m.home_participant_id,
                m.away_participant_id, c.our_participant_id, m.is_official, m.scheduled_at,
                m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue, m.schedule_revision,
                m.status, m.published_at
         FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.id = $1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!match) throw new DomainError(404, "match_not_found");
      if (match.status === "cancelled") {
        throw new DomainError(409, "cancelled_match_result_not_allowed");
      }

      const hasTeamScore = Object.hasOwn(input, "teamScore");
      const hasOpponentScore = Object.hasOwn(input, "opponentScore");
      const hasHomeScore = Object.hasOwn(input, "homeScore");
      const hasAwayScore = Object.hasOwn(input, "awayScore");
      const teamPairProvided = hasTeamScore && hasOpponentScore;
      const homeAwayPairProvided = hasHomeScore && hasAwayScore;
      if (teamPairProvided === homeAwayPairProvided || hasTeamScore !== hasOpponentScore || hasHomeScore !== hasAwayScore) {
        throw new DomainError(400, "match_result_score_pair_required");
      }

      const isParticipantMatch = match.home_participant_id != null && match.away_participant_id != null;
      const isLegacyOwnMatch = !isParticipantMatch && match.opponent_id !== null;
      const isOurParticipantInMatch = match.our_participant_id !== null &&
        (match.home_participant_id === match.our_participant_id || match.away_participant_id === match.our_participant_id);
      if (isParticipantMatch && !isOurParticipantInMatch && !homeAwayPairProvided) {
        throw new DomainError(409, "third_party_match_requires_home_away_score");
      }
      if (isParticipantMatch && isOurParticipantInMatch && !teamPairProvided && !homeAwayPairProvided) {
        throw new DomainError(400, "match_result_score_pair_required");
      }
      if (!isParticipantMatch && !isLegacyOwnMatch) {
        throw new DomainError(409, "match_participant_identity_unresolved");
      }
      if (!isParticipantMatch && homeAwayPairProvided) {
        throw new DomainError(409, "match_participant_identity_unresolved");
      }

      let teamScore: number | null = null;
      let opponentScore: number | null = null;
      let homeScore: number | null = null;
      let awayScore: number | null = null;
      if (homeAwayPairProvided) {
        homeScore = input.homeScore!;
        awayScore = input.awayScore!;
        if (isOurParticipantInMatch) {
          [teamScore, opponentScore] = match.home_participant_id === match.our_participant_id
            ? [homeScore, awayScore]
            : [awayScore, homeScore];
        }
      } else {
        teamScore = input.teamScore!;
        opponentScore = input.opponentScore!;
        if (isOurParticipantInMatch) {
          [homeScore, awayScore] = match.home_participant_id === match.our_participant_id
            ? [teamScore, opponentScore]
            : [opponentScore, teamScore];
        }
      }

      const current = (await client.query<MatchResultRow>(
        `SELECT match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
                live_command_id, recorded_at, updated_at
         FROM match_results WHERE match_id = $1 FOR UPDATE`,
        [matchId],
      )).rows[0];
      const scoreChanged = current === undefined
        || current.team_score !== teamScore
        || current.opponent_score !== opponentScore
        || current.home_score !== homeScore
        || current.away_score !== awayScore;
      // An explicit admin write always takes precedence over derived LIVE
      // provenance, so a same-score write that only restores `admin_entry` is
      // still a new baseline. A fully unchanged, already completed result is
      // idempotent and never bumps the revision.
      const provenanceChanged = current === undefined
        || current.source_kind !== "admin_entry"
        || (current.live_command_id ?? null) !== null;
      if (!scoreChanged && !provenanceChanged && match.status === "completed") {
        return matchResultDto(current);
      }

      const authorityFields: string[] = [];
      if (scoreChanged || provenanceChanged) authorityFields.push("result");
      let row = current;
      if (scoreChanged || provenanceChanged) {
        row = (await client.query<MatchResultRow>(
          `INSERT INTO match_results
             (match_id, team_score, opponent_score, home_score, away_score, source_kind, recorded_by, revision)
           VALUES ($1, $2, $3, $4, $5, 'admin_entry', $6, 1)
           ON CONFLICT (match_id) DO UPDATE
             SET team_score = EXCLUDED.team_score,
                 opponent_score = EXCLUDED.opponent_score,
                 home_score = EXCLUDED.home_score,
                 away_score = EXCLUDED.away_score,
                 source_kind = 'admin_entry',
                 recorded_by = EXCLUDED.recorded_by,
                 live_command_id = NULL,
                 source_reference = NULL,
                 observed_at = NULL,
                 revision = match_results.revision + 1,
                 updated_at = now()
           RETURNING match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
                     live_command_id, recorded_at, updated_at`,
          [matchId, teamScore, opponentScore, homeScore, awayScore, actor.subject],
        )).rows[0];
        if (!row) throw new Error("Match result upsert returned no row");
      }
      const savedRow = row!;
      if (savedRow.team_score !== null) {
        await syncScorePlaceholderGoals(client, matchId, actor.subject);
      }

      if (match.status !== "completed") {
        await client.query(
          `UPDATE matches SET status = 'completed', updated_at = now() WHERE id = $1`,
          [matchId],
        );
        await client.query(
          `INSERT INTO match_schedule_history
            (id, match_id, scheduled_at, status, source_kind, actor_subject, reason)
           VALUES ($1, $2, $3, 'completed', 'admin_entry', $4, $5)`,
          [randomUUID(), matchId, match.scheduled_at, actor.subject, reason],
        );
        await freezeClockAndCloseParticipation(client, matchId, actor, reason ?? "match_completed");
        await appendAudit(client, actor, "match", matchId, "complete", {
          status: { before: match.status, after: "completed" },
        }, reason);
        authorityFields.push("status");
      }

      const resultChanges: AuditChanges = current
        ? changesBetween(
            {
              teamScore: current.team_score,
              opponentScore: current.opponent_score,
              homeScore: current.home_score,
              awayScore: current.away_score,
              revision: current.revision,
              sourceKind: current.source_kind,
            },
            {
              teamScore: savedRow.team_score,
              opponentScore: savedRow.opponent_score,
              homeScore: savedRow.home_score,
              awayScore: savedRow.away_score,
              revision: savedRow.revision,
              sourceKind: savedRow.source_kind,
            },
          )
        : {
            teamScore: { before: null, after: savedRow.team_score },
            opponentScore: { before: null, after: savedRow.opponent_score },
            ...(savedRow.home_score === null ? {} : { homeScore: { before: null, after: savedRow.home_score } }),
            ...(savedRow.away_score === null ? {} : { awayScore: { before: null, after: savedRow.away_score } }),
            revision: { before: null, after: savedRow.revision },
            sourceKind: { before: null, after: savedRow.source_kind },
          };
      await appendAudit(
        client,
        actor,
        "match_result",
        matchId,
        current ? "update" : "create",
        resultChanges,
        reason,
      );
      await markAdminFieldAuthority(client, matchId, authorityFields, actor, reason);
      return matchResultDto(savedRow);
    });
  }

  /**
   * D4/W9 explicit LIVE score command.
   *
   * Writes the single persisted match score (`match_results`) without touching
   * `matches.status`: an in-progress LIVE keeps a truthful scoreboard and is
   * never declared concluded. The command ledger makes retries return the same
   * receipt and rejects a reused `commandId` carrying a different payload.
   * Goal auto-increment is intentionally not implemented: the approved decision
   * allows an explicit administrative score set independent of goal events.
   */
  /**
   * Persist an owner-submitted paused clock checkpoint. `elapsedSeconds` comes
   * from the client monotonic clock while connected/offline; the server stores
   * it exactly and timestamps receipt. This endpoint never starts, resumes or
   * extrapolates a running clock from wall time.
   */
  async applyLiveMatchClockCommand(
    matchId: string,
    input: LiveMatchClockCommand,
    actor: AdminActor,
    liveProof: LiveSessionOwnership,
  ): Promise<{ ack: LiveMatchClockAck; created: boolean }> {
    try {
      return await inTransaction(this.pool, async (client) => {
        await assertLiveSportWriteAllowed(client, matchId, liveProof);
        const match = (await client.query<MatchRow>(
          `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, m.home_participant_id,
                  m.away_participant_id, c.our_participant_id, m.is_official, m.scheduled_at,
                  m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue, m.schedule_revision,
                  m.status, m.published_at
           FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
           WHERE m.id = $1 FOR UPDATE OF m`,
          [matchId],
        )).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (match.status === "cancelled") {
          throw new DomainError(409, "cancelled_match_clock_not_allowed");
        }

        const existing = (await client.query<LiveClockCommandRow>(
          `SELECT command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                  expected_previous_command_id, period, elapsed_seconds, running, recorded_at
           FROM live_match_clock_commands WHERE command_id = $1`,
          [input.commandId],
        )).rows[0];
        if (existing) {
          if (!sameClockCommand(existing, matchId, input, actor, liveProof)) {
            throw new DomainError(409, "idempotency_key_conflict");
          }
          return { ack: liveClockAck(existing), created: false };
        }

        const current = (await client.query<LiveClockRow>(
          `SELECT session_id, command_id, period, elapsed_seconds, running, recorded_at
           FROM live_match_clock_state WHERE match_id = $1 FOR UPDATE`,
          [matchId],
        )).rows[0];
        const currentCommandId = current?.command_id ?? null;
        if (currentCommandId !== input.expectedPreviousCommandId) {
          throw new DomainError(409, "live_clock_checkpoint_stale");
        }

        const inserted = (await client.query<LiveClockCommandRow>(
          `INSERT INTO live_match_clock_commands
             (command_id, receipt_id, match_id, session_id, client_id, owner_subject,
              expected_previous_command_id, period, elapsed_seconds, running)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
           RETURNING command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                     expected_previous_command_id, period, elapsed_seconds, running, recorded_at`,
          [input.commandId, randomUUID(), matchId, liveProof.sessionId, liveProof.clientId,
            actor.subject, input.expectedPreviousCommandId, input.period, input.elapsedSeconds],
        )).rows[0]!;

        await client.query(
          `INSERT INTO live_match_clock_state
             (match_id, session_id, client_id, owner_subject, command_id, period, elapsed_seconds, running, recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8)
           ON CONFLICT (match_id) DO UPDATE
             SET session_id = EXCLUDED.session_id,
                 client_id = EXCLUDED.client_id,
                 owner_subject = EXCLUDED.owner_subject,
                 command_id = EXCLUDED.command_id,
                 period = EXCLUDED.period,
                 elapsed_seconds = EXCLUDED.elapsed_seconds,
                 running = false,
                 recorded_at = EXCLUDED.recorded_at`,
          [matchId, liveProof.sessionId, liveProof.clientId, actor.subject, input.commandId,
            input.period, input.elapsedSeconds, inserted.recorded_at],
        );

        const changes = {
          period: { before: current?.period ?? null, after: inserted.period },
          elapsedSeconds: { before: current?.elapsed_seconds ?? null, after: inserted.elapsed_seconds },
          running: { before: current?.running ?? null, after: false },
        };
        await appendAudit(
          client,
          actor,
          "match_clock",
          matchId,
          current ? "update" : "create",
          changes,
          `live_clock_checkpoint:${input.commandId}`,
        );
        return { ack: liveClockAck(inserted), created: true };
      });
    } catch (error) {
      if (!isPostgresErrorCode(error, "23505")) throw error;
      const existing = (await this.pool.query<LiveClockCommandRow>(
        `SELECT command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                expected_previous_command_id, period, elapsed_seconds, running, recorded_at
         FROM live_match_clock_commands WHERE command_id = $1`,
        [input.commandId],
      )).rows[0];
      if (!existing) throw error;
      if (!sameClockCommand(existing, matchId, input, actor, liveProof)) {
        throw new DomainError(409, "idempotency_key_conflict");
      }
      return { ack: liveClockAck(existing), created: false };
    }
  }

  async applyLiveMatchScoreCommand(
    matchId: string,
    input: LiveMatchScoreCommand,
    actor: AdminActor,
    liveProof: LiveSessionOwnership,
  ): Promise<{ ack: LiveMatchScoreAck; created: boolean }> {
    try {
      return await inTransaction(this.pool, async (client) => {
        await assertLiveSportWriteAllowed(client, matchId, liveProof);
        const match = (await client.query<MatchRow>(
          `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, m.home_participant_id,
                  m.away_participant_id, c.our_participant_id, m.is_official, m.scheduled_at,
                  m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue, m.schedule_revision,
                  m.status, m.published_at
           FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
           WHERE m.id = $1 FOR UPDATE OF m`,
          [matchId],
        )).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (match.status === "cancelled") {
          throw new DomainError(409, "cancelled_match_score_not_allowed");
        }
        const participantMatch = match.home_participant_id != null && match.away_participant_id != null;
        const ourParticipantInMatch = match.our_participant_id !== null &&
          (match.home_participant_id === match.our_participant_id || match.away_participant_id === match.our_participant_id);
        if (participantMatch && !ourParticipantInMatch) {
          throw new DomainError(409, "third_party_match_not_live_eligible");
        }

        const existing = (await client.query<LiveScoreCommandRow>(
          `SELECT command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                  team_score, opponent_score, applied_at
           FROM live_match_score_commands WHERE command_id = $1`,
          [input.commandId],
        )).rows[0];
        if (existing) {
          if (!sameScoreCommand(existing, matchId, input, actor, liveProof)) {
            throw new DomainError(409, "idempotency_key_conflict");
          }
          return { ack: scoreCommandAck(existing), created: false };
        }

        const applied = (await client.query<LiveScoreCommandRow>(
          `INSERT INTO live_match_score_commands
             (command_id, receipt_id, match_id, session_id, client_id, owner_subject, team_score, opponent_score)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                     team_score, opponent_score, applied_at`,
          [input.commandId, randomUUID(), matchId, liveProof.sessionId, liveProof.clientId,
            actor.subject, input.teamScore, input.opponentScore],
        )).rows[0]!;

        const current = (await client.query<MatchResultRow>(
          `SELECT match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
                  live_command_id, recorded_at, updated_at
           FROM match_results WHERE match_id = $1 FOR UPDATE`,
          [matchId],
        )).rows[0];

        const homeScore = ourParticipantInMatch
          ? (match.home_participant_id === match.our_participant_id ? input.teamScore : input.opponentScore)
          : null;
        const awayScore = ourParticipantInMatch
          ? (match.home_participant_id === match.our_participant_id ? input.opponentScore : input.teamScore)
          : null;
        const row = (await client.query<MatchResultRow>(
          `INSERT INTO match_results
             (match_id, team_score, opponent_score, home_score, away_score, source_kind, recorded_by, live_command_id, revision)
           VALUES ($1, $2, $3, $4, $5, 'live_score_command', $6, $7, 1)
           ON CONFLICT (match_id) DO UPDATE
             SET team_score = EXCLUDED.team_score,
                 opponent_score = EXCLUDED.opponent_score,
                 home_score = EXCLUDED.home_score,
                 away_score = EXCLUDED.away_score,
                 source_kind = EXCLUDED.source_kind,
                 recorded_by = EXCLUDED.recorded_by,
                 live_command_id = EXCLUDED.live_command_id,
                 source_reference = NULL,
                 observed_at = NULL,
                 revision = match_results.revision + 1,
                 updated_at = now()
           RETURNING match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
                     live_command_id, recorded_at, updated_at`,
          [matchId, input.teamScore, input.opponentScore, homeScore, awayScore, actor.subject, input.commandId],
        )).rows[0]!;
        if (row.team_score !== null) {
          await syncScorePlaceholderGoals(client, matchId, actor.subject);
        }

        const changes: AuditChanges = current
          ? changesBetween(
              {
                teamScore: current.team_score,
                opponentScore: current.opponent_score,
                homeScore: current.home_score,
                awayScore: current.away_score,
                revision: current.revision,
                sourceKind: current.source_kind,
              },
              {
                teamScore: row.team_score,
                opponentScore: row.opponent_score,
                homeScore: row.home_score,
                awayScore: row.away_score,
                revision: row.revision,
                sourceKind: row.source_kind,
              },
            )
          : {
              teamScore: { before: null, after: row.team_score },
              opponentScore: { before: null, after: row.opponent_score },
              ...(row.home_score === null ? {} : { homeScore: { before: null, after: row.home_score } }),
              ...(row.away_score === null ? {} : { awayScore: { before: null, after: row.away_score } }),
              revision: { before: null, after: row.revision },
              sourceKind: { before: null, after: row.source_kind },
            };
        await appendAudit(
          client,
          actor,
          "match_result",
          matchId,
          current ? "update" : "create",
          changes,
          `live_score_command:${input.commandId}`,
        );
        return { ack: scoreCommandAck(applied), created: true };
      });
    } catch (error) {
      if (!isPostgresErrorCode(error, "23505")) throw error;
      // A concurrent request with the same command won the unique insert; replay
      // the committed receipt instead of failing or writing twice.
      const existing = (await this.pool.query<LiveScoreCommandRow>(
        `SELECT command_id, receipt_id, match_id, session_id, client_id, owner_subject,
                team_score, opponent_score, applied_at
         FROM live_match_score_commands WHERE command_id = $1`,
        [input.commandId],
      )).rows[0];
      if (!existing) throw error;
      if (!sameScoreCommand(existing, matchId, input, actor, liveProof)) {
        throw new DomainError(409, "idempotency_key_conflict");
      }
      return { ack: scoreCommandAck(existing), created: false };
    }
  }

  async getAdminLiveMatchState(): Promise<LiveMatchState> {
    return inReadOnlySnapshot(this.pool, async (client) => {
      const latestSession = (await client.query<LiveSessionSnapshotRow>(
        `SELECT id, match_id, client_id, state, started_at, auto_close_at, ended_at
         FROM live_sessions
         ORDER BY CASE WHEN state = 'active' THEN 0 ELSE 1 END, started_at DESC, id DESC
         LIMIT 1`,
      )).rows[0];
      if (!latestSession) return { session: null, match: null, recordedResult: null, score: null, events: [], clock: null, periodTransitions: [] };

      const match = (await client.query<MatchRow>(
          `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, m.home_participant_id,
                  m.away_participant_id, c.our_participant_id, m.is_official, m.scheduled_at,
                  m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue, m.schedule_revision,
                  m.status, m.published_at
           FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
           WHERE m.id = $1`,
        [latestSession.match_id],
      )).rows[0];
      if (!match) throw new Error("LIVE session refers to a missing match");

      const result = (await client.query<MatchResultRow>(
        `SELECT match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
                recorded_at, updated_at
         FROM match_results WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const scoreRow = (await client.query<LiveScoreRow>(
        `SELECT team_score, opponent_score, updated_at, source_kind, live_command_id
         FROM match_results WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const sportClock = (await client.query<{
        session_id: string; last_command_id: string; period_index: number; elapsed_period_ms: string | number;
        elapsed_total_ms: string | number; running: boolean; running_since_utc: Date | string | null;
        revision: string | number; server_now_utc: Date | string; session_active: boolean;
      }>(
        `SELECT c.session_id, c.last_command_id, c.period_index, c.elapsed_period_ms, c.elapsed_total_ms,
                c.running, c.running_since_utc, c.revision, clock_timestamp() AS server_now_utc,
                (s.state = 'active') AS session_active
         FROM match_sport_clock c LEFT JOIN live_sessions s ON s.id = c.session_id
         WHERE c.match_id = $1`, [match.id],
      )).rows[0];
      const clockRow = (await client.query<LiveClockRow>(
        `SELECT session_id, command_id, period, elapsed_seconds, running, recorded_at
         FROM live_match_clock_state WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const eventRows = (await client.query<MatchEventRow & {
        participation_period: number | null; participation_total_ms: string | null;
      }>(
        `SELECT ${MATCH_EVENT_COLUMNS}, timing.period_index AS participation_period,
                boundary.exited_at_total_ms AS participation_total_ms
         ${MATCH_EVENT_JOINS}
         LEFT JOIN LATERAL (
           SELECT i.exited_at_total_ms, i.end_clock_revision
           FROM audit_events a JOIN match_participation_intervals i ON i.match_id=e.match_id
             AND i.id::text = CASE WHEN e.kind='substitution'
               THEN a.changes #>> '{closedIntervalId,after}' ELSE a.entity_id::text END
           WHERE (e.kind='substitution' AND a.entity_type='match_substitution' AND a.entity_id=e.id::text AND a.operation='create')
             OR (e.kind='red_card' AND e.team_side='team' AND a.operation='red_card_exit'
               AND a.changes #>> '{eventId,after}'=e.id::text)
           LIMIT 1
         ) boundary ON e.kind IN ('substitution','red_card') AND e.source_kind='live_command'
         LEFT JOIN live_match_sport_clock_commands timing ON timing.match_id=e.match_id
           AND timing.expected_revision=boundary.end_clock_revision-1
         WHERE e.match_id = $1 AND e.source_kind <> 'score_placeholder'
         ORDER BY e.period, e.minute, e.created_at, e.id`,
        [match.id],
      )).rows;
      const periodTransitionRows = (await client.query<{
        command_id: string; period_index: number; previous_period_elapsed_ms: string | number;
        elapsed_total_ms: string | number; applied_at: Date | string; has_later_event: boolean; undone: boolean;
      }>(
        `SELECT command.command_id, command.period_index,
                COALESCE(previous.elapsed_final_ms, 0) AS previous_period_elapsed_ms,
                command.elapsed_total_ms, command.applied_at,
                EXISTS (
                  SELECT 1 FROM match_events event
                  WHERE event.match_id = command.match_id AND event.source_kind = 'live_command'
                    AND event.created_at > command.applied_at
                ) AS has_later_event,
                EXISTS (
                  SELECT 1 FROM live_match_sport_clock_commands undo
                  WHERE undo.match_id = command.match_id AND undo.kind = 'adjust'
                    AND undo.reason = 'undo_period:' || command.command_id::text
                ) AS undone
         FROM live_match_sport_clock_commands command
         LEFT JOIN match_periods previous ON previous.match_id = command.match_id
           AND previous.period_index = command.period_index - 1
         WHERE command.match_id = $1 AND command.kind = 'next_period'
         ORDER BY command.applied_at, command.command_id`,
        [match.id],
      )).rows;
      const periodTransitions = periodTransitionRows.map((row) => ({
        commandId: row.command_id,
        periodIndex: Number(row.period_index),
        previousPeriodElapsedMs: Number(row.previous_period_elapsed_ms),
        elapsedTotalMs: Number(row.elapsed_total_ms),
        appliedAt: toDateTime(row.applied_at)!,
        canUndo: latestSession.state === 'active' && !row.undone && !row.has_later_event
          && sportClock?.last_command_id === row.command_id,
        undone: row.undone,
      }));
      const periodStarts = new Map<number, number>();
      if (sportClock && eventRows.some((event) => event.participation_total_ms !== null)) {
        const previous = await client.query<{ period_index: number; elapsed_final_ms: string }>(
          `SELECT period_index, elapsed_final_ms FROM match_periods
           WHERE match_id=$1 AND period_index<$2 AND elapsed_final_ms IS NOT NULL ORDER BY period_index`,
          [match.id, sportClock.period_index],
        );
        let start = 0;
        for (const period of previous.rows) {
          periodStarts.set(period.period_index, start);
          start += Number(period.elapsed_final_ms);
        }
        periodStarts.set(sportClock.period_index, Number(sportClock.elapsed_total_ms) - Number(sportClock.elapsed_period_ms));
      }

      return {
        session: {
          sessionId: latestSession.id,
          matchId: latestSession.match_id,
          clientId: latestSession.client_id,
          state: latestSession.state,
          startedAt: toDateTime(latestSession.started_at)!,
          autoCloseAt: toDateTime(latestSession.auto_close_at),
          endedAt: toDateTime(latestSession.ended_at),
        },
        match: await readMatchDto(client, match.id),
        recordedResult: result ? matchResultDto(result) : null,
        score: scoreRow ? liveMatchScore(scoreRow, match.status) : null,
        events: eventRows.map((event) => {
          const dto = matchEventDto(event);
          const periodIndex = dto.periodIndex ?? event.participation_period;
          const start = periodIndex !== null ? periodStarts.get(periodIndex) : undefined;
          const position = start === undefined || event.participation_total_ms === null
            ? undefined : Number(event.participation_total_ms) - start;
          return {
            receiptId: dto.id,
            commandId: event.source_kind === "live_command" || dto.kind === "goal" ? event.client_event_id : null,
            matchId: dto.matchId,
            kind: dto.kind,
            side: dto.side,
            creditedSide: dto.creditedSide,
            subtype: dto.subtype,
            period: dto.period,
            periodIndex,
            minute: dto.minute,
            ...(position !== undefined && position >= 0 ? { elapsedPeriodMs: position } : {}),
            player: dto.player,
            assist: dto.assist,
            subject: dto.subject,
            scorerSubject: dto.scorerSubject,
            assistSubject: dto.assistSubject,
            outSubject: dto.outSubject,
            inSubject: dto.inSubject,
            createdAt: toDateTime(event.created_at)!,
          };
        }),
        clock: sportClock ? {
          sessionId: sportClock.session_id,
          commandId: sportClock.last_command_id,
          periodIndex: sportClock.period_index,
          elapsedPeriodMs: Number(sportClock.elapsed_period_ms) + (sportClock.running && sportClock.session_active && sportClock.running_since_utc
            ? Math.max(0, new Date(sportClock.server_now_utc).getTime() - new Date(sportClock.running_since_utc).getTime()) : 0),
          elapsedTotalMs: Number(sportClock.elapsed_total_ms) + (sportClock.running && sportClock.session_active && sportClock.running_since_utc
            ? Math.max(0, new Date(sportClock.server_now_utc).getTime() - new Date(sportClock.running_since_utc).getTime()) : 0),
          running: sportClock.running && sportClock.session_active,
          runningSinceUtc: sportClock.running && sportClock.session_active ? toDateTime(sportClock.running_since_utc) : null,
          serverNowUtc: toDateTime(sportClock.server_now_utc)!,
          revision: Number(sportClock.revision),
        } : clockRow ? liveMatchClock(clockRow) : null,
        periodTransitions,
      };
    });
  }

  async getAdminMatchResult(matchId: string): Promise<MatchResultDto> {
    const match = await this.pool.query("SELECT 1 FROM matches WHERE id = $1", [matchId]);
    if (match.rowCount === 0) throw new DomainError(404, "match_not_found");
    const result = await this.pool.query<MatchResultRow>(
      `SELECT match_id, team_score, opponent_score, home_score, away_score, revision, source_kind,
              recorded_at, updated_at
       FROM match_results WHERE match_id = $1`,
      [matchId],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError(404, "match_result_not_found");
    return matchResultDto(row);
  }

  async listAdminMatchEvents(matchId: string): Promise<MatchEventDto[]> {
    const match = await this.pool.query("SELECT 1 FROM matches WHERE id = $1", [matchId]);
    if (match.rowCount === 0) throw new DomainError(404, "match_not_found");
    const result = await this.pool.query<MatchEventRow>(
      `SELECT ${MATCH_EVENT_COLUMNS}
       ${MATCH_EVENT_JOINS}
       WHERE e.match_id = $1
       ORDER BY e.period, e.minute, e.created_at, e.id`,
      [matchId],
    );
    return result.rows.map(matchEventDto);
  }

  async getAdminMatchParticipation(matchId: string): Promise<MatchParticipationDto> {
    const client = await this.pool.connect();
    try {
      return await readMatchParticipation(client, matchId);
    } finally {
      client.release();
    }
  }

  async setAdminMatchParticipationFact(
    matchId: string,
    subjectId: string,
    input: MatchParticipationFactUpsertRequest,
    actor: AdminActor,
  ): Promise<MatchParticipationDto> {
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, null);
      await upsertMatchParticipationFact(client, matchId, subjectId, input, actor);
      return readMatchParticipation(client, matchId);
    });
  }

  async clearAdminMatchParticipationFact(
    matchId: string,
    subjectId: string,
    input: MatchParticipationFactClearRequest,
    actor: AdminActor,
  ): Promise<MatchParticipationDto> {
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, null);
      await clearMatchParticipationFact(client, matchId, subjectId, input.reason, actor);
      return readMatchParticipation(client, matchId);
    });
  }

  async createMatchEvent(
    matchId: string,
    input: MatchEventCreateRequest,
    actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
    sourceKind: "admin_entry" | "live_command" = "admin_entry",
  ): Promise<{ event: MatchEventDto; created: boolean; createdAt: string; score: LiveMatchEventScore | null }> {
    const validated = validateMatchEventCreateInput(input);
    const clientEventId = validated.clientEventId;

    const eventAudit = (row: MatchEventRow, score: LiveMatchEventScore | null): AuditChanges => ({
      matchId: { before: null, after: matchId },
      kind: { before: null, after: row.kind },
      side: { before: null, after: row.team_side },
      creditedSide: { before: null, after: row.credited_side },
      subtype: { before: null, after: row.subtype },
      periodIndex: { before: null, after: row.period },
      minute: { before: null, after: row.minute },
      subjectId: { before: null, after: row.subject_id },
      scorerSubjectId: { before: null, after: row.scorer_subject_id },
      assistSubjectId: { before: null, after: row.assist_subject_id },
      outSubjectId: { before: null, after: row.out_subject_id },
      inSubjectId: { before: null, after: row.in_subject_id },
      clientEventId: { before: null, after: row.client_event_id },
      ...(score === null ? {} : {
        teamScore: { before: null, after: score.teamScore },
        opponentScore: { before: null, after: score.opponentScore },
        resultRevision: { before: null, after: score.revision },
      }),
    });

    try {
      return await inTransaction(this.pool, async (client) => {
        await assertLiveSportWriteAllowed(client, matchId, liveProof);
        const match = (await client.query<MatchRow>(
          `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, m.home_participant_id,
                  m.away_participant_id, c.our_participant_id, m.is_official, m.scheduled_at,
                  m.scheduled_date::text AS scheduled_date, m.scheduled_time, m.venue, m.schedule_revision,
                  m.status, m.published_at
           FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
           WHERE m.id = $1 FOR UPDATE OF m`,
          [matchId],
        )).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (match.status === "cancelled") {
          throw new DomainError(409, "cancelled_match_event_not_allowed");
        }
        if (match.home_participant_id != null && match.away_participant_id != null &&
            match.our_participant_id !== match.home_participant_id && match.our_participant_id !== match.away_participant_id) {
          throw new DomainError(409, "third_party_match_has_no_personal_events");
        }
        // Period indexes are configured per competition when known; an event
        // must not invent a period beyond the configured match structure.
        if (validated.period !== null && match.competition_id !== null) {
          const settings = (await client.query<{ number_of_periods: number | null }>(
            "SELECT number_of_periods FROM competitions WHERE id = $1",
            [match.competition_id],
          )).rows[0];
          if (settings?.number_of_periods && validated.period > settings.number_of_periods) {
            throw new DomainError(409, "match_event_period_limit_reached");
          }
        }

        // Idempotency is checked before subject resolution: a committed event
        // must replay even if the current lineup revision has since changed.
        if (clientEventId !== null) {
          const existing = (await client.query<MatchEventRow & { retired_at: Date | null }>(
            `SELECT ${MATCH_EVENT_COLUMNS}, e.retired_at
             ${MATCH_EVENT_COMMAND_JOINS}
             WHERE e.match_id = $1 AND e.client_event_id = $2`,
            [matchId, clientEventId],
          )).rows[0];
          if (existing) {
            if (existing.retired_at) throw new DomainError(409, "live_event_undone");
            if (!sameMatchEventPayload(existing, validated)) {
              throw new DomainError(409, "idempotency_key_conflict");
            }
            return {
              event: matchEventDto(existing),
              created: false,
              createdAt: toDateTime(existing.created_at)!,
              score: existing.kind === "goal" ? await readGoalScoreSnapshot(client, matchId, existing.id) : null,
            };
          }
        }

        const identities = await resolveMatchEventIdentities(client, matchId, validated);
        let redCardExit: {
          intervalId: string;
          subjectId: string;
          elapsedTotalMs: number;
          clockRevision: number;
        } | null = null;
        if (sourceKind === "live_command" && validated.kind === "red_card" && validated.teamSide === "team") {
          if (!identities.subjectId) throw new DomainError(409, "match_red_card_subject_required");
          const clock = (await client.query<{
            elapsed_total_ms: string | number;
            running: boolean;
            running_since_utc: Date | string | null;
            revision: string | number;
          }>(
            `SELECT elapsed_total_ms, running, running_since_utc, revision
             FROM match_sport_clock WHERE match_id = $1 FOR UPDATE`,
            [matchId],
          )).rows[0];
          if (!clock) throw new DomainError(409, "match_red_card_clock_required");
          const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
          const elapsedTotalMs = Number(clock.elapsed_total_ms)
            + (clock.running && clock.running_since_utc
              ? Math.max(0, now.getTime() - new Date(clock.running_since_utc).getTime())
              : 0);
          const clockRevision = Number(clock.revision);
          if (!Number.isSafeInteger(elapsedTotalMs) || elapsedTotalMs < 0 || !Number.isSafeInteger(clockRevision)) {
            throw new DomainError(409, "match_red_card_clock_unavailable");
          }
          const interval = (await client.query<{ id: string; entered_at_total_ms: string | number }>(
            `SELECT id, entered_at_total_ms FROM match_participation_intervals
             WHERE match_id = $1 AND lineup_subject_id = $2 AND exited_at_total_ms IS NULL
             FOR UPDATE`,
            [matchId, identities.subjectId],
          )).rows[0];
          if (!interval) throw new DomainError(409, "red_card_subject_not_on_pitch");
          if (elapsedTotalMs < Number(interval.entered_at_total_ms)) {
            throw new DomainError(409, "red_card_clock_before_participation");
          }
          redCardExit = {
            intervalId: interval.id,
            subjectId: identities.subjectId,
            elapsedTotalMs,
            clockRevision,
          };
        }
        const eventId = randomUUID();
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO match_events
            (id, match_id, kind, team_side, credited_side, subtype, period, minute,
             player_id, assist_player_id, subject_id, scorer_subject_id, assist_subject_id,
             out_subject_id, in_subject_id, client_event_id, source_kind, recorded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
           RETURNING id`,
          [
            eventId,
            matchId,
            validated.kind,
            validated.teamSide,
            validated.creditedSide,
            validated.subtype,
            validated.period,
            validated.minute,
            validated.kind === "goal" ? identities.scorerPlayerId
              : validated.kind === "substitution" ? null : identities.subjectPlayerId,
            identities.assistPlayerId,
            identities.subjectId,
            identities.scorerSubjectId,
            identities.assistSubjectId,
            identities.outSubjectId,
            identities.inSubjectId,
            clientEventId,
            sourceKind,
            actor.subject,
          ],
        );
        if (inserted.rowCount === 0) throw new Error("Match event insert returned no row");

        if (redCardExit) {
          const closed = await client.query(
            `UPDATE match_participation_intervals
             SET exited_at_total_ms = $3, end_clock_revision = $4, updated_at = clock_timestamp()
             WHERE id = $1 AND match_id = $2 AND exited_at_total_ms IS NULL`,
            [redCardExit.intervalId, matchId, redCardExit.elapsedTotalMs, redCardExit.clockRevision],
          );
          if (closed.rowCount !== 1) throw new DomainError(409, "red_card_subject_not_on_pitch");
          await appendAudit(client, actor, "match_participation_interval", redCardExit.intervalId, "red_card_exit", {
            matchId: { before: null, after: matchId },
            subjectId: { before: null, after: redCardExit.subjectId },
            exitedAtTotalMs: { before: null, after: redCardExit.elapsedTotalMs },
            endClockRevision: { before: null, after: redCardExit.clockRevision },
            eventId: { before: null, after: eventId },
          }, clientEventId === null ? null : `${sourceKind}:${clientEventId}`, sourceKind);
        }

        const score = validated.kind === "goal"
          ? (await applyGoalScoreDelta(
              client, match, eventId, clientEventId, validated.creditedSide, actor, sourceKind,
            )).score
          : null;
        if (validated.kind === "goal") {
          await syncScorePlaceholderGoals(client, matchId, actor.subject);
        }

        const hydrated = (await client.query<MatchEventRow>(
          `SELECT ${MATCH_EVENT_COLUMNS}
           ${MATCH_EVENT_JOINS}
           WHERE e.id = $1`,
          [eventId],
        )).rows[0];
        if (!hydrated) throw new Error("Match event hydration returned no row");

        await appendAudit(
          client,
          actor,
          "match_event",
          eventId,
          "create",
          eventAudit(hydrated, score),
          clientEventId === null ? null : `${sourceKind}:${clientEventId}`,
          sourceKind,
        );
        return {
          event: matchEventDto(hydrated),
          created: true,
          createdAt: toDateTime(hydrated.created_at)!,
          score,
        };
      });
    } catch (error) {
      // A concurrent retry of the same command can pass the read-then-insert
      // check in two transactions and lose the unique (match_id,
      // client_event_id) race. That transaction rolled back without writes;
      // re-read the committed row and apply the same idempotency rule instead
      // of surfacing a bare unique violation.
      if (clientEventId === null || !isPostgresErrorCode(error, "23505")) throw error;
      const client = await this.pool.connect();
      try {
        const existing = (await client.query<MatchEventRow & { retired_at: Date | null }>(
          `SELECT ${MATCH_EVENT_COLUMNS}, e.retired_at
           ${MATCH_EVENT_COMMAND_JOINS}
           WHERE e.match_id = $1 AND e.client_event_id = $2`,
          [matchId, clientEventId],
        )).rows[0];
        if (!existing) throw error;
        if (existing.retired_at) throw new DomainError(409, "live_event_undone");
        if (!sameMatchEventPayload(existing, validated)) {
          throw new DomainError(409, "idempotency_key_conflict");
        }
        return {
          event: matchEventDto(existing),
          created: false,
          createdAt: toDateTime(existing.created_at)!,
          score: existing.kind === "goal" ? await readGoalScoreSnapshot(client, matchId, existing.id) : null,
        };
      } finally {
        client.release();
      }
    }
  }

  private async liveParticipationBoundary(
    client: PoolClient, matchId: string,
    event: { id: string; kind: string; in_subject_id: string | null }, commandId: string,
  ) {
    const substitution = event.kind === "substitution";
    const closed = (await client.query<{
      id: string; entered_at_total_ms: string; exited_at_total_ms: string; lineup_subject_id: string;
    }>(
      `SELECT i.id, i.entered_at_total_ms, i.exited_at_total_ms, i.lineup_subject_id
       FROM match_participation_intervals i
       JOIN audit_events a ON i.id::text = CASE WHEN $3
         THEN a.changes #>> '{closedIntervalId,after}' ELSE a.entity_id::text END
       WHERE i.match_id=$1 AND i.exited_at_total_ms IS NOT NULL AND
         (($3 AND a.entity_type='match_substitution' AND a.entity_id=$2 AND a.operation='create')
         OR (NOT $3 AND a.operation='red_card_exit' AND a.changes #>> '{eventId,after}'=($2::uuid)::text))
       FOR UPDATE OF i`,
      [matchId, event.id, substitution],
    )).rows[0];
    const incoming = substitution ? (await client.query<{
      id: string; entered_at_total_ms: string; exited_at_total_ms: string | null; lineup_subject_id: string;
    }>(
      `SELECT id, entered_at_total_ms, exited_at_total_ms, lineup_subject_id
       FROM match_participation_intervals
       WHERE match_id=$1 AND source_command_id=$2 AND lineup_subject_id=$3 FOR UPDATE`,
      [matchId, commandId, event.in_subject_id],
    )).rows[0] : null;
    return { closed, incoming };
  }

  private async moveLiveParticipationBoundary(
    client: PoolClient, matchId: string,
    event: { id: string; kind: string; in_subject_id: string | null; client_event_id: string },
    period: number, minute: number, second: number,
  ) {
    const { closed, incoming } = await this.liveParticipationBoundary(client, matchId, event, event.client_event_id);
    if (!closed || (event.kind === "substitution" && !incoming)) {
      throw new DomainError(409, "live_undo_interval_unavailable");
    }
    const position = (minute * 60 + second) * 1000;
    const window = (await client.query<{ start_ms: string; duration_ms: string }>(
      `SELECT CASE WHEN c.period_index=$2 THEN c.elapsed_total_ms - c.elapsed_period_ms
              ELSE COALESCE((SELECT sum(elapsed_final_ms) FROM match_periods
                WHERE match_id=$1 AND period_index<$2),0) END AS start_ms,
              CASE WHEN c.period_index=$2 THEN c.elapsed_period_ms +
                CASE WHEN c.running THEN GREATEST(0, floor(extract(epoch FROM
                  (clock_timestamp()-c.running_since_utc))*1000)) ELSE 0 END
              ELSE p.elapsed_final_ms END AS duration_ms
       FROM match_sport_clock c
       JOIN match_periods p ON p.match_id=c.match_id AND p.period_index=$2
       WHERE c.match_id=$1 AND c.period_index >= $2`, [matchId, period],
    )).rows[0];
    if (!window || window.duration_ms === null || position > Number(window.duration_ms)) {
      throw new DomainError(409, "live_event_time_outside_period");
    }
    const next = Number(window.start_ms) + position;
    const before = Number(closed.exited_at_total_ms);
    const outgoingEntered = Number(closed.entered_at_total_ms);
    const incomingExited = incoming?.exited_at_total_ms == null ? null : Number(incoming.exited_at_total_ms);
    if (next < outgoingEntered || (incomingExited !== null && next > incomingExited)) {
      throw new DomainError(409, "live_event_time_crosses_participation");
    }
    const overlap = await client.query(
      `SELECT 1 FROM match_participation_intervals
       WHERE match_id=$1 AND NOT (id=ANY($2::uuid[]))
         AND ((lineup_subject_id=$3 AND entered_at_total_ms<$4
                 AND (exited_at_total_ms IS NULL OR exited_at_total_ms>$5))
           OR (lineup_subject_id=$6 AND ($7::bigint IS NULL OR entered_at_total_ms<$7)
                 AND (exited_at_total_ms IS NULL OR exited_at_total_ms>$4)))
       LIMIT 1`,
      [matchId, incoming ? [closed.id, incoming.id] : [closed.id], closed.lineup_subject_id, next,
        outgoingEntered, incoming?.lineup_subject_id ?? null, incomingExited],
    );
    if (overlap.rowCount) throw new DomainError(409, "live_event_time_crosses_participation");
    if (before !== next) {
      await client.query(
        "UPDATE match_participation_intervals SET exited_at_total_ms=$2, updated_at=clock_timestamp() WHERE id=$1",
        [closed.id, next],
      );
      if (incoming) {
        await client.query(
          "UPDATE match_participation_intervals SET entered_at_total_ms=$2, updated_at=clock_timestamp() WHERE id=$1",
          [incoming.id, next],
        );
      }
    }
    return { before, after: next };
  }

  async undoLiveMatchEvent(matchId: string, commandId: string, actor: AdminActor, proof: LiveSessionOwnership): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, proof);
      const event = (await client.query<{
        id: string; kind: string; team_side: string; credited_side: string; retired_at: Date | null;
        subject_id: string | null; out_subject_id: string | null; in_subject_id: string | null;
      }>(
        `SELECT id, kind, team_side, credited_side, retired_at, subject_id, out_subject_id, in_subject_id
         FROM match_events e WHERE match_id=$1 AND client_event_id=$2
           AND (source_kind='live_command' OR (kind='goal' AND source_kind='admin_correction' AND EXISTS (
             SELECT 1 FROM match_score_deltas d WHERE d.event_id=e.id AND d.source_kind='live_command'
           ))) FOR UPDATE`,
        [matchId, commandId],
      )).rows[0];
      if (!event) throw new DomainError(404, "match_event_not_found");
      if (event.retired_at) return;

      if (event.kind === "substitution" || (event.kind === "red_card" && event.team_side === "team")) {
        const substitution = event.kind === "substitution";
        const { closed, incoming } = await this.liveParticipationBoundary(client, matchId, event, commandId);
        if (!closed) throw new DomainError(409, "live_undo_interval_unavailable");
        if (substitution && (!incoming || incoming.exited_at_total_ms !== null)) {
          throw new DomainError(409, "live_undo_has_later_participation");
        }
        const later = await client.query(
          `SELECT 1 FROM match_participation_intervals WHERE match_id=$1 AND lineup_subject_id=$2
           AND id<>$3 AND (exited_at_total_ms IS NULL OR entered_at_total_ms >= $4) LIMIT 1`,
          [matchId, event.out_subject_id ?? event.subject_id, closed.id, closed.exited_at_total_ms],
        );
        if (later.rowCount) throw new DomainError(409, "live_undo_has_later_participation");
        if (incoming) await client.query("DELETE FROM match_participation_intervals WHERE id=$1", [incoming.id]);
        await client.query(
          `UPDATE match_participation_intervals SET exited_at_total_ms=NULL, end_clock_revision=NULL,
           updated_at=clock_timestamp() WHERE id=$1`, [closed.id],
        );
      } else if (event.kind === "goal") {
        const delta = (await client.query<{ result_revision_after: number }>(
          "SELECT result_revision_after FROM match_score_deltas WHERE match_id=$1 AND event_id=$2",
          [matchId, event.id],
        )).rows[0];
        const score = (await client.query<MatchResultRow & { our_home: boolean | null }>(
          `SELECT r.*, c.our_participant_id=m.home_participant_id AS our_home
           FROM match_results r JOIN matches m ON m.id=r.match_id
           LEFT JOIN competitions c ON c.id=m.competition_id WHERE r.match_id=$1 FOR UPDATE OF r`,
          [matchId],
        )).rows[0];
        if (!delta || !score || score.revision < delta.result_revision_after ||
            score.team_score === null || score.opponent_score === null) {
          throw new DomainError(409, "live_undo_has_later_score");
        }
        if (score.revision > delta.result_revision_after) {
          // A manual or provider baseline invalidates an older event's delta.
          // Later goals and their inverses can commute with this inverse.
          const later = (await client.query<{ revisions: number }>(
            `SELECT count(DISTINCT result_revision_after)::int AS revisions
             FROM match_score_deltas
             WHERE match_id=$1 AND result_revision_after>$2 AND result_revision_after<=$3
               AND ((source_kind='live_command' AND (reason LIKE 'goal_event:%' OR left(reason,10)='undo_goal:'))
                 OR (source_kind='admin_correction' AND reason LIKE 'goal_recredit:%'))`,
            [matchId, delta.result_revision_after, score.revision],
          )).rows[0];
          if (later?.revisions !== score.revision - delta.result_revision_after) {
            throw new DomainError(409, "live_undo_has_later_score");
          }
        }
        const team = score.team_score - Number(event.credited_side === "team");
        const opponent = score.opponent_score - Number(event.credited_side === "opponent");
        if (team < 0 || opponent < 0) throw new DomainError(409, "live_undo_has_later_score");
        const home = score.our_home === null ? score.home_score : score.our_home ? team : opponent;
        const away = score.our_home === null ? score.away_score : score.our_home ? opponent : team;
        await client.query(
          `UPDATE match_results SET team_score=$2, opponent_score=$3, home_score=$4, away_score=$5,
           revision=revision+1, updated_at=clock_timestamp(), recorded_by=$6 WHERE match_id=$1`,
          [matchId, team, opponent, home, away, actor.subject],
        );
        await client.query(
          `INSERT INTO match_score_deltas
           (id,match_id,credited_side,team_delta,opponent_delta,result_revision_before,result_revision_after,
            team_score_after,opponent_score_after,home_score_after,away_score_after,source_kind,actor_subject,reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'live_command',$12,$13)`,
          [randomUUID(), matchId, event.credited_side, team-score.team_score, opponent-score.opponent_score,
            score.revision, score.revision+1, team, opponent, home, away, actor.subject, `undo_goal:${event.id}`],
        );
      }
      await client.query(
        `UPDATE match_events SET retired_at=clock_timestamp(), retired_by=$2, retired_reason='live_undo'
         WHERE id=$1`, [event.id, actor.subject],
      );
      if (event.kind === "goal") await syncScorePlaceholderGoals(client, matchId, actor.subject);
      await appendAudit(client, actor, "match_event", event.id, "undo", {
        retired: { before: false, after: true },
      }, commandId, "live_command");
    });
  }

  async correctMatchEvent(
    matchId: string,
    eventId: string,
    input: MatchEventCorrectionRequest,
    actor: AdminActor,
    proof: LiveSessionOwnership | null = null,
  ): Promise<MatchEventDto> {
    const reason = textOrNull(input.reason);
    return inTransaction(this.pool, async (client) => {
      await assertLiveSportWriteAllowed(client, matchId, proof);
      const match = (await client.query<{
        id: string; season_id: string; competition_id: string | null;
        home_participant_id: string | null; away_participant_id: string | null; our_participant_id: string | null;
      }>(
        `SELECT m.id, m.season_id, m.competition_id, m.home_participant_id, m.away_participant_id,
                c.our_participant_id
         FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.id = $1 FOR UPDATE OF m`,
        [matchId],
      )).rows[0];
      if (!match) throw new DomainError(404, "match_not_found");

      const event = (await client.query<{
        id: string; client_event_id: string | null; in_subject_id: string | null; kind: string; team_side: string; credited_side: string; subtype: string | null; source_kind: string; player_id: string | null;
        subject_id: string | null; scorer_subject_id: string | null; period: number | null; minute: number | null;
        assist_subject_id: string | null; assist_player_id: string | null; retired_at: Date | null;
      }>(
        `SELECT id, client_event_id, in_subject_id, kind, team_side, credited_side, subtype, source_kind, player_id, subject_id, scorer_subject_id, period, minute,
                assist_subject_id, assist_player_id, retired_at
         FROM match_events WHERE id = $1 AND match_id = $2 FOR UPDATE`,
        [eventId, matchId],
      )).rows[0];
      if (!event) throw new DomainError(404, "match_event_not_found");
      if (event.retired_at !== null) throw new DomainError(409, "match_event_retired");
      if (event.kind !== "goal") {
        const participation = event.kind === "substitution" || (event.kind === "red_card" && event.team_side === "team");
        if (!proof || event.source_kind !== "live_command" || input.subjectId !== undefined ||
            input.assistSubjectId !== undefined ||
            !["substitution", "yellow_card", "red_card"].includes(event.kind)) {
          throw new DomainError(409, "match_event_not_assignable");
        }
        const period = input.period === undefined ? event.period : input.period;
        const minute = input.minute === undefined ? event.minute : input.minute;
        if (input.subtype !== undefined || (participation && (!event.client_event_id || period === null || minute === null)) ||
            (!participation && input.second !== undefined)) {
          throw new DomainError(400, "live_event_time_required");
        }
        let timing: { before: number; after: number } | undefined;
        if (participation && period !== null && minute !== null && event.client_event_id) {
          timing = await this.moveLiveParticipationBoundary(client, matchId,
            { ...event, client_event_id: event.client_event_id }, period, minute, input.second ?? 0);
        }
        await client.query(
          "UPDATE match_events SET period=$2, minute=$3, recorded_by=$4, updated_at=clock_timestamp() WHERE id=$1",
          [event.id, period, minute, actor.subject],
        );
        await appendAudit(client, actor, "match_event", event.id, "correct_details", {
          ...changesBetween({ period: event.period, minute: event.minute }, { period, minute }),
          ...(timing ? { elapsedTotalMs: timing } : {}),
        }, reason);
        const row = (await client.query<MatchEventRow>(
          `SELECT ${MATCH_EVENT_COLUMNS} ${MATCH_EVENT_JOINS} WHERE e.id=$1`, [event.id],
        )).rows[0];
        if (!row) throw new Error("Match event hydration returned no row");
        return matchEventDto(row);
      }
      if (!["team", "opponent"].includes(event.team_side) || input.second !== undefined) {
        throw new DomainError(409, "match_event_not_assignable");
      }
      const hasCorrection = input.subjectId !== undefined || input.period !== undefined
        || input.minute !== undefined || input.assistSubjectId !== undefined || input.subtype !== undefined;
      if (!hasCorrection) throw new DomainError(400, "match_event_correction_empty");
      if (event.credited_side === "opponent" && (input.subjectId !== undefined || input.assistSubjectId !== undefined)) {
        throw new DomainError(409, "match_event_opponent_identity_not_allowed");
      }

      const subtype = input.subtype === undefined ? event.subtype : input.subtype;
      if (subtype === "own_goal" && ((input.subjectId !== undefined && input.subjectId !== null)
          || (input.assistSubjectId !== undefined && input.assistSubjectId !== null))) {
        throw new DomainError(409, "match_event_own_goal_identity_not_allowed");
      }
      if (subtype === "penalty" && input.assistSubjectId !== undefined && input.assistSubjectId !== null) {
        throw new DomainError(409, "match_event_assist_requires_team_goal");
      }
      const creditedSide = event.credited_side;
      const teamSide = subtype === "own_goal"
        ? (creditedSide === "team" ? "opponent" : "team")
        : creditedSide;

      const needsLineup = creditedSide === "team" && subtype !== "own_goal"
        && (input.subjectId !== undefined && input.subjectId !== null
          || (input.assistSubjectId !== undefined && input.assistSubjectId !== null));
      const lineup = needsLineup
        ? await client.query<{ subject_id: string; player_id: string | null; present: boolean }>(
            `SELECT e.subject_id, s.player_id, e.present
             FROM match_lineup_entries e
             JOIN match_lineup_subjects s ON s.id = e.subject_id AND s.match_id = e.match_id
             WHERE e.lineup_id = (
               SELECT id FROM match_lineups WHERE match_id = $1 ORDER BY revision DESC LIMIT 1
             )`,
            [matchId],
          )
        : { rows: [] as Array<{ subject_id: string; player_id: string | null; present: boolean }> };
      const subjects = new Map(lineup.rows.map((entry) => [entry.subject_id, entry]));

      let playerId = event.player_id;
      let subjectId = event.subject_id;
      let scorerSubjectId = event.scorer_subject_id;
      let assistPlayerId = event.assist_player_id;
      let assistSubjectId = event.assist_subject_id;

      if (subtype === "own_goal") {
        playerId = null;
        subjectId = null;
        scorerSubjectId = null;
        assistPlayerId = null;
        assistSubjectId = null;
      } else if (subtype === "penalty") {
        assistPlayerId = null;
        assistSubjectId = null;
      }

      if (input.subjectId !== undefined) {
        if (input.subjectId === null) {
          playerId = null;
          subjectId = null;
          scorerSubjectId = null;
        } else {
          const scorer = subjects.get(input.subjectId);
          if (!scorer) throw new DomainError(409, "goal_scorer_not_in_lineup");
          const existingScorer = input.subjectId === event.scorer_subject_id || input.subjectId === event.subject_id;
          if (!scorer.present && !existingScorer) throw new DomainError(409, "goal_scorer_not_in_lineup");
          playerId = scorer.player_id;
          subjectId = null;
          scorerSubjectId = scorer.subject_id;
        }
      }

      if (input.assistSubjectId !== undefined) {
        if (input.assistSubjectId === null) {
          assistPlayerId = null;
          assistSubjectId = null;
        } else {
          const assist = subjects.get(input.assistSubjectId);
          if (!assist) throw new DomainError(409, "goal_assist_not_in_lineup");
          const existingAssist = input.assistSubjectId === event.assist_subject_id;
          if (!assist.present && !existingAssist) throw new DomainError(409, "goal_assist_not_in_lineup");
          assistPlayerId = assist.player_id;
          assistSubjectId = assist.subject_id;
        }
      }
      const finalScorerSubjectId = scorerSubjectId ?? subjectId;
      if (assistSubjectId !== null && finalScorerSubjectId === null) {
        throw new DomainError(409, "goal_assist_requires_scorer");
      }
      if (assistSubjectId !== null && assistSubjectId === finalScorerSubjectId) {
        throw new DomainError(409, "goal_assist_must_differ_from_scorer");
      }

      if (input.period !== undefined && input.period !== null && match.competition_id) {
        const settings = (await client.query<{ number_of_periods: number | null }>(
          "SELECT number_of_periods FROM competitions WHERE id = $1",
          [match.competition_id],
        )).rows[0];
        if (settings?.number_of_periods && input.period > settings.number_of_periods) {
          throw new DomainError(409, "match_event_period_limit_reached");
        }
      }

      const period = input.period === undefined ? event.period : input.period;
      const minute = input.minute === undefined ? event.minute : input.minute;
      const valuesChanged = playerId !== event.player_id || subjectId !== event.subject_id
        || scorerSubjectId !== event.scorer_subject_id || assistPlayerId !== event.assist_player_id
        || assistSubjectId !== event.assist_subject_id || period !== event.period || minute !== event.minute
        || subtype !== event.subtype || creditedSide !== event.credited_side || teamSide !== event.team_side;
      if (!valuesChanged) {
        const unchanged = (await client.query<MatchEventRow>(
          `SELECT ${MATCH_EVENT_COLUMNS} ${MATCH_EVENT_JOINS} WHERE e.id = $1`,
          [eventId],
        )).rows[0];
        if (!unchanged) throw new Error("Match event hydration returned no row");
        return matchEventDto(unchanged);
      }

      const sourceKind = event.source_kind === "live_command" ? "live_command" : "admin_correction";
      const changes = changesBetween(
        {
          playerId: event.player_id,
          subjectId: event.subject_id,
          scorerSubjectId: event.scorer_subject_id,
          assistPlayerId: event.assist_player_id,
          assistSubjectId: event.assist_subject_id,
          period: event.period,
          minute: event.minute,
          subtype: event.subtype,
          creditedSide: event.credited_side,
          teamSide: event.team_side,
          sourceKind: event.source_kind,
        },
        {
          playerId,
          subjectId,
          scorerSubjectId,
          assistPlayerId,
          assistSubjectId,
          period,
          minute,
          subtype,
          creditedSide,
          teamSide,
          sourceKind,
        },
      );

      await client.query(
        `UPDATE match_events
         SET player_id = $2, subject_id = $3, scorer_subject_id = $4,
             assist_player_id = $5, assist_subject_id = $6,
             period = $7, minute = $8, subtype = $9, credited_side = $10,
             team_side = $11, source_kind = $13, recorded_by = $12, updated_at = now()
         WHERE id = $1`,
        [
          eventId,
          playerId,
          subjectId,
          scorerSubjectId,
          assistPlayerId,
          assistSubjectId,
          period,
          minute,
          subtype,
          creditedSide,
          teamSide,
          actor.subject,
          sourceKind,
        ],
      );
      await appendAudit(
        client,
        actor,
        "match_event",
        eventId,
        input.subjectId !== undefined ? "assign_player" : "correct_details",
        changes,
        reason,
      );
      await syncScorePlaceholderGoals(client, matchId, actor.subject);

      const hydrated = (await client.query<MatchEventRow>(
        `SELECT ${MATCH_EVENT_COLUMNS}
         ${MATCH_EVENT_JOINS}
         WHERE e.id = $1`,
        [eventId],
      )).rows[0];
      if (!hydrated) throw new Error("Match event hydration returned no row");
      return matchEventDto(hydrated);
    });
  }

  async getPublicTeam(): Promise<PublicTeamDto> {
    const result = await this.pool.query<TeamRow & { season_label: string | null; season_starts_on: string | null; season_ends_on: string | null }>(
      `SELECT t.id, t.name, t.crest_url, t.social_profile_url,
              t.current_season_id, t.published_at,
              s.label AS season_label, s.starts_on::text AS season_starts_on, s.ends_on::text AS season_ends_on
       FROM team_profile t
       LEFT JOIN seasons s ON s.id = t.current_season_id
       WHERE t.id = 1 AND t.published_at IS NOT NULL`,
    );
    const row = result.rows[0];
    if (!row || !row.name || !row.crest_url) throw new DomainError(404, "public_team_not_found");
    return {
      name: row.name,
      crestUrl: row.crest_url,
      socialProfileUrl: row.social_profile_url,
      currentSeason: row.current_season_id && row.season_label && row.season_starts_on && row.season_ends_on
        ? { id: row.current_season_id, label: row.season_label, startsOn: row.season_starts_on, endsOn: row.season_ends_on }
        : null,
    };
  }

  async getPublicRoster(requestedSeasonId?: string): Promise<PublicRosterDto> {
    const team = (await this.pool.query<{ current_season_id: string | null }>(
      `SELECT current_season_id FROM team_profile WHERE id = 1 AND published_at IS NOT NULL`,
    )).rows[0];
    if (!team) throw new DomainError(404, "public_team_not_found");
    const seasonId = requestedSeasonId ?? team.current_season_id;
    if (!seasonId) return { season: null, players: [] };

    const season = (await this.pool.query<{ id: string; label: string }>(
      `SELECT id, label FROM seasons WHERE id = $1`,
      [seasonId],
    )).rows[0];
    if (!season) throw new DomainError(404, "season_not_found");
    const isCurrentSeason = team.current_season_id === season.id;
    const players = await this.pool.query<{
      id: string;
      display_name: string;
      first_name: string | null;
      last_name: string | null;
      jersey_number: number | null;
    }>(
      `SELECT DISTINCT ON (p.id)
              p.id, p.display_name, p.first_name, p.last_name, m.jersey_number
       FROM season_roster_memberships m
       JOIN players p ON p.id = m.player_id
       WHERE m.season_id = $1
         AND ($2::boolean = false OR (m.active_until IS NULL AND m.archived_at IS NULL))
       ORDER BY p.id, m.active_until NULLS FIRST, m.active_from DESC, m.id DESC`,
      [season.id, isCurrentSeason],
    );
    return {
      season: { id: season.id, label: season.label },
      players: players.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        firstName: row.first_name,
        lastName: row.last_name,
        jerseyNumber: row.jersey_number,
      })),
    };
  }

  async getPublicMatch(id: string): Promise<PublicMatchDto> {
    const publishedTeam = await this.pool.query("SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL");
    if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");

    const result = await this.pool.query<PublicMatchRow>(
      `SELECT ${PUBLIC_MATCH_DETAIL_COLUMNS}, o.name AS opponent_name, o.crest_url AS opponent_crest_url,
              m.venue, c.name AS competition_name
       ${PUBLIC_MATCH_DETAIL_JOINS}
       LEFT JOIN opponents o ON o.id = m.opponent_id
       WHERE m.id = $1 AND m.archived_at IS NULL AND m.published_at IS NOT NULL`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError(404, "public_match_not_found");
    return publicMatchDto(row);
  }

  async getPublicMatchScoreboard(id: string): Promise<PublicMatchScoreboardDto> {
    return inReadOnlySnapshot(this.pool, async (client) => {
      const publishedTeam = await client.query("SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL");
      if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");

      const row = (await client.query<{
        match_id: string; match_status: string; is_live: boolean; is_our_team: boolean;
        team_score: number | null; opponent_score: number | null; home_score: number | null; away_score: number | null;
        clock_session_id: string | null; clock_command_id: string | null; period_index: number | null;
        elapsed_period_ms: string | number | null; elapsed_total_ms: string | number | null;
        running_since_utc: Date | string | null; clock_running: boolean | null; clock_revision: string | number | null;
        server_now_utc: Date | string; session_active: boolean;
      }>(
        `SELECT m.id AS match_id, m.status AS match_status,
                (s.id IS NOT NULL AND s.state = 'active') AS is_live,
                (m.opponent_id IS NOT NULL OR
                 (c.our_participant_id IS NOT NULL AND
                  (m.home_participant_id = c.our_participant_id OR m.away_participant_id = c.our_participant_id))) AS is_our_team,
                r.team_score, r.opponent_score, r.home_score, r.away_score,
                sc.session_id AS clock_session_id, sc.last_command_id AS clock_command_id,
                sc.period_index, sc.elapsed_period_ms, sc.elapsed_total_ms, sc.running_since_utc,
                sc.running AS clock_running, sc.revision AS clock_revision,
                clock_timestamp() AS server_now_utc, (clock_session.state = 'active') AS session_active
         FROM matches m
         LEFT JOIN match_results r ON r.match_id = m.id
         LEFT JOIN competitions c ON c.id = m.competition_id
         LEFT JOIN live_sessions s ON s.match_id = m.id AND s.state = 'active'
         LEFT JOIN match_sport_clock sc ON sc.match_id = m.id
         LEFT JOIN live_sessions clock_session ON clock_session.id = sc.session_id
         WHERE m.id = $1 AND m.archived_at IS NULL AND m.published_at IS NOT NULL
           AND ((m.status = 'completed' AND r.match_id IS NOT NULL) OR s.id IS NOT NULL)
         LIMIT 1`,
        [id],
      )).rows[0];
      if (!row || (!row.is_live && row.match_status !== "completed")) {
        throw new DomainError(404, "public_match_scoreboard_not_found");
      }
      const visibilityRules = await getMatchVisibilityRules(client, id);
      const events = row.is_our_team
        ? await client.query<MatchEventRow & { live_substitution_minute: number | null }>(
            `SELECT ${MATCH_EVENT_COLUMNS}, substitution_clock.minute AS live_substitution_minute
             ${MATCH_EVENT_JOINS}
             LEFT JOIN LATERAL (
               SELECT (
                 GREATEST(0::bigint, closed_interval.exited_at_total_ms - COALESCE((
                   SELECT sum(previous_period.elapsed_final_ms)::bigint
                   FROM match_periods previous_period
                   WHERE previous_period.match_id = e.match_id
                     AND previous_period.period_index < e.period
                 ), 0::bigint)) / 60000
               )::integer AS minute
               FROM audit_events a
               JOIN match_participation_intervals closed_interval
                 ON closed_interval.match_id = e.match_id
                AND closed_interval.id::text = a.changes #>> '{closedIntervalId,after}'
               WHERE e.kind = 'substitution' AND e.minute IS NULL
                 AND e.source_kind = 'live_command'
                 AND a.entity_type = 'match_substitution'
                 AND a.entity_id = e.id::text AND a.operation = 'create'
                 AND NOT EXISTS (
                   SELECT 1 FROM match_periods incomplete_period
                   WHERE incomplete_period.match_id = e.match_id
                     AND incomplete_period.period_index < e.period
                     AND incomplete_period.elapsed_final_ms IS NULL
                 )
               LIMIT 1
             ) substitution_clock ON true
             WHERE e.match_id = $1
             ORDER BY e.period, COALESCE(e.minute, substitution_clock.minute), e.created_at, e.id`,
            [id],
          )
        : { rows: [] as MatchEventRow[] };
      const now = toDateTime(row.server_now_utc)!;
      const running = Boolean(row.clock_running && row.session_active && row.running_since_utc);
      const delta = running ? Math.max(0, new Date(now).getTime() - new Date(row.running_since_utc!).getTime()) : 0;
      const rawClock = row.clock_session_id && row.clock_command_id && row.period_index !== null
        && row.elapsed_period_ms !== null && row.elapsed_total_ms !== null && row.clock_revision !== null
        ? {
            sessionId: row.clock_session_id,
            commandId: row.clock_command_id,
            periodIndex: row.period_index,
            elapsedPeriodMs: Number(row.elapsed_period_ms) + delta,
            elapsedTotalMs: Number(row.elapsed_total_ms) + delta,
            running,
            runningSinceUtc: running ? toDateTime(row.running_since_utc) : null,
            serverNowUtc: now,
            revision: Number(row.clock_revision),
          }
        : null;
      const clock = rawClock && !isVisibilityHidden(visibilityRules, "clock")
        ? {
            ...rawClock,
            periodIndex: isVisibilityHidden(visibilityRules, "clock", null, "period_index") ? null : rawClock.periodIndex,
            elapsedPeriodMs: isVisibilityHidden(visibilityRules, "clock", null, "elapsed_period_ms") ? null : rawClock.elapsedPeriodMs,
            elapsedTotalMs: isVisibilityHidden(visibilityRules, "clock", null, "elapsed_total_ms") ? null : rawClock.elapsedTotalMs,
          }
        : null;
      const visibleEvents = events.rows.flatMap((event) => {
        const category = event.kind === "goal"
          ? "goals"
          : event.kind === "substitution" ? "substitutions" : "cards";
        // D6 rules can target either the stable sport subject or the event row.
        // Legacy events have no subject id, so the event id is the only stable
        // key available for event-scoped privacy overrides. For canonical
        // events both ids are checked; this keeps subject-scoped rules working
        // without making the event row a second sport identity.
        const primaryEventSubjectId = event.kind === "goal" ? event.scorer_subject_id : event.subject_id;
        const eventVisibilityIds = [...new Set([
          event.id,
          primaryEventSubjectId,
          event.kind === "goal" ? event.subject_id : null,
        ].filter((value): value is string => value !== null))];
        const hidden = (targetCategory: typeof category, fieldName: string | null = null): boolean =>
          eventVisibilityIds.some((subjectId) => isVisibilityHidden(visibilityRules, targetCategory, subjectId, fieldName));
        if (hidden(category)) return [];
        const dto = matchEventDto(event);
        const personField = event.kind === "goal" ? "scorer" : "person";
        const personHidden = hidden(category, personField)
          || (event.kind === "goal" && dto.scorerSubject !== null
            && isVisibilityHidden(visibilityRules, "goals", dto.scorerSubject.subjectId, personField));
        const assistHidden = event.kind === "goal"
          && (hidden("goals", "assist")
            || isVisibilityHidden(visibilityRules, "goals", dto.assistSubject?.subjectId ?? null, "assist"));
        const outHidden = event.kind === "substitution"
          ? (hidden("substitutions", "out")
            || isVisibilityHidden(visibilityRules, "substitutions", dto.outSubject?.subjectId ?? null, "out"))
          : isVisibilityHidden(visibilityRules, "substitutions", dto.outSubject?.subjectId ?? null);
        const inHidden = event.kind === "substitution"
          ? (hidden("substitutions", "in")
            || isVisibilityHidden(visibilityRules, "substitutions", dto.inSubject?.subjectId ?? null, "in"))
          : isVisibilityHidden(visibilityRules, "substitutions", dto.inSubject?.subjectId ?? null);
        return [{
          ...dto,
          minute: hidden(category, "minute") ? null : dto.minute ?? event.live_substitution_minute ?? null,
          player: personHidden ? null : dto.player,
          assist: assistHidden ? null : dto.assist,
          subject: personHidden ? null : dto.subject,
          scorerSubject: personHidden ? null : dto.scorerSubject,
          assistSubject: assistHidden ? null : dto.assistSubject,
          outSubject: outHidden ? null : dto.outSubject,
          inSubject: inHidden ? null : dto.inSubject,
        }];
      });
      const scoreFieldHidden = (field: string) => isVisibilityHidden(visibilityRules, "result") || isVisibilityHidden(visibilityRules, "result", null, field);
      return {
        matchId: row.match_id,
        status: row.is_live ? "live" : "completed",
        teamScore: scoreFieldHidden("team_score") ? null : row.team_score,
        opponentScore: scoreFieldHidden("opponent_score") ? null : row.opponent_score,
        homeScore: scoreFieldHidden("home_score") ? null : row.home_score,
        awayScore: scoreFieldHidden("away_score") ? null : row.away_score,
        clock,
        events: visibleEvents,
      };
    });
  }

  async getPublicMatches(): Promise<PublicMatchesDto> {
    const publishedTeam = await this.pool.query("SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL");
    if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");
    const result = await this.pool.query<PublicMatchRow>(
      `SELECT ${PUBLIC_MATCH_DETAIL_COLUMNS}, o.name AS opponent_name, o.crest_url AS opponent_crest_url,
              m.venue, c.name AS competition_name
       ${PUBLIC_MATCH_DETAIL_JOINS}
       LEFT JOIN opponents o ON o.id = m.opponent_id
       WHERE m.archived_at IS NULL AND m.published_at IS NOT NULL
       ORDER BY m.scheduled_date NULLS LAST, m.scheduled_time NULLS LAST, m.id`,
    );
    const scheduled: PublicMatchesDto["scheduled"] = [];
    const toBeScheduled: PublicMatchesDto["toBeScheduled"] = [];
    for (const row of result.rows) {
      const dto = publicMatchDto(row);
      if (dto.scheduledDate === null && dto.scheduledAt === null) toBeScheduled.push(dto);
      else scheduled.push(dto);
    }
    return { scheduled, toBeScheduled };
  }

  // --- Voting engine -------------------------------------------------------

  private voteAttempts = new Map<string, number[]>();

  /** Small in-memory guard; the durable rule is one stored vote per poll and voter key. */
  private assertVoteRateLimit(rateKey: string, now: number): void {
    const windowMs = 60_000;
    const limit = 20;
    const recent = (this.voteAttempts.get(rateKey) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= limit) throw new DomainError(429, "poll_rate_limited");
    recent.push(now);
    this.voteAttempts.set(rateKey, recent);
    if (this.voteAttempts.size > 5_000) {
      for (const [key, stamps] of this.voteAttempts) {
        if (stamps.every((at) => now - at >= windowMs)) this.voteAttempts.delete(key);
      }
    }
  }

  /**
   * The public voting surface follows the same publication gate as the rest of
   * the public API: while the team profile is still a draft nothing is exposed
   * and no ballot is accepted. The 404 is indistinguishable from a missing
   * resource, so it leaks nothing about unpublished polls.
   */
  private async assertTeamPublished(queryable: Pool | PoolClient): Promise<void> {
    const published = await queryable.query(
      "SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL",
    );
    if (published.rowCount === 0) throw new DomainError(404, "public_team_not_found");
  }

  /**
   * Row lock on the poll. Lifecycle changes take `FOR UPDATE` so they serialize
   * against each other; vote casting takes `FOR SHARE` so concurrent voters do
   * not queue behind one another but still cannot race a close/announce.
   */
  private async lockPoll(
    client: PoolClient,
    pollId: string,
    mode: "update" | "share" = "update",
  ): Promise<PollRow> {
    const clause = mode === "share" ? "FOR SHARE" : "FOR UPDATE";
    const row = (
      await client.query<PollRow>(`SELECT ${POLL_COLUMNS} FROM polls WHERE id = $1 ${clause}`, [pollId])
    ).rows[0];
    if (!row) throw new DomainError(404, "poll_not_found");
    return row;
  }

  private async readAdminPoll(queryable: Pool | PoolClient, pollId: string): Promise<AdminPollDto> {
    const poll = (
      await queryable.query<PollRow>(`SELECT ${POLL_COLUMNS} FROM polls WHERE id = $1`, [pollId])
    ).rows[0];
    if (!poll) throw new DomainError(404, "poll_not_found");
    const candidates = (
      await queryable.query<PollCandidateRow>(
        `SELECT ${POLL_CANDIDATE_COLUMNS} ${POLL_CANDIDATE_JOINS} ORDER BY c.sort_order, c.id`,
        [pollId],
      )
    ).rows.map(adminCandidateDto);
    const winners = (
      await queryable.query<PollCandidateRow>(
        `SELECT ${POLL_CANDIDATE_COLUMNS}
         FROM poll_winners w
         JOIN poll_candidates c ON c.id = w.candidate_id AND c.poll_id = w.poll_id
         LEFT JOIN players p ON p.id = c.player_id
         LEFT JOIN (
           SELECT candidate_id, sum(votes)::bigint AS vote_count FROM (
             SELECT candidate_id, count(*)::bigint AS votes FROM poll_votes WHERE poll_id = $1 GROUP BY candidate_id
             UNION ALL
             SELECT candidate_id, vote_count AS votes FROM poll_vote_aggregates WHERE poll_id = $1
           ) totals GROUP BY candidate_id
         ) v ON v.candidate_id = c.id
         WHERE w.poll_id = $1
         ORDER BY c.sort_order, c.id`,
        [pollId],
      )
    ).rows.map((row) => ({
      candidateId: row.id,
      playerId: row.player_id,
      displayName: row.display_name,
      voteCount: Number(row.vote_count),
    }));
    return adminPollDto(poll, candidates, winners);
  }

  async createPoll(input: PollCreateRequest, actor: AdminActor): Promise<PollDto> {
    const normalized = validatePollCreateRequest(input);
    return inTransaction(this.pool, async (client) => {
      const id = randomUUID();
      const row = (
        await client.query<PollRow>(
          `INSERT INTO polls
            (id, kind, title, description, vote_mode, match_id, period_start, period_end, cover_image_url, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING ${POLL_COLUMNS}`,
          [
            id,
            normalized.kind,
            normalized.title,
            normalized.description,
            normalized.voteMode,
            normalized.matchId,
            normalized.periodStart,
            normalized.periodEnd,
            normalized.coverImageUrl,
            actor.subject,
          ],
        )
      ).rows[0];
      if (!row) throw new Error("Poll insert returned no row");
      await appendAudit(client, actor, "poll", id, "poll_create", {
        kind: { before: null, after: normalized.kind },
        title: { before: null, after: normalized.title },
        voteMode: { before: null, after: normalized.voteMode },
        matchId: { before: null, after: normalized.matchId },
        periodStart: { before: null, after: normalized.periodStart },
        periodEnd: { before: null, after: normalized.periodEnd },
      });
      return pollDto(row);
    });
  }

  async listAdminPolls(): Promise<PollDto[]> {
    const rows = (
      await this.pool.query<PollRow>(`SELECT ${POLL_COLUMNS} FROM polls ORDER BY created_at DESC, id`)
    ).rows;
    return rows.map(pollDto);
  }

  async getAdminPoll(pollId: string): Promise<AdminPollDto> {
    return this.readAdminPoll(this.pool, pollId);
  }

  async listEligiblePollCandidates(
    pollId: string,
  ): Promise<{ pollId: string; candidates: { playerId: string; displayName: string }[] }> {
    return inTransaction(this.pool, async (client) => {
      const poll = (
        await client.query<PollRow>(`SELECT ${POLL_COLUMNS} FROM polls WHERE id = $1`, [pollId])
      ).rows[0];
      if (!poll) throw new DomainError(404, "poll_not_found");

      let candidates: { playerId: string; displayName: string }[];
      if (poll.kind === "generic") {
        const players = await client.query<{ id: string; display_name: string }>(
          `SELECT id, display_name FROM players ORDER BY lower(display_name), display_name, id`,
        );
        candidates = players.rows.map((player) => ({ playerId: player.id, displayName: player.display_name }));
      } else {
        const suggestions = await eligiblePollCandidateIds(client, poll);
        const eligibleIds = suggestions.playerIds;
        if (eligibleIds.size === 0) candidates = [];
        else {
          const players = await client.query<{ id: string; display_name: string }>(
            `SELECT id, display_name FROM players
             WHERE id = ANY($1::uuid[])
             ORDER BY lower(display_name), display_name, id`,
            [[...eligibleIds]],
          );
          candidates = players.rows.map((player) => ({ playerId: player.id, displayName: player.display_name }));
        }
      }
      return { pollId, candidates };
    });
  }

  async replacePollCandidates(
    pollId: string,
    options: readonly PollOptionInput[],
    actor: AdminActor,
  ): Promise<AdminPollDto> {
    const normalized = validatePollOptions(options);
    const ids = normalized.flatMap(({ playerId }) => playerId === null ? [] : [playerId]);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "draft" || poll.candidates_frozen_at !== null) {
        throw new DomainError(409, "poll_candidates_frozen");
      }
      const found = await client.query<{ id: string }>(
        "SELECT id FROM players WHERE id = ANY($1::uuid[])",
        [ids],
      );
      if (found.rowCount !== ids.length) throw new DomainError(404, "poll_candidate_player_not_found");

      const previousOptions = (await client.query<{
        player_id: string | null;
        option_label: string | null;
      }>(
        `SELECT player_id, option_label
         FROM poll_candidates
         WHERE poll_id = $1
         ORDER BY sort_order, id`,
        [pollId],
      )).rows.map(({ player_id, option_label }) => ({
        playerId: player_id,
        label: option_label,
      }));
      const previousReplacement = await client.query<{ has_previous_replacement: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM audit_events
           WHERE entity_type = 'poll' AND entity_id = $1 AND operation = 'poll_candidates_replace'
         ) AS has_previous_replacement`,
        [pollId],
      );

      const removedCandidatePhotos = await client.query<{
        resource_id: string;
        content_type: string;
        byte_size: number;
        sha256: string;
      }>(
        `DELETE FROM current_media_photos m
         USING poll_candidates c
         WHERE m.resource_type = 'poll_candidate'
           AND m.resource_id = c.id
           AND c.poll_id = $1
         RETURNING m.resource_id, m.content_type, m.byte_size, m.sha256`,
        [pollId],
      );
      if ((removedCandidatePhotos.rowCount ?? 0) > 0) {
        await appendAudit(client, actor, "poll", pollId, "poll_candidate_photos_removed", {
          photos: {
            before: removedCandidatePhotos.rows.map((photo) => ({
              candidateId: photo.resource_id,
              contentType: photo.content_type,
              byteSize: photo.byte_size,
              sha256: photo.sha256.trim(),
            })),
            after: null,
          },
        });
      }
      await client.query("DELETE FROM poll_candidates WHERE poll_id = $1", [pollId]);
      for (const [index, option] of normalized.entries()) {
        await client.query(
          "INSERT INTO poll_candidates (id, poll_id, player_id, sort_order, option_label) VALUES ($1, $2, $3, $4, $5)",
          [randomUUID(), pollId, option.playerId, index, option.label],
        );
      }
      await appendAudit(client, actor, "poll", pollId, "poll_candidates_replace", {
        options: {
          before: previousReplacement.rows[0]?.has_previous_replacement ? previousOptions : null,
          after: normalized,
        },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async correctPollOptionText(pollId: string, candidateId: string, text: string, actor: AdminActor): Promise<AdminPollDto> {
    const label = text.trim().normalize("NFC");
    if (!label) throw new DomainError(400, "poll_candidate_text_required");
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.candidates_frozen_at === null) throw new DomainError(409, "poll_candidates_not_frozen");
      const candidate = (await client.query<{ option_label: string | null; display_name: string | null }>(
        `SELECT c.option_label, p.display_name
         FROM poll_candidates c LEFT JOIN players p ON p.id = c.player_id
         WHERE c.poll_id = $1 AND c.id = $2`,
        [pollId, candidateId],
      )).rows[0];
      if (!candidate) throw new DomainError(404, "poll_candidate_not_found");
      const before = candidate.option_label ?? candidate.display_name;
      if (before !== label) {
        await client.query("UPDATE poll_candidates SET option_label = $3 WHERE poll_id = $1 AND id = $2", [pollId, candidateId, label]);
        await appendAudit(client, actor, "poll", pollId, "poll_candidate_formal_correction", {
          candidateId: { before: candidateId, after: candidateId },
          text: { before, after: label },
        });
      }
      return this.readAdminPoll(client, pollId);
    });
  }

  async openPoll(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> {
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "draft") throw new DomainError(409, "poll_status_conflict");
      const count = (
        await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM poll_candidates WHERE poll_id = $1",
          [pollId],
        )
      ).rows[0]?.count ?? 0;
      if (count < MIN_CANDIDATES_TO_OPEN) throw new DomainError(409, "poll_candidates_insufficient");
      if (count > MAX_CANDIDATES_PER_POLL) throw new DomainError(400, "poll_candidates_count_invalid");
      await client.query(
        `UPDATE poll_candidates c
         SET option_label = p.display_name
         FROM players p
         WHERE c.poll_id = $1 AND p.id = c.player_id AND c.option_label IS NULL`,
        [pollId],
      );
      const now = new Date();
      const closesAt = validateOpenRequest(input, now);
      await client.query(
        `UPDATE polls
         SET status = 'open', opens_at = $2, scheduled_opens_at = NULL, closes_at = $3,
             candidates_frozen_at = $2, updated_at = $2
         WHERE id = $1`,
        [pollId, now.toISOString(), closesAt],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_open", {
        closesAt: { before: null, after: closesAt },
        candidateCount: { before: null, after: count },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async schedulePoll(pollId: string, opensAt: string | null, closesAt: string | null, actor: AdminActor): Promise<AdminPollDto> {
    const opening = opensAt === null ? null : new Date(opensAt);
    if (opening !== null && (Number.isNaN(opening.getTime()) || opening.getTime() <= Date.now())) {
      throw new DomainError(400, "poll_opens_at_invalid");
    }
    const closing = closesAt === null ? null : new Date(closesAt);
    if (closing !== null && (Number.isNaN(closing.getTime()) || closing.getTime() <= (opening?.getTime() ?? Date.now()))) {
      throw new DomainError(400, "poll_closes_at_invalid");
    }
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "draft" || poll.candidates_frozen_at !== null) throw new DomainError(409, "poll_status_conflict");
      await client.query("UPDATE polls SET scheduled_opens_at = $2, closes_at = $3, updated_at = now() WHERE id = $1",
        [pollId, opening?.toISOString() ?? null, closing?.toISOString() ?? null]);
      await appendAudit(client, actor, "poll", pollId, "poll_schedule", {
        opensAt: { before: poll.scheduled_opens_at, after: opening?.toISOString() ?? null },
        closesAt: { before: poll.closes_at, after: closing?.toISOString() ?? null },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async processScheduledPolls(): Promise<void> {
    await inTransaction(this.pool, (client) => retainClosedPollBallots(client));
    const due = await this.pool.query<{ id: string }>(
      `SELECT id FROM polls WHERE (status = 'draft' AND scheduled_opens_at <= now())
       OR (status = 'open' AND closes_at <= now()) ORDER BY id`,
    );
    for (const { id } of due.rows) {
      await inTransaction(this.pool, async (client) => {
        const poll = await this.lockPoll(client, id);
        if (poll.status === "draft" && poll.scheduled_opens_at !== null && new Date(poll.scheduled_opens_at).getTime() <= Date.now()) {
          const count = (await client.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM poll_candidates WHERE poll_id = $1", [id],
          )).rows[0]?.count ?? 0;
          if (count < MIN_CANDIDATES_TO_OPEN || count > MAX_CANDIDATES_PER_POLL ||
              (poll.closes_at !== null && new Date(poll.closes_at).getTime() <= Date.now())) {
            await client.query("UPDATE polls SET scheduled_opens_at = NULL, updated_at = now() WHERE id = $1", [id]);
            await appendAudit(client, { subject: "system" }, "poll", id, "poll_scheduled_open_failed", {
              candidateCount: { before: null, after: count },
            });
            return;
          }
          await client.query(`UPDATE poll_candidates c SET option_label = p.display_name FROM players p
            WHERE c.poll_id = $1 AND p.id = c.player_id AND c.option_label IS NULL`, [id]);
          await client.query(`UPDATE polls SET status = 'open', opens_at = now(), candidates_frozen_at = now(),
            scheduled_opens_at = NULL, updated_at = now() WHERE id = $1`, [id]);
          await appendAudit(client, { subject: "system" }, "poll", id, "poll_scheduled_open", {
            candidateCount: { before: null, after: count },
          });
        } else if (poll.status === "open" && poll.closes_at !== null && new Date(poll.closes_at).getTime() <= Date.now()) {
          await client.query("UPDATE polls SET status = 'closed', closed_at = closes_at, updated_at = now() WHERE id = $1", [id]);
          await appendAudit(client, { subject: "system" }, "poll", id, "poll_auto_close", {
            status: { before: "open", after: "closed" },
          });
        }
      });
    }
  }

  async reopenPoll(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> {
    await this.autoCloseElapsedPoll(pollId, actor);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "closed" || poll.announced_at !== null) {
        throw new DomainError(409, "poll_cannot_reopen");
      }
      const now = new Date();
      const closesAt = validateOpenRequest(input, now);
      await client.query(
        "UPDATE polls SET status = 'open', closes_at = $2, closed_at = NULL, updated_at = now() WHERE id = $1",
        [pollId, closesAt],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_reopen", {
        status: { before: "closed", after: "open" },
        closesAt: { before: poll.closes_at, after: closesAt },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async reschedulePollClose(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> {
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (!isVoteWindowOpen(poll.status, poll.closes_at, new Date())) {
        throw new DomainError(409, "poll_not_open");
      }
      const closesAt = validateOpenRequest(input, new Date());
      await client.query("UPDATE polls SET closes_at = $2, updated_at = now() WHERE id = $1", [pollId, closesAt]);
      await appendAudit(client, actor, "poll", pollId, "poll_reschedule_close", {
        closesAt: { before: poll.closes_at, after: closesAt },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async closePoll(pollId: string, actor: AdminActor): Promise<AdminPollDto> {
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "open") throw new DomainError(409, "poll_status_conflict");
      await client.query(
        "UPDATE polls SET status = 'closed', closed_at = LEAST(COALESCE(closes_at, now()), now()), updated_at = now() WHERE id = $1",
        [pollId],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_close", {
        from: { before: "open", after: "closed" },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  /**
   * Closes a poll whose voting window already elapsed.
   *
   * Runs in its own short transaction, committed before the caller validates
   * anything else: announcing an elapsed poll is a mutation, so the transition
   * must survive a rejected winner designation (an invalid or zero-vote winner
   * makes `announcePoll` answer 409, and that must not erase the close). A
   * zero-vote poll can separately publish its full results without a winner.
   *
   * The conditional UPDATE is the serialization point. It only fires while the
   * poll is still `open` with an elapsed `closes_at`, so concurrent callers (two
   * announces, or an announce racing a manual close) have exactly one winner and
   * only that one writes the audit row. Repeated calls are no-ops: retrying an
   * announcement never duplicates the audit trail.
   */
  private async autoCloseElapsedPoll(pollId: string, actor: AdminActor): Promise<boolean> {
    return inTransaction(this.pool, async (client) => {
      const closed = await client.query<{ id: string }>(
        `UPDATE polls
         SET status = 'closed', closed_at = COALESCE(closes_at, now()), updated_at = now()
         WHERE id = $1 AND status = 'open' AND closes_at IS NOT NULL AND closes_at <= now()
         RETURNING id`,
        [pollId],
      );
      if (closed.rowCount === 0) return false;
      await appendAudit(client, actor, "poll", pollId, "poll_auto_close", {
        from: { before: "open", after: "closed" },
        trigger: { before: null, after: "closes_at_elapsed" },
      });
      return true;
    });
  }

  private async capturePollRecognitionScope(client: PoolClient, poll: PollRow): Promise<void> {
    if (poll.kind === "generic" || poll.announced_at !== null) return;
    const scope = poll.kind === "potm"
      ? { matchIds: poll.match_id ? [poll.match_id] : [] }
      : await capturePeriodMatches(client, poll.period_start!, poll.period_end!);
    await client.query(
      "UPDATE polls SET recognition_match_ids = $2 WHERE id = $1",
      [poll.id, scope.matchIds],
    );
  }

  async announcePoll(
    pollId: string,
    input: PollAnnounceRequest,
    actor: AdminActor,
  ): Promise<AdminPollDto> {
    // Record the elapsed-window transition first, on its own transaction, so a
    // failed validation below cannot roll it back. Plain reads never write.
    await this.autoCloseElapsedPoll(pollId, actor);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "closed" || poll.announced_at !== null) throw new DomainError(409, "poll_status_conflict");
      const candidateIds = new Set(
        (
          await client.query<{ id: string }>("SELECT id FROM poll_candidates WHERE poll_id = $1", [pollId])
        ).rows.map((row) => row.id),
      );
      const winners = assertAnnounceRequest(input.winnerCandidateIds, candidateIds);
      // Winner(s) must come from the leading tally. A zero-vote poll has no
      // winner; publishing its full zero-count results uses setPollVisibility.
      const tally = (
        await client.query<{ candidate_id: string; votes: number; player_id: string | null }>(
          `SELECT c.id AS candidate_id, c.player_id, COALESCE(v.vote_count, 0)::int AS votes
           FROM poll_candidates c
           LEFT JOIN (
             SELECT candidate_id, sum(votes)::bigint AS vote_count FROM (
             SELECT candidate_id, count(*)::bigint AS votes FROM poll_votes WHERE poll_id = $1 GROUP BY candidate_id
             UNION ALL
             SELECT candidate_id, vote_count AS votes FROM poll_vote_aggregates WHERE poll_id = $1
           ) totals GROUP BY candidate_id
           ) v ON v.candidate_id = c.id
           WHERE c.poll_id = $1`,
          [pollId],
        )
      ).rows.map((row) => ({ candidateId: row.candidate_id, votes: row.votes, playerId: row.player_id }));
      assertAnnouncementPolicy(tally.map(({ candidateId, votes, playerId }) => ({
        candidateId,
        votes,
        awardable: poll.kind === "generic" || playerId !== null,
      })), winners);
      for (const candidateId of winners) {
        await client.query(
          "INSERT INTO poll_winners (poll_id, candidate_id) VALUES ($1, $2)",
          [pollId, candidateId],
        );
      }
      await this.capturePollRecognitionScope(client, poll);
      await client.query(
        "UPDATE polls SET status = 'announced', announced_at = now(), result_visibility = 'full', updated_at = now() WHERE id = $1",
        [pollId],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_announce", {
        winnerCandidateIds: { before: null, after: winners },
        tally: { before: null, after: tally },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async setPollVisibility(pollId: string, visibility: "hidden" | "full" | "winners", actor: AdminActor): Promise<AdminPollDto> {
    await this.autoCloseElapsedPoll(pollId, actor);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "closed" && poll.status !== "announced") throw new DomainError(409, "poll_status_conflict");
      const winnerCount = (await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM poll_winners WHERE poll_id = $1", [pollId],
      )).rows[0]?.count ?? 0;
      if (visibility === "winners" && winnerCount === 0) throw new DomainError(409, "poll_winner_required");
      if (visibility !== "hidden") await this.capturePollRecognitionScope(client, poll);
      await client.query(
        `UPDATE polls SET result_visibility = $2,
         status = CASE WHEN $2 <> 'hidden' THEN 'announced' ELSE status END,
         announced_at = CASE WHEN $2 <> 'hidden' THEN COALESCE(announced_at, now()) ELSE announced_at END,
         updated_at = now() WHERE id = $1`, [pollId, visibility],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_visibility", {
        visibility: { before: poll.result_visibility, after: visibility },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async correctPollWinners(pollId: string, winnerIds: string[], reason: string, actor: AdminActor): Promise<AdminPollDto> {
    const explanation = reason.trim();
    if (!explanation) throw new DomainError(400, "poll_correction_reason_required");
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "closed" && poll.status !== "announced") throw new DomainError(409, "poll_status_conflict");
      const tally = (await client.query<{ candidate_id: string; player_id: string | null; votes: number }>(
        `SELECT c.id AS candidate_id, c.player_id, COALESCE(v.vote_count, 0)::int AS votes
         FROM poll_candidates c LEFT JOIN (
           SELECT candidate_id, sum(votes)::bigint AS vote_count FROM (
             SELECT candidate_id, count(*)::bigint AS votes FROM poll_votes WHERE poll_id = $1 GROUP BY candidate_id
             UNION ALL
             SELECT candidate_id, vote_count AS votes FROM poll_vote_aggregates WHERE poll_id = $1
           ) totals GROUP BY candidate_id
         ) v ON v.candidate_id = c.id WHERE c.poll_id = $1`, [pollId],
      )).rows;
      assertAnnounceRequest(winnerIds, new Set(tally.map((row) => row.candidate_id)));
      assertAnnouncementPolicy(tally.map((row) => ({
        candidateId: row.candidate_id, votes: row.votes, awardable: poll.kind === "generic" || row.player_id !== null,
      })), winnerIds);
      const old = (await client.query<{ candidate_id: string }>("SELECT candidate_id FROM poll_winners WHERE poll_id = $1 ORDER BY candidate_id", [pollId])).rows.map((row) => row.candidate_id);
      await client.query("DELETE FROM poll_winners WHERE poll_id = $1", [pollId]);
      for (const id of winnerIds) await client.query("INSERT INTO poll_winners (poll_id, candidate_id) VALUES ($1, $2)", [pollId, id]);
      await appendAudit(client, actor, "poll", pollId, "poll_winners_correct", {
        winnerCandidateIds: { before: old, after: winnerIds },
      }, explanation);
      return this.readAdminPoll(client, pollId);
    });
  }

  async cancelPoll(pollId: string, input: PollCancelRequest, actor: AdminActor): Promise<AdminPollDto> {
    const reason = validateCancelReason(input);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status === "announced" || poll.status === "cancelled" || poll.announced_at !== null) {
        throw new DomainError(409, "poll_cannot_cancel");
      }
      await client.query(
        "UPDATE polls SET status = 'cancelled', closed_at = COALESCE(closed_at, LEAST(COALESCE(closes_at, now()), now())), scheduled_opens_at = NULL, updated_at = now() WHERE id = $1",
        [pollId],
      );
      await appendAudit(
        client,
        actor,
        "poll",
        pollId,
        "poll_cancel",
        { from: { before: poll.status, after: "cancelled" } },
        reason,
      );
      return this.readAdminPoll(client, pollId);
    });
  }

  async listPublicPolls(): Promise<PublicPollsDto> {
    await this.assertTeamPublished(this.pool);
    const rows = (
      await this.pool.query<PollRow>(
        `SELECT ${POLL_COLUMNS}
         FROM polls
         WHERE status IN ('open', 'closed', 'announced')
         ORDER BY CASE
                    WHEN status = 'announced' THEN 2
                    WHEN status = 'open' AND (closes_at IS NULL OR closes_at > now()) THEN 0
                    ELSE 1
                  END,
                  COALESCE(announced_at, opens_at, created_at) DESC,
                  created_at DESC,
                  id`,
      )
    ).rows;
    const now = new Date();
    return rows.map((row) => publicSummaryDto(row, now));
  }

  async getPublicPoll(pollId: string, cookieHeader: string | undefined) {
    await this.assertTeamPublished(this.pool);
    const now = new Date();
    const poll = (
      await this.pool.query<PollRow & { voter_cookie_key: Buffer }>(
        `SELECT ${POLL_COLUMNS}, voter_cookie_key FROM polls WHERE id = $1`,
        [pollId],
      )
    ).rows[0];
    if (!poll || poll.status === "draft" || poll.status === "cancelled") {
      throw new DomainError(404, "public_poll_not_found");
    }
    const candidates = (
      await this.pool.query<PollCandidateRow>(
        `SELECT ${POLL_CANDIDATE_COLUMNS} ${POLL_CANDIDATE_JOINS} ORDER BY c.sort_order, c.id`,
        [pollId],
      )
    ).rows;
    const winners =
      poll.status === "announced" && poll.result_visibility !== "hidden"
        ? (
            await this.pool.query<PollCandidateRow>(
              `SELECT ${POLL_CANDIDATE_COLUMNS}
               FROM poll_winners w
               JOIN poll_candidates c ON c.id = w.candidate_id AND c.poll_id = w.poll_id
               LEFT JOIN players p ON p.id = c.player_id
               LEFT JOIN (
                 SELECT candidate_id, sum(votes)::bigint AS vote_count FROM (
             SELECT candidate_id, count(*)::bigint AS votes FROM poll_votes WHERE poll_id = $1 GROUP BY candidate_id
             UNION ALL
             SELECT candidate_id, vote_count AS votes FROM poll_vote_aggregates WHERE poll_id = $1
           ) totals GROUP BY candidate_id
               ) v ON v.candidate_id = c.id
               WHERE w.poll_id = $1
               ORDER BY c.sort_order, c.id`,
              [pollId],
            )
          ).rows
        : [];
    const detail = publicPollDto(poll, candidates, winners, now);
    const existingToken = readVoterToken(cookieHeader, poll.id, poll.voter_cookie_key);
    const token = existingToken?.token
      ?? (detail.status === "open" ? issueVoterToken(poll.id, poll.voter_cookie_key) : null);
    return {
      detail,
      token,
      closeTime: poll.closed_at ?? poll.closes_at,
      now,
    };
  }

  async castVote(
    pollId: string,
    input: PollVoteRequest,
    cookieHeader: string | undefined,
    rateKey: string,
  ): Promise<PollVoteResponse> {
    this.assertVoteRateLimit(rateKey, Date.now());
    return inTransaction(this.pool, async (client) => {
      await this.assertTeamPublished(client);
      const poll = await this.lockPoll(client, pollId, "share");
      if (!isVoteWindowOpen(poll.status, poll.closes_at, new Date())) {
        throw new DomainError(409, "poll_not_open");
      }
      const { rows: [voterCookie] } = await client.query<{ voter_cookie_key: Buffer }>(
        "SELECT voter_cookie_key FROM polls WHERE id = $1",
        [poll.id],
      );
      if (!voterCookie) throw new Error("Missing voter cookie key for locked poll");
      const voter = readVoterToken(cookieHeader, poll.id, voterCookie.voter_cookie_key);
      if (!voter) throw new DomainError(400, "poll_voter_cookie_required");
      const candidate = await client.query(
        "SELECT 1 FROM poll_candidates WHERE id = $1 AND poll_id = $2",
        [input.candidateId, pollId],
      );
      if (candidate.rowCount === 0) throw new DomainError(404, "poll_candidate_not_found");
      const ballot = await client.query(
        `INSERT INTO poll_votes (id, poll_id, candidate_id, voter_key_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT ON CONSTRAINT poll_votes_one_per_voter DO NOTHING`,
        [randomUUID(), poll.id, input.candidateId, hashVoterKey(voter.voterId)],
      );
      if (ballot.rowCount === 0) throw new DomainError(409, "poll_already_voted");
      return { status: "recorded" as const };
    });
  }
}
