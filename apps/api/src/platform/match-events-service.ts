import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  LiveMatchClock,
  LiveMatchClockAck,
  LiveMatchClockCommand,
  LiveMatchEventScore,
  LiveMatchScore,
  LiveMatchScoreAck,
  LiveMatchScoreCommand,
  LiveMatchState,
  MatchEventCorrectionRequest,
  MatchEventCreateRequest,
  MatchEventDto,
  MatchEventKind,
  MatchEventSide,
  MatchEventSubtype,
  MatchParticipationDto,
  MatchParticipationFactClearRequest,
  MatchParticipationFactUpsertRequest,
  MatchResultDto,
  MatchResultSourceKind,
  MatchResultUpsertRequest,
  MatchStatusResponse,
  PublicMatchScoreboardDto,
} from "@myteam/contracts";
import { DomainError, isPostgresErrorCode } from "./errors.js";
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
  appendAudit,
  changesBetween,
  inReadOnlySnapshot,
  inTransaction,
  markAdminFieldAuthority,
  readMatchDto,
  textOrNull,
  toDateTime,
  type AdminActor,
  type AuditChanges,
  type MatchRow,
} from "./shared.js";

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

export class MatchEventsService {
  constructor(private readonly pool: Pool) {}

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
                    AND event.retired_at IS NULL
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
    return inReadOnlySnapshot(this.pool, (client) => readMatchParticipation(client, matchId));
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
}
