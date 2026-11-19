import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  AdminMatchesQuery,
  AdminRosterMembershipsQuery,
  CompetitionCreateRequest,
  CompetitionDto,
  MatchCreateRequest,
  MatchDto,
  MatchEventCreateRequest,
  MatchEventDto,
  LiveMatchState,
  LiveMatchScore,
  LiveMatchScoreAck,
  LiveMatchScoreCommand,
  LiveMatchClock,
  LiveMatchClockAck,
  LiveMatchClockCommand,
  MatchEventKind,
  MatchEventSide,
  MatchResultDto,
  MatchResultUpsertRequest,
  MatchSchedulePatchRequest,
  AdminPollDto,
  AdminPollVotesDto,
  PollAnnounceRequest,
  PollCancelRequest,
  PollCreateRequest,
  PollDto,
  PollOpenRequest,
  PollVoteRequest,
  PollVoteResponse,
  PublicPollDto,
  PublicPollsDto,
  MatchStatus,
  PublicMatchScoreboardDto,
  OpponentCreateRequest,
  OpponentDto,
  PlayerCreateRequest,
  PlayerDto,
  PublicMatchDto,
  PublicMatchesDto,
  PublicRosterDto,
  PublicTeamDto,
  RosterMembershipCreateRequest,
  RosterMembershipDto,
  RosterMembershipEndRequest,
  SeasonCreateRequest,
  SeasonDto,
  TeamConfigurationRequest,
  AdminTeamDto,
} from "@myteam/contracts";
import { DomainError, isPostgresErrorCode } from "./errors.js";
import { validateMatchEventIdentity } from "../domain/match-event-identity.js";
import {
  isRosterMembershipPeriodOrdered,
  isRosterMembershipWithinSeason,
  isValidCalendarDate,
} from "../domain/roster-membership-validation.js";
import { eligiblePollCandidateIds } from "./poll-eligibility.js";
import { lockMatchIdentityCandidate } from "./match-identity-lock.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import {
  MIN_CANDIDATES_TO_OPEN,
  adminCandidateDto,
  adminPollDto,
  adminVoteDto,
  assertAnnouncementPolicy,
  assertAnnounceRequest,
  assertUniqueCandidateIds,
  isVoteWindowOpen,
  pollDto,
  publicPollDto,
  publicSummaryDto,
  validateCancelReason,
  validateOpenRequest,
  validatePollCreateRequest,
  validateVoterName,
  type CandidateRowLike,
  type VoteRowLike,
} from "./polls.js";

export interface AdminActor {
  subject: string;
}

interface SeasonRow extends QueryResultRow {
  id: string;
  label: string;
  starts_on: string;
  ends_on: string;
}

interface TeamRow extends QueryResultRow {
  id: number;
  name: string | null;
  crest_url: string | null;
  current_season_id: string | null;
  published_at: Date | string | null;
}

interface PlayerRow extends QueryResultRow {
  id: string;
  display_name: string;
}

interface MembershipRow extends QueryResultRow {
  id: string;
  player_id: string;
  season_id: string;
  jersey_number: number | null;
  active_from: string;
  active_until: string | null;
}

interface OpponentRow extends QueryResultRow {
  id: string;
  name: string;
}

interface CompetitionRow extends QueryResultRow {
  id: string;
  name: string;
  category: CompetitionDto["category"];
  is_official: boolean;
}

interface MatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  opponent_id: string;
  competition_id: string | null;
  is_official: boolean;
  scheduled_at: Date | string | null;
  status: MatchStatus;
  published_at: Date | string | null;
}

interface LiveSessionSnapshotRow extends QueryResultRow {
  id: string;
  match_id: string;
  client_id: string;
  state: "active" | "terminated";
  started_at: Date | string;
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
  team_score: number;
  opponent_score: number;
  recorded_at: Date | string;
  updated_at: Date | string;
}

interface MatchEventRow extends QueryResultRow {
  id: string;
  match_id: string;
  kind: MatchEventKind;
  team_side: MatchEventSide;
  period: 1 | 2;
  minute: number;
  player_id: string | null;
  player_name: string | null;
  assist_player_id: string | null;
  assist_player_name: string | null;
  client_event_id: string | null;
  created_at: Date | string;
}

interface PublicMatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  opponent_id: string;
  competition_id: string | null;
  opponent_name: string;
  opponent_crest_url: string | null;
  venue: string | null;
  competition_name: string | null;
  is_official: boolean;
  scheduled_at: Date | string | null;
  status: MatchStatus;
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

function validateMatchSchedule(scheduledAt: string | null, status: MatchStatus): void {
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
  playerId: string | null;
  assistPlayerId: string | null;
}

/**
 * Applies the slice's identity rules before any persistence occurs.
 * Opponent events intentionally carry no our-player identity.
 */
export function validateMatchEventCreateInput(input: MatchEventCreateRequest): ValidatedMatchEventInput {
  const result = validateMatchEventIdentity(input);
  if (!result.valid) throw new DomainError(400, result.code);
  return { playerId: result.playerId, assistPlayerId: result.assistPlayerId };
}

