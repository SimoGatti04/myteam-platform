import { createHash } from "node:crypto";
import type {
  AdminPollCandidateDto,
  AdminPollDto,
  AdminPollVoteDto,
  PollCancelRequest,
  PollCreateRequest,
  PollDto,
  PollKind,
  PollOpenRequest,
  PollStatus,
  PollVoteMode,
  PublicPollCandidateDto,
  PublicPollDto,
  PublicPollSummaryDto,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";

/** Cookie carrying the random per-browser voting key. Only its hash is stored. */
export const VOTER_COOKIE_NAME = "mp_voter";
export const VOTER_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
export const MAX_CANDIDATES_PER_POLL = 60;
export const MIN_CANDIDATES_TO_OPEN = 2;

export interface NormalizedPollCreate {
  kind: PollKind;
  title: string;
  description: string | null;
  voteMode: PollVoteMode;
  matchId: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  coverImageUrl: string | null;
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Validates the poll context that is knowable today. Candidate eligibility for
 * POTM / Player of the Month needs match lineups, which the data model does not
 * have yet; that check happens later and fails closed.
 */
export function validatePollCreateRequest(input: PollCreateRequest): NormalizedPollCreate {
  const title = input.title.trim();
  if (title.length === 0) throw new DomainError(400, "poll_title_required");

  const matchId = input.matchId ?? null;
  const periodStart = input.periodStart ?? null;
  const periodEnd = input.periodEnd ?? null;

  if (input.kind === "potm") {
    if (matchId === null) throw new DomainError(400, "poll_potm_requires_match");
    if (periodStart !== null || periodEnd !== null) throw new DomainError(400, "poll_potm_forbids_period");
  } else if (input.kind === "player_of_month") {
    if (periodStart === null || periodEnd === null) throw new DomainError(400, "poll_month_requires_period");
    if (matchId !== null) throw new DomainError(400, "poll_month_forbids_match");
    if (periodStart > periodEnd) throw new DomainError(400, "poll_period_invalid");
  } else if (matchId !== null || periodStart !== null || periodEnd !== null) {
    throw new DomainError(400, "poll_generic_forbids_context");
  }

  return {
    kind: input.kind,
    title,
    description: trimmedOrNull(input.description),
    voteMode: input.voteMode ?? "anonymous",
    matchId,
    periodStart,
    periodEnd,
    coverImageUrl: trimmedOrNull(input.coverImageUrl),
  };
}

export function validateOpenRequest(input: PollOpenRequest, now: Date): string | null {
  const closesAt = input.closesAt ?? null;
  if (closesAt === null) return null;
  const parsed = new Date(closesAt);
  if (Number.isNaN(parsed.getTime())) throw new DomainError(400, "poll_closes_at_invalid");
  if (parsed.getTime() <= now.getTime()) throw new DomainError(400, "poll_closes_at_in_past");
  return parsed.toISOString();
}

export function validateCancelReason(input: PollCancelRequest): string | null {
  const reason = trimmedOrNull(input.reason);
  if (reason !== null && reason.length > 500) throw new DomainError(400, "poll_cancel_reason_too_long");
  return reason;
}

/** Named polls require a voter name; anonymous polls must not carry one. */
export function validateVoterName(mode: PollVoteMode, raw: string | null | undefined): string | null {
  const name = trimmedOrNull(raw);
  if (mode === "named" && name === null) throw new DomainError(400, "poll_voter_name_required");
  if (mode === "anonymous" && name !== null) throw new DomainError(400, "poll_voter_name_not_allowed");
  if (name !== null && name.length > 80) throw new DomainError(400, "poll_voter_name_too_long");
  return name;
}

export function hashVoterKey(voterKey: string): string {
  return createHash("sha256").update(voterKey, "utf8").digest("hex");
}

/**
 * Status a poll presents to the outside world. A poll whose `closes_at` has
 * elapsed is reported as `closed` even before an admin performs the explicit
 * close, so the public UI never offers a form that the API would refuse.
 * This is a pure read-side projection: no GET writes anything.
 */
export function effectivePollStatus(
  status: PollStatus,
  closesAt: Date | string | null,
  now: Date,
): PollStatus {
  if (status !== "open" || closesAt === null) return status;
  return new Date(closesAt).getTime() <= now.getTime() ? "closed" : status;
}

export function isVoteWindowOpen(status: PollStatus, closesAt: Date | string | null, now: Date): boolean {
  if (status !== "open") return false;
  if (closesAt === null) return true;
  return new Date(closesAt).getTime() > now.getTime();
}

export function assertUniqueCandidateIds(playerIds: readonly string[]): string[] {
  if (playerIds.length < MIN_CANDIDATES_TO_OPEN || playerIds.length > MAX_CANDIDATES_PER_POLL) {
    throw new DomainError(400, "poll_candidates_count_invalid");
  }
  const seen = new Set<string>();
  for (const id of playerIds) {
    if (seen.has(id)) throw new DomainError(400, "poll_candidates_duplicated");
    seen.add(id);
  }
  return [...playerIds];
}

export function assertAnnounceRequest(
  winnerCandidateIds: readonly string[],
  candidateIds: ReadonlySet<string>,
): string[] {
  if (winnerCandidateIds.length === 0) throw new DomainError(400, "poll_winner_required");
  const seen = new Set<string>();
  for (const id of winnerCandidateIds) {
    if (!candidateIds.has(id)) throw new DomainError(400, "poll_winner_not_candidate");
    if (seen.has(id)) throw new DomainError(400, "poll_winner_duplicated");
    seen.add(id);
  }
  return [...winnerCandidateIds];
}

export interface CandidateTally {
  candidateId: string;
  votes: number;
}

/**
 * Encodes the approved announcement policy (docs/platform/PUBLIC-WEB.md):
 * a poll is announced only if it received votes, and the winner must come from
 * the leading tally. On a tie the admin may confirm either one of the tied
 * candidates or *all* of them as shared winners; picking a strict subset of a
 * three-way tie is not one of the approved outcomes. Nothing is chosen
 * automatically and no tally is rewritten.
 */
export function assertAnnouncementPolicy(
  tally: readonly CandidateTally[],
  requested: readonly string[],
): string[] {
  const totalVotes = tally.reduce((sum, entry) => sum + entry.votes, 0);
  if (totalVotes === 0) throw new DomainError(409, "poll_no_votes");
  const leaderVotes = Math.max(...tally.map((entry) => entry.votes));
  const leaders = tally.filter((entry) => entry.votes === leaderVotes).map((entry) => entry.candidateId);
  const leaderSet = new Set(leaders);
  if (requested.some((candidateId) => !leaderSet.has(candidateId))) {
    throw new DomainError(409, "poll_winner_not_top");
  }
  if (requested.length !== 1 && requested.length !== leaders.length) {
    throw new DomainError(409, "poll_winner_selection_invalid");
  }
  return [...requested];
}

export function computeShares(counts: readonly number[]): number[] {
  const total = counts.reduce((sum, value) => sum + value, 0);
  if (total === 0) return counts.map(() => 0);
  return counts.map((value) => Math.round((value / total) * 1_000_000) / 1_000_000);
}

interface PollRowLike {
  id: string;
  kind: PollKind;
  title: string;
  description: string | null;
  status: PollStatus;
  vote_mode: PollVoteMode;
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

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function pollDto(row: PollRowLike): PollDto {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    status: row.status,
    voteMode: row.vote_mode,
    matchId: row.match_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    opensAt: iso(row.opens_at),
    closesAt: iso(row.closes_at),
    candidatesFrozenAt: iso(row.candidates_frozen_at),
    closedAt: iso(row.closed_at),
    announcedAt: iso(row.announced_at),
    coverImageUrl: row.cover_image_url,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

export interface CandidateRowLike {
  id: string;
  player_id: string;
  display_name: string;
  sort_order: number;
  vote_count: number | string;
}

export function adminCandidateDto(row: CandidateRowLike): AdminPollCandidateDto {
  return {
    id: row.id,
    playerId: row.player_id,
    displayName: row.display_name,
    sortOrder: row.sort_order,
    voteCount: Number(row.vote_count),
  };
}

export function adminPollDto(
  row: PollRowLike,
  candidates: AdminPollCandidateDto[],
  winners: AdminPollDto["winners"],
): AdminPollDto {
  const totalVotes = candidates.reduce((sum, candidate) => sum + candidate.voteCount, 0);
  return { ...pollDto(row), candidates, winners, totalVotes };
}

export interface VoteRowLike {
  id: string;
  poll_id: string;
  candidate_id: string;
  player_id: string;
  display_name: string;
  voter_name: string | null;
  created_at: Date | string;
}

export function adminVoteDto(row: VoteRowLike): AdminPollVoteDto {
  return {
    id: row.id,
    pollId: row.poll_id,
    candidateId: row.candidate_id,
    playerId: row.player_id,
    playerDisplayName: row.display_name,
    voterName: row.voter_name,
    createdAt: iso(row.created_at) as string,
  };
}

export function publicSummaryDto(row: PollRowLike, now: Date = new Date()): PublicPollSummaryDto {
  if (row.status === "draft" || row.status === "cancelled") {
    throw new Error("draft and cancelled polls are not exposed publicly");
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    status: effectivePollStatus(row.status, row.closes_at, now) as "open" | "closed" | "announced",
    voteMode: row.vote_mode,
    matchId: row.match_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    opensAt: iso(row.opens_at),
    closesAt: iso(row.closes_at),
    coverImageUrl: row.cover_image_url,
  };
}

export function publicPollDto(
  row: PollRowLike,
  candidates: CandidateRowLike[],
  winners: CandidateRowLike[],
  now: Date = new Date(),
): PublicPollDto {
  const summary = publicSummaryDto(row, now);
  const candidateDtos: PublicPollCandidateDto[] = candidates.map((candidate) => ({
    id: candidate.id,
    playerId: candidate.player_id,
    displayName: candidate.display_name,
  }));

  // Results are published only after the manual announcement; before that the
  // public payload carries no counts at all.
  if (row.status !== "announced") {
    return { ...summary, candidates: candidateDtos, winners: [], results: [], totalVotes: 0 };
  }

  const counts = candidates.map((candidate) => Number(candidate.vote_count));
  const shares = computeShares(counts);
  return {
    ...summary,
    candidates: candidateDtos,
    winners: winners.map((candidate) => ({
      id: candidate.id,
      playerId: candidate.player_id,
      displayName: candidate.display_name,
    })),
    results: candidates.map((candidate, index) => ({
      candidateId: candidate.id,
      playerId: candidate.player_id,
      displayName: candidate.display_name,
      votes: counts[index] ?? 0,
      share: shares[index] ?? 0,
    })),
    totalVotes: counts.reduce((sum, value) => sum + value, 0),
  };
}