function validateMembershipWithinSeason(
  activeFrom: string,
  activeUntil: string | null,
  seasonStartsOn: string,
  seasonEndsOn: string,
): void {
  if (!isRosterMembershipWithinSeason(activeFrom, activeUntil, seasonStartsOn, seasonEndsOn)) {
    throw new DomainError(400, "roster_membership_outside_season");
  }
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

export async function appendAudit(
  client: PoolClient,
  actor: AdminActor,
  entityType: string,
  entityId: string,
  operation: string,
  changes: AuditChanges,
  reason: string | null = null,
): Promise<void> {
  if (Object.keys(changes).length === 0) return;
  // clock_timestamp() instead of the column's now() default: several audit rows
  // can be written inside one transaction (e.g. auto-close then announce) and
  // now() would give them the same value, leaving their order undetermined.
  await client.query(
    `INSERT INTO audit_events
      (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes, recorded_at)
     VALUES ($1, $2, $3, $4, 'admin_entry', $5, $6, $7::jsonb, clock_timestamp())`,
    [randomUUID(), entityType, entityId, operation, actor.subject, reason, JSON.stringify(changes)],
  );
}

function seasonDto(row: SeasonRow): SeasonDto {
  return { id: row.id, label: row.label, startsOn: row.starts_on, endsOn: row.ends_on };
}

function adminTeamDto(row: TeamRow): AdminTeamDto {
  return {
    id: 1,
    name: row.name,
    crestUrl: row.crest_url,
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
  };
}

function publicMatchDto(row: PublicMatchRow): PublicMatchDto {
  return {
    id: row.id,
    seasonId: row.season_id,
    opponentId: row.opponent_id,
    competitionId: row.competition_id,
    opponentName: row.opponent_name,
    ...(row.opponent_crest_url ? { crestUrl: row.opponent_crest_url } : {}),
    ...(row.venue ? { venue: row.venue } : {}),
    competitionName: row.competition_name,
    isOfficial: row.is_official,
    scheduledAt: toDateTime(row.scheduled_at),
    status: row.status,
  };
}

function matchDto(row: MatchRow): MatchDto {
  return {
    id: row.id,
    seasonId: row.season_id,
    opponentId: row.opponent_id,
    competitionId: row.competition_id,
    isOfficial: row.is_official,
    scheduledAt: toDateTime(row.scheduled_at),
    status: row.status,
    publishedAt: toDateTime(row.published_at),
  };
}

function matchResultDto(row: MatchResultRow): MatchResultDto {
  const recordedAt = toDateTime(row.recorded_at);
  const updatedAt = toDateTime(row.updated_at);
  if (recordedAt === null || updatedAt === null) throw new Error("Match result timestamps missing");
  return {
    matchId: row.match_id,
    teamScore: row.team_score,
    opponentScore: row.opponent_score,
    recordedAt,
    updatedAt,
  };
}

function liveMatchScore(row: LiveScoreRow, matchStatus: MatchStatus): LiveMatchScore {
  const provenance = row.source_kind === "admin_entry"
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

function sameMatchEventPayload(
  existing: MatchEventRow,
  input: MatchEventCreateRequest,
  playerId: string | null,
  assistPlayerId: string | null,
): boolean {
  return existing.kind === input.kind
    && existing.team_side === input.side
    && existing.period === input.period
    && existing.minute === input.minute
    && existing.player_id === playerId
    && existing.assist_player_id === assistPlayerId;
}

function matchEventDto(row: MatchEventRow): MatchEventDto {
  return {
    id: row.id,
    matchId: row.match_id,
    kind: row.kind,
    side: row.team_side,
    period: row.period,
    minute: row.minute,
    player: row.player_id !== null && row.player_name !== null
      ? { id: row.player_id, displayName: row.player_name }
      : null,
    assist: row.assist_player_id !== null && row.assist_player_name !== null
      ? { id: row.assist_player_id, displayName: row.assist_player_name }
      : null,
  };
}

const MATCH_EVENT_COLUMNS = `e.id, e.match_id, e.kind, e.team_side, e.period, e.minute,
  e.player_id, p.display_name AS player_name,
  e.assist_player_id, a.display_name AS assist_player_name,
  e.client_event_id, e.created_at`;
const MATCH_EVENT_JOINS = `FROM match_events e
  LEFT JOIN players p ON p.id = e.player_id
  LEFT JOIN players a ON a.id = e.assist_player_id`;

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
  closes_at: Date | string | null;
  candidates_frozen_at: Date | string | null;
  closed_at: Date | string | null;
  announced_at: Date | string | null;
  cover_image_url: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PollCandidateRow extends QueryResultRow, CandidateRowLike {}

interface PollVoteRow extends QueryResultRow, VoteRowLike {}

const POLL_COLUMNS = `id, kind, title, description, status, vote_mode, match_id, period_start, period_end,
  opens_at, closes_at, candidates_frozen_at, closed_at, announced_at, cover_image_url, created_at, updated_at`;

const POLL_CANDIDATE_COLUMNS = `c.id, c.player_id, p.display_name, c.sort_order,
  COALESCE(v.vote_count, 0)::int AS vote_count`;

const POLL_CANDIDATE_JOINS = `FROM poll_candidates c
  JOIN players p ON p.id = c.player_id
  LEFT JOIN (
    SELECT candidate_id, count(*) AS vote_count
    FROM poll_votes
    WHERE poll_id = $1
    GROUP BY candidate_id
  ) v ON v.candidate_id = c.id
  WHERE c.poll_id = $1`;

export class PlatformService {
  constructor(private readonly pool: Pool) {}

  async listAdminSeasons(): Promise<SeasonDto[]> {
    const result = await this.pool.query<SeasonRow>(
      `SELECT id, label, starts_on::text, ends_on::text
       FROM seasons
       ORDER BY starts_on DESC, ends_on DESC, lower(label), label, id`,
    );
    return result.rows.map(seasonDto);
  }

  async listAdminPlayers(): Promise<PlayerDto[]> {
    const result = await this.pool.query<PlayerRow>(
      `SELECT id, display_name
       FROM players
       ORDER BY lower(display_name), display_name, id`,
    );
    return result.rows.map((row) => ({ id: row.id, displayName: row.display_name }));
  }

  async listAdminRosterMemberships(query: AdminRosterMembershipsQuery): Promise<RosterMembershipDto[]> {
    const result = await this.pool.query<MembershipRow>(
      `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text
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
      `SELECT id, name
       FROM opponents
       ORDER BY lower(name), name, id`,
    );
    return result.rows.map((row) => ({ id: row.id, name: row.name }));
  }

  async listAdminCompetitions(): Promise<CompetitionDto[]> {
    const result = await this.pool.query<CompetitionRow>(
      `SELECT id, name, category, is_official
       FROM competitions
       ORDER BY lower(name), name, category, id`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      category: row.category,
      isOfficial: row.is_official,
    }));
  }

  async listAdminMatches(query: AdminMatchesQuery): Promise<MatchDto[]> {
    const result = await this.pool.query<MatchRow>(
      `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
       FROM matches
       WHERE ($1::uuid IS NULL OR season_id = $1::uuid)
       ORDER BY scheduled_at ASC NULLS LAST, id`,
      [query.seasonId ?? null],
    );
    return result.rows.map(matchDto);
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
           RETURNING id, label, starts_on::text, ends_on::text`,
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
      `SELECT id, name, crest_url, current_season_id, published_at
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
        `SELECT id, name, crest_url, current_season_id, published_at
         FROM team_profile WHERE id = 1 FOR UPDATE`,
      )).rows[0];
      const base = currentRow
        ? adminTeamDto(currentRow)
        : {
            id: 1 as const,
            name: null,
            crestUrl: null,
            currentSeasonId: null,
            publishedAt: null,
          };
      const next = {
        name: Object.hasOwn(input, "name") ? textOrNull(input.name) : base.name,
        crestUrl: Object.hasOwn(input, "crestUrl") ? validateHttpsUrl(input.crestUrl) : base.crestUrl,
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
          (id, name, crest_url, current_season_id)
         VALUES (1, $1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          crest_url = EXCLUDED.crest_url,
          current_season_id = EXCLUDED.current_season_id,
          updated_at = now()
         RETURNING id, name, crest_url, current_season_id, published_at`,
        [next.name, next.crestUrl, next.currentSeasonId],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Team configuration upsert returned no row");
      const changes = changesBetween(
        {
          name: base.name,
          crestUrl: base.crestUrl,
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
        `SELECT id, name, crest_url, current_season_id, published_at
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
         RETURNING id, name, crest_url, current_season_id, published_at`,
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
    const displayName = input.displayName.trim();
    if (!displayName) throw new DomainError(400, "player_name_required");
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<PlayerRow>(
        `INSERT INTO players (id, display_name) VALUES ($1, $2) RETURNING id, display_name`,
        [id, displayName],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Player insert returned no row");
      await appendAudit(client, actor, "player", id, "create", {
        displayName: { before: null, after: row.display_name },
      });
      return { id: row.id, displayName: row.display_name };
    });
  }

  async createRosterMembership(
    input: RosterMembershipCreateRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    if (
      !isValidCalendarDate(input.activeFrom) ||
      (input.activeUntil !== undefined && input.activeUntil !== null && !isValidCalendarDate(input.activeUntil))
    ) {
      throw new DomainError(400, "invalid_membership_date");
    }
    if (!isRosterMembershipPeriodOrdered(input.activeFrom, input.activeUntil ?? null)) {
      throw new DomainError(400, "membership_end_before_start");
    }
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `roster:${input.playerId}:${input.seasonId}`,
      ]);
      const player = await client.query("SELECT 1 FROM players WHERE id = $1", [input.playerId]);
      if (player.rowCount === 0) throw new DomainError(404, "player_not_found");
      const season = await client.query<{ starts_on: string; ends_on: string }>(
        "SELECT starts_on::text, ends_on::text FROM seasons WHERE id = $1",
        [input.seasonId],
      );
      const seasonBounds = season.rows[0];
      if (!seasonBounds) throw new DomainError(404, "season_not_found");
      validateMembershipWithinSeason(
        input.activeFrom,
        input.activeUntil ?? null,
        seasonBounds.starts_on,
        seasonBounds.ends_on,
      );

      const overlap = await client.query(
        `SELECT 1 FROM season_roster_memberships
         WHERE player_id = $1 AND season_id = $2
           AND active_from <= COALESCE($4::date, 'infinity'::date)
           AND COALESCE(active_until, 'infinity'::date) >= $3::date
         LIMIT 1`,
        [input.playerId, input.seasonId, input.activeFrom, input.activeUntil ?? null],
      );
      if (overlap.rowCount !== 0) throw new DomainError(409, "roster_membership_period_overlaps");

      const result = await client.query<MembershipRow>(
        `INSERT INTO season_roster_memberships
          (id, player_id, season_id, jersey_number, active_from, active_until)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text`,
        [id, input.playerId, input.seasonId, input.jerseyNumber ?? null, input.activeFrom, input.activeUntil ?? null],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Roster membership insert returned no row");
      await appendAudit(client, actor, "roster_membership", id, "create", {
        playerId: { before: null, after: row.player_id },
        seasonId: { before: null, after: row.season_id },
        jerseyNumber: { before: null, after: row.jersey_number },
        activeFrom: { before: null, after: row.active_from },
        activeUntil: { before: null, after: row.active_until },
      });
      return membershipDto(row);
    });
  }

  async endRosterMembership(
    id: string,
    input: RosterMembershipEndRequest,
    actor: AdminActor,
  ): Promise<RosterMembershipDto> {
    if (!isValidCalendarDate(input.activeUntil)) throw new DomainError(400, "invalid_membership_date");
    return inTransaction(this.pool, async (client) => {
      const current = (await client.query<MembershipRow>(
        `SELECT id, player_id, season_id, jersey_number, active_from::text, active_until::text
         FROM season_roster_memberships WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!current) throw new DomainError(404, "roster_membership_not_found");
      if (!isRosterMembershipPeriodOrdered(current.active_from, input.activeUntil)) {
        throw new DomainError(400, "membership_end_before_start");
      }
      const seasonBounds = (
        await client.query<{ starts_on: string; ends_on: string }>(
          "SELECT starts_on::text, ends_on::text FROM seasons WHERE id = $1",
          [current.season_id],
        )
      ).rows[0];
      if (!seasonBounds) throw new Error("Roster membership references a missing season");
      validateMembershipWithinSeason(
        current.active_from,
        input.activeUntil,
        seasonBounds.starts_on,
        seasonBounds.ends_on,
      );
      if (current.active_until && current.active_until !== input.activeUntil) {
        throw new DomainError(409, "roster_membership_already_ended");
      }

      const result = await client.query<MembershipRow>(
        `UPDATE season_roster_memberships SET active_until = $2
         WHERE id = $1
         RETURNING id, player_id, season_id, jersey_number, active_from::text, active_until::text`,
        [id, input.activeUntil],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Roster membership update returned no row");
      await appendAudit(
        client,
        actor,
        "roster_membership",
        id,
        "end_period",
        { activeUntil: { before: current.active_until, after: row.active_until } },
        textOrNull(input.reason),
      );
      return membershipDto(row);
    });
  }

  async createOpponent(input: OpponentCreateRequest, actor: AdminActor): Promise<OpponentDto> {
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "opponent_name_required");
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<OpponentRow>(
        `INSERT INTO opponents (id, name) VALUES ($1, $2) RETURNING id, name`,
        [id, name],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Opponent insert returned no row");
      await appendAudit(client, actor, "opponent", id, "create", {
        name: { before: null, after: row.name },
      });
      return { id: row.id, name: row.name };
    });
  }

  async createCompetition(input: CompetitionCreateRequest, actor: AdminActor): Promise<CompetitionDto> {
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "competition_name_required");
    const id = randomUUID();
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<CompetitionRow>(
        `INSERT INTO competitions (id, name, category, is_official)
         VALUES ($1, $2, $3, $4) RETURNING id, name, category, is_official`,
        [id, name, input.category, input.isOfficial],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Competition insert returned no row");
      await appendAudit(client, actor, "competition", id, "create", {
        name: { before: null, after: row.name },
        category: { before: null, after: row.category },
        isOfficial: { before: null, after: row.is_official },
      });
      return { id: row.id, name: row.name, category: row.category, isOfficial: row.is_official };
    });
  }

  async createMatch(input: MatchCreateRequest, actor: AdminActor): Promise<MatchDto> {
    const scheduledAt = input.scheduledAt ?? null;
    const status = input.status ?? (scheduledAt === null ? "to_be_scheduled" : "scheduled");
    if (status !== "scheduled" && status !== "to_be_scheduled") {
      throw new DomainError(400, "new_match_must_start_scheduled_or_to_be_scheduled");
    }
    validateMatchSchedule(scheduledAt, status);
    const id = randomUUID();

    return inTransaction(this.pool, async (client) => {
      const season = await client.query("SELECT 1 FROM seasons WHERE id = $1", [input.seasonId]);
      if (season.rowCount === 0) throw new DomainError(404, "season_not_found");
      const opponent = await client.query("SELECT 1 FROM opponents WHERE id = $1", [input.opponentId]);
      if (opponent.rowCount === 0) throw new DomainError(404, "opponent_not_found");
      if (input.competitionId) {
        const competition = await client.query("SELECT 1 FROM competitions WHERE id = $1", [input.competitionId]);
        if (competition.rowCount === 0) throw new DomainError(404, "competition_not_found");
      }
      await lockMatchIdentityCandidate(client, {
        seasonId: input.seasonId,
        competitionId: input.competitionId ?? null,
        opponentId: input.opponentId,
        scheduledAt,
      });

      const result = await client.query<MatchRow>(
        `INSERT INTO matches
          (id, season_id, opponent_id, competition_id, is_official, scheduled_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at`,
        [id, input.seasonId, input.opponentId, input.competitionId ?? null, input.isOfficial, scheduledAt, status],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Match insert returned no row");
      await client.query(
        `INSERT INTO match_schedule_history
          (id, match_id, scheduled_at, status, source_kind, actor_subject)
         VALUES ($1, $2, $3, $4, 'admin_entry', $5)`,
        [randomUUID(), id, scheduledAt, status, actor.subject],
      );
      await appendAudit(client, actor, "match", id, "create", {
        seasonId: { before: null, after: row.season_id },
        opponentId: { before: null, after: row.opponent_id },
        competitionId: { before: null, after: row.competition_id },
        isOfficial: { before: null, after: row.is_official },
        scheduledAt: { before: null, after: toDateTime(row.scheduled_at) },
        status: { before: null, after: row.status },
      });
      return matchDto(row);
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
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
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
      if (nextScheduledAt === toDateTime(current.scheduled_at) && nextStatus === current.status) {
        return matchDto(current);
      }

      const result = await client.query<MatchRow>(
        `UPDATE matches SET scheduled_at = $2, status = $3, updated_at = now()
         WHERE id = $1
         RETURNING id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at`,
        [id, nextScheduledAt, nextStatus],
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
          { scheduledAt: toDateTime(current.scheduled_at), status: current.status },
          { scheduledAt: toDateTime(row.scheduled_at), status: row.status },
        ),
        reason,
      );
      return matchDto(row);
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
      if (current.published_at !== null) return matchDto(current);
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
      return matchDto(row);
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
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
         FROM matches WHERE id = $1 FOR UPDATE`,
        [matchId],
      )).rows[0];
      if (!match) throw new DomainError(404, "match_not_found");
      if (match.status === "cancelled") {
        throw new DomainError(409, "cancelled_match_result_not_allowed");
      }

      const current = (await client.query<MatchResultRow>(
        `SELECT match_id, team_score, opponent_score, recorded_at, updated_at
         FROM match_results WHERE match_id = $1 FOR UPDATE`,
        [matchId],
      )).rows[0];
      const unchanged = current !== undefined
        && current.team_score === input.teamScore
        && current.opponent_score === input.opponentScore;
      if (unchanged && match.status === "completed") return matchResultDto(current);

      const result = await client.query<MatchResultRow>(
        `INSERT INTO match_results (match_id, team_score, opponent_score, source_kind, recorded_by)
         VALUES ($1, $2, $3, 'admin_entry', $4)
         ON CONFLICT (match_id) DO UPDATE
           SET team_score = EXCLUDED.team_score,
               opponent_score = EXCLUDED.opponent_score,
               live_command_id = NULL,
               updated_at = now()
         RETURNING match_id, team_score, opponent_score, recorded_at, updated_at`,
        [matchId, input.teamScore, input.opponentScore, actor.subject],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Match result upsert returned no row");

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
        await appendAudit(client, actor, "match", matchId, "complete", {
          status: { before: match.status, after: "completed" },
        }, reason);
      }

      const resultChanges = current
        ? changesBetween(
            { teamScore: current.team_score, opponentScore: current.opponent_score },
            { teamScore: row.team_score, opponentScore: row.opponent_score },
          )
        : {
            teamScore: { before: null, after: row.team_score },
            opponentScore: { before: null, after: row.opponent_score },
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
      return matchResultDto(row);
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
          `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
           FROM matches WHERE id = $1 FOR UPDATE`,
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
          `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
           FROM matches WHERE id = $1 FOR UPDATE`,
          [matchId],
        )).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (match.status === "cancelled") {
          throw new DomainError(409, "cancelled_match_score_not_allowed");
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
          `SELECT match_id, team_score, opponent_score, recorded_at, updated_at
           FROM match_results WHERE match_id = $1 FOR UPDATE`,
          [matchId],
        )).rows[0];

        const row = (await client.query<MatchResultRow>(
          `INSERT INTO match_results (match_id, team_score, opponent_score, source_kind, recorded_by, live_command_id)
           VALUES ($1, $2, $3, 'admin_entry', $4, $5)
           ON CONFLICT (match_id) DO UPDATE
             SET team_score = EXCLUDED.team_score,
                 opponent_score = EXCLUDED.opponent_score,
                 source_kind = EXCLUDED.source_kind,
                 recorded_by = EXCLUDED.recorded_by,
                 live_command_id = EXCLUDED.live_command_id,
                 source_reference = NULL,
                 observed_at = NULL,
                 updated_at = now()
           RETURNING match_id, team_score, opponent_score, recorded_at, updated_at`,
          [matchId, input.teamScore, input.opponentScore, actor.subject, input.commandId],
        )).rows[0]!;

        const changes = current
          ? changesBetween(
              { teamScore: current.team_score, opponentScore: current.opponent_score },
              { teamScore: row.team_score, opponentScore: row.opponent_score },
            )
          : {
              teamScore: { before: null, after: row.team_score },
              opponentScore: { before: null, after: row.opponent_score },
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
        `SELECT id, match_id, client_id, state, started_at, ended_at
         FROM live_sessions
         ORDER BY CASE WHEN state = 'active' THEN 0 ELSE 1 END, started_at DESC, id DESC
         LIMIT 1`,
      )).rows[0];
      if (!latestSession) return { session: null, match: null, recordedResult: null, score: null, events: [], clock: null };

      const match = (await client.query<MatchRow>(
        `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
         FROM matches WHERE id = $1`,
        [latestSession.match_id],
      )).rows[0];
      if (!match) throw new Error("LIVE session refers to a missing match");

      const result = (await client.query<MatchResultRow>(
        `SELECT match_id, team_score, opponent_score, recorded_at, updated_at
         FROM match_results WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const scoreRow = (await client.query<LiveScoreRow>(
        `SELECT team_score, opponent_score, updated_at, source_kind, live_command_id
         FROM match_results WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const clockRow = (await client.query<LiveClockRow>(
        `SELECT session_id, command_id, period, elapsed_seconds, running, recorded_at
         FROM live_match_clock_state WHERE match_id = $1`,
        [match.id],
      )).rows[0];
      const eventRows = (await client.query<MatchEventRow>(
        `SELECT ${MATCH_EVENT_COLUMNS}
         ${MATCH_EVENT_JOINS}
         WHERE e.match_id = $1
         ORDER BY e.period, e.minute, e.created_at, e.id`,
        [match.id],
      )).rows;

      return {
        session: {
          sessionId: latestSession.id,
          matchId: latestSession.match_id,
          clientId: latestSession.client_id,
          state: latestSession.state,
          startedAt: toDateTime(latestSession.started_at)!,
          endedAt: toDateTime(latestSession.ended_at),
        },
        match: matchDto(match),
        recordedResult: result ? matchResultDto(result) : null,
        score: scoreRow ? liveMatchScore(scoreRow, match.status) : null,
        events: eventRows.map((event) => ({
          receiptId: event.id,
          commandId: event.client_event_id,
          matchId: event.match_id,
          kind: event.kind,
          side: event.team_side,
          period: event.period,
          minute: event.minute,
          player: event.player_id !== null && event.player_name !== null
            ? { id: event.player_id, displayName: event.player_name }
            : null,
          assist: event.assist_player_id !== null && event.assist_player_name !== null
            ? { id: event.assist_player_id, displayName: event.assist_player_name }
            : null,
          createdAt: toDateTime(event.created_at)!,
        })),
        // No persisted server clock exists in the current schema. Never infer
        // elapsed match time from client clocks or the session start timestamp.
        clock: clockRow ? liveMatchClock(clockRow) : null,
      };
    });
  }

  async getAdminMatchResult(matchId: string): Promise<MatchResultDto> {
    const match = await this.pool.query("SELECT 1 FROM matches WHERE id = $1", [matchId]);
    if (match.rowCount === 0) throw new DomainError(404, "match_not_found");
    const result = await this.pool.query<MatchResultRow>(
      `SELECT match_id, team_score, opponent_score, recorded_at, updated_at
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

  async createMatchEvent(
    matchId: string,
    input: MatchEventCreateRequest,
    actor: AdminActor,
    liveProof: LiveSessionOwnership | null = null,
  ): Promise<{ event: MatchEventDto; created: boolean; createdAt: string }> {
    const { playerId, assistPlayerId } = validateMatchEventCreateInput(input);
    const clientEventId = textOrNull(input.clientEventId);

    try {
      return await inTransaction(this.pool, async (client) => {
        await assertLiveSportWriteAllowed(client, matchId, liveProof);
        const match = (await client.query<MatchRow>(
          `SELECT id, season_id, opponent_id, competition_id, is_official, scheduled_at, status, published_at
           FROM matches WHERE id = $1 FOR UPDATE`,
          [matchId],
        )).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (match.status === "cancelled") {
          throw new DomainError(409, "cancelled_match_event_not_allowed");
        }

        if (clientEventId !== null) {
          const existing = (await client.query<MatchEventRow>(
            `SELECT ${MATCH_EVENT_COLUMNS}
             ${MATCH_EVENT_JOINS}
             WHERE e.match_id = $1 AND e.client_event_id = $2`,
            [matchId, clientEventId],
          )).rows[0];
          if (existing) {
            if (!sameMatchEventPayload(existing, input, playerId, assistPlayerId)) {
              throw new DomainError(409, "idempotency_key_conflict");
            }
            return {
              event: matchEventDto(existing),
              created: false,
              createdAt: toDateTime(existing.created_at)!,
            };
          }
        }

        if (playerId !== null) {
          const player = await client.query("SELECT 1 FROM players WHERE id = $1", [playerId]);
          if (player.rowCount === 0) throw new DomainError(404, "match_event_player_not_found");
        }
        if (assistPlayerId !== null) {
          const assist = await client.query("SELECT 1 FROM players WHERE id = $1", [assistPlayerId]);
          if (assist.rowCount === 0) throw new DomainError(404, "match_event_assist_player_not_found");
        }

        const eventId = randomUUID();
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO match_events
            (id, match_id, kind, team_side, period, minute, player_id, assist_player_id,
             client_event_id, source_kind, recorded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'admin_entry', $10)
           RETURNING id`,
          [
            eventId,
            matchId,
            input.kind,
            input.side,
            input.period,
            input.minute,
            playerId,
            assistPlayerId,
            clientEventId,
            actor.subject,
          ],
        );
        if (inserted.rowCount === 0) throw new Error("Match event insert returned no row");

        const hydrated = (await client.query<MatchEventRow>(
          `SELECT ${MATCH_EVENT_COLUMNS}
           ${MATCH_EVENT_JOINS}
           WHERE e.id = $1`,
          [eventId],
        )).rows[0];
        if (!hydrated) throw new Error("Match event hydration returned no row");

        await appendAudit(client, actor, "match_event", eventId, "create", {
          matchId: { before: null, after: matchId },
          kind: { before: null, after: hydrated.kind },
          side: { before: null, after: hydrated.team_side },
          period: { before: null, after: hydrated.period },
          minute: { before: null, after: hydrated.minute },
          playerId: { before: null, after: hydrated.player_id },
          assistPlayerId: { before: null, after: hydrated.assist_player_id },
          clientEventId: { before: null, after: hydrated.client_event_id },
        });
        return {
          event: matchEventDto(hydrated),
          created: true,
          createdAt: toDateTime(hydrated.created_at)!,
        };
      });
    } catch (error) {
      // A concurrent retry of the same command can pass the read-then-insert
      // check in two transactions and lose the unique (match_id,
      // client_event_id) race. That transaction rolled back without writes;
      // re-read the committed row and apply the same idempotency rule instead
      // of surfacing a bare unique violation.
      if (clientEventId === null || !isPostgresErrorCode(error, "23505")) throw error;
      const existing = (await this.pool.query<MatchEventRow>(
        `SELECT ${MATCH_EVENT_COLUMNS}
         ${MATCH_EVENT_JOINS}
         WHERE e.match_id = $1 AND e.client_event_id = $2`,
        [matchId, clientEventId],
      )).rows[0];
      if (!existing) throw error;
      if (!sameMatchEventPayload(existing, input, playerId, assistPlayerId)) {
        throw new DomainError(409, "idempotency_key_conflict");
      }
      return { event: matchEventDto(existing), created: false, createdAt: toDateTime(existing.created_at)! };
    }
  }

  async getPublicTeam(): Promise<PublicTeamDto> {
    const result = await this.pool.query<TeamRow & { season_label: string | null; season_starts_on: string | null; season_ends_on: string | null }>(
      `SELECT t.id, t.name, t.crest_url,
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
      currentSeason: row.current_season_id && row.season_label && row.season_starts_on && row.season_ends_on
        ? { id: row.current_season_id, label: row.season_label, startsOn: row.season_starts_on, endsOn: row.season_ends_on }
        : null,
    };
  }

  async getPublicRoster(): Promise<PublicRosterDto> {
    const team = (await this.pool.query<{ current_season_id: string | null }>(
      `SELECT current_season_id FROM team_profile WHERE id = 1 AND published_at IS NOT NULL`,
    )).rows[0];
    if (!team) throw new DomainError(404, "public_team_not_found");
    if (!team.current_season_id) return { season: null, players: [] };

    const season = (await this.pool.query<{ id: string; label: string }>(
      `SELECT id, label FROM seasons WHERE id = $1`,
      [team.current_season_id],
    )).rows[0];
    if (!season) return { season: null, players: [] };
    const players = await this.pool.query<{ id: string; display_name: string; jersey_number: number | null }>(
      `SELECT p.id, p.display_name, m.jersey_number
       FROM season_roster_memberships m
       JOIN players p ON p.id = m.player_id
       WHERE m.season_id = $1 AND m.active_from <= CURRENT_DATE
         AND (m.active_until IS NULL OR m.active_until >= CURRENT_DATE)
       ORDER BY m.jersey_number NULLS LAST, p.display_name, p.id`,
      [team.current_season_id],
    );
    return {
      season: { id: season.id, label: season.label },
      players: players.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        jerseyNumber: row.jersey_number,
      })),
    };
  }

  async getPublicMatch(id: string): Promise<PublicMatchDto> {
    const publishedTeam = await this.pool.query("SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL");
    if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");

    const result = await this.pool.query<PublicMatchRow>(
      `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, o.name AS opponent_name, o.crest_url AS opponent_crest_url, m.venue, c.name AS competition_name,
              m.is_official, m.scheduled_at, m.status
       FROM matches m
       JOIN opponents o ON o.id = m.opponent_id
       LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.id = $1 AND m.published_at IS NOT NULL`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError(404, "public_match_not_found");
    return publicMatchDto(row);
  }

  async getPublicMatchScoreboard(id: string): Promise<PublicMatchScoreboardDto> {
    const publishedTeam = await this.pool.query(
      "SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL",
    );
    if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");

    const result = await this.pool.query<MatchResultRow>(
      `SELECT r.match_id, r.team_score, r.opponent_score, r.recorded_at, r.updated_at
       FROM matches m
       JOIN match_results r ON r.match_id = m.id
       WHERE m.id = $1
         AND m.published_at IS NOT NULL
         AND m.status = 'completed'`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError(404, "public_match_scoreboard_not_found");

    const events = await this.pool.query<MatchEventRow>(
      `SELECT ${MATCH_EVENT_COLUMNS}
       ${MATCH_EVENT_JOINS}
       WHERE e.match_id = $1
       ORDER BY e.period, e.minute, e.created_at, e.id`,
      [id],
    );
    return {
      matchId: row.match_id,
      status: "completed",
      teamScore: row.team_score,
      opponentScore: row.opponent_score,
      events: events.rows.map(matchEventDto),
    };
  }

  async getPublicMatches(): Promise<PublicMatchesDto> {
    const publishedTeam = await this.pool.query("SELECT 1 FROM team_profile WHERE id = 1 AND published_at IS NOT NULL");
    if (publishedTeam.rowCount === 0) throw new DomainError(404, "public_team_not_found");
    const result = await this.pool.query<PublicMatchRow>(
      `SELECT m.id, m.season_id, m.opponent_id, m.competition_id, o.name AS opponent_name, o.crest_url AS opponent_crest_url, m.venue, c.name AS competition_name,
              m.is_official, m.scheduled_at, m.status
       FROM matches m
       JOIN opponents o ON o.id = m.opponent_id
       LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.published_at IS NOT NULL
       ORDER BY m.scheduled_at NULLS LAST, m.id`,
    );
    const scheduled: PublicMatchesDto["scheduled"] = [];
    const toBeScheduled: PublicMatchesDto["toBeScheduled"] = [];
    for (const row of result.rows) {
      const dto = publicMatchDto(row);
      if (dto.scheduledAt === null) toBeScheduled.push(dto);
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
         JOIN players p ON p.id = c.player_id
         LEFT JOIN (
           SELECT candidate_id, count(*) AS vote_count
           FROM poll_votes
           WHERE poll_id = $1
           GROUP BY candidate_id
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
      if (normalized.kind === "potm") {
        const match = (
          await client.query<{ id: string; is_official: boolean; status: string }>(
            "SELECT id, is_official, status FROM matches WHERE id = $1",
            [normalized.matchId],
          )
        ).rows[0];
        if (!match) throw new DomainError(404, "match_not_found");
        if (!match.is_official) throw new DomainError(409, "poll_match_not_official");
        if (match.status === "cancelled") throw new DomainError(409, "poll_match_cancelled");
      }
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
        const eligibleIds = await eligiblePollCandidateIds(client, poll);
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
    playerIds: readonly string[],
    actor: AdminActor,
  ): Promise<AdminPollDto> {
    const ids = assertUniqueCandidateIds(playerIds);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "draft") throw new DomainError(409, "poll_candidates_frozen");
      const found = await client.query<{ id: string }>(
        "SELECT id FROM players WHERE id = ANY($1::uuid[])",
        [ids],
      );
      if (found.rowCount !== ids.length) throw new DomainError(404, "poll_candidate_player_not_found");
      if (poll.kind !== "generic") {
        const eligible = await eligiblePollCandidateIds(client, poll);
        if (ids.some((id) => !eligible.has(id))) {
          throw new DomainError(409, "poll_candidate_not_eligible");
        }
      }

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
      for (let index = 0; index < ids.length; index += 1) {
        await client.query(
          "INSERT INTO poll_candidates (id, poll_id, player_id, sort_order) VALUES ($1, $2, $3, $4)",
          [randomUUID(), pollId, ids[index], index],
        );
      }
      await appendAudit(client, actor, "poll", pollId, "poll_candidates_replace", {
        playerIds: { before: null, after: ids },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async openPoll(pollId: string, input: PollOpenRequest, actor: AdminActor): Promise<AdminPollDto> {
    const now = new Date();
    const closesAt = validateOpenRequest(input, now);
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
      await client.query(
        `UPDATE polls
         SET status = 'open', opens_at = $2, closes_at = $3,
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

  async closePoll(pollId: string, actor: AdminActor): Promise<AdminPollDto> {
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status !== "open") throw new DomainError(409, "poll_status_conflict");
      await client.query(
        "UPDATE polls SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = $1",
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
   * must survive a rejected announcement (an invalid or zero-vote winner makes
   * `announcePoll` answer 409, and that must not erase the close).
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
      if (poll.status !== "closed") throw new DomainError(409, "poll_status_conflict");
      const candidateIds = new Set(
        (
          await client.query<{ id: string }>("SELECT id FROM poll_candidates WHERE poll_id = $1", [pollId])
        ).rows.map((row) => row.id),
      );
      const winners = assertAnnounceRequest(input.winnerCandidateIds, candidateIds);
      // Approved policy: winner(s) must come from the leading tally; a poll with
      // no votes cannot be announced at all.
      const tally = (
        await client.query<{ candidate_id: string; votes: number }>(
          `SELECT c.id AS candidate_id, COALESCE(v.vote_count, 0)::int AS votes
           FROM poll_candidates c
           LEFT JOIN (
             SELECT candidate_id, count(*)::int AS vote_count
             FROM poll_votes
             WHERE poll_id = $1
             GROUP BY candidate_id
           ) v ON v.candidate_id = c.id
           WHERE c.poll_id = $1`,
          [pollId],
        )
      ).rows.map((row) => ({ candidateId: row.candidate_id, votes: row.votes }));
      assertAnnouncementPolicy(tally, winners);
      for (const candidateId of winners) {
        await client.query(
          "INSERT INTO poll_winners (poll_id, candidate_id) VALUES ($1, $2)",
          [pollId, candidateId],
        );
      }
      await client.query(
        "UPDATE polls SET status = 'announced', announced_at = now(), updated_at = now() WHERE id = $1",
        [pollId],
      );
      await appendAudit(client, actor, "poll", pollId, "poll_announce", {
        winnerCandidateIds: { before: null, after: winners },
        tally: { before: null, after: tally },
      });
      return this.readAdminPoll(client, pollId);
    });
  }

  async cancelPoll(pollId: string, input: PollCancelRequest, actor: AdminActor): Promise<AdminPollDto> {
    const reason = validateCancelReason(input);
    return inTransaction(this.pool, async (client) => {
      const poll = await this.lockPoll(client, pollId);
      if (poll.status === "announced" || poll.status === "cancelled") {
        throw new DomainError(409, "poll_cannot_cancel");
      }
      await client.query(
        "UPDATE polls SET status = 'cancelled', updated_at = now() WHERE id = $1",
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

  async listAdminPollVotes(pollId: string): Promise<AdminPollVotesDto> {
    const poll = (await this.pool.query("SELECT 1 FROM polls WHERE id = $1", [pollId])).rowCount;
    if (poll === 0) throw new DomainError(404, "poll_not_found");
    const rows = (
      await this.pool.query<PollVoteRow>(
        `SELECT v.id, v.poll_id, v.candidate_id, c.player_id, p.display_name,
                v.voter_name, v.created_at
         FROM poll_votes v
         JOIN poll_candidates c ON c.id = v.candidate_id AND c.poll_id = v.poll_id
         JOIN players p ON p.id = c.player_id
         WHERE v.poll_id = $1
         ORDER BY v.created_at DESC, v.id`,
        [pollId],
      )
    ).rows;
    return rows.map(adminVoteDto);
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

  async getPublicPoll(pollId: string): Promise<PublicPollDto> {
    await this.assertTeamPublished(this.pool);
    const now = new Date();
    const poll = (
      await this.pool.query<PollRow>(`SELECT ${POLL_COLUMNS} FROM polls WHERE id = $1`, [pollId])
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
      poll.status === "announced"
        ? (
            await this.pool.query<PollCandidateRow>(
              `SELECT ${POLL_CANDIDATE_COLUMNS}
               FROM poll_winners w
               JOIN poll_candidates c ON c.id = w.candidate_id AND c.poll_id = w.poll_id
               JOIN players p ON p.id = c.player_id
               LEFT JOIN (
                 SELECT candidate_id, count(*) AS vote_count
                 FROM poll_votes
                 WHERE poll_id = $1
                 GROUP BY candidate_id
               ) v ON v.candidate_id = c.id
               WHERE w.poll_id = $1
               ORDER BY c.sort_order, c.id`,
              [pollId],
            )
          ).rows
        : [];
    return publicPollDto(poll, candidates, winners, now);
  }

  async castVote(
    pollId: string,
    input: PollVoteRequest,
    voterKeyHash: string,
    rateKey: string,
  ): Promise<PollVoteResponse> {
    this.assertVoteRateLimit(rateKey, Date.now());
    return inTransaction(this.pool, async (client) => {
      await this.assertTeamPublished(client);
      const poll = await this.lockPoll(client, pollId, "share");
      if (!isVoteWindowOpen(poll.status, poll.closes_at, new Date())) {
        throw new DomainError(409, "poll_not_open");
      }
      const voterName = validateVoterName(poll.vote_mode, input.voterName);
      const candidate = await client.query(
        "SELECT 1 FROM poll_candidates WHERE id = $1 AND poll_id = $2",
        [input.candidateId, pollId],
      );
      if (candidate.rowCount === 0) throw new DomainError(404, "poll_candidate_not_found");
      try {
        await client.query(
          `INSERT INTO poll_votes (id, poll_id, candidate_id, voter_key_hash, voter_name)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), pollId, input.candidateId, voterKeyHash, voterName],
        );
      } catch (error) {
        if (isPostgresErrorCode(error, "23505")) throw new DomainError(409, "poll_already_voted");
        throw error;
      }
      return { status: "recorded" as const };
    });
  }
}
