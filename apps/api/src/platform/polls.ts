import { createHash } from "node:crypto";
import type {
  AdminPollCandidateDto,
  AdminPollDto,
  PollCancelRequest,
  PollCreateRequest,
  PollDto,
  PollKind,
  PollOpenRequest,
  PollOptionInput,
  PollStatus,
  PollVoteMode,
  PublicPollCandidateDto,
  PublicPollDto,
  PublicPollSummaryDto,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";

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
 * Validates poll request shape. Recognition candidates are evaluated over the
 * selected period; older single-match POTM polls remain readable but cannot be
 * created with the current period-only workflow.
 */
export function validatePollCreateRequest(input: PollCreateRequest): NormalizedPollCreate {
  if (input.voteMode === "named") throw new DomainError(400, "poll_named_voting_not_supported");
  const title = input.title.trim();
  if (title.length === 0) throw new DomainError(400, "poll_title_required");

  const matchId = input.matchId ?? null;
  const periodStart = input.periodStart ?? null;
  const periodEnd = input.periodEnd ?? null;

  if (input.kind === "potm") {
    if (periodStart !== null || periodEnd !== null) throw new DomainError(400, "poll_potm_forbids_period");
    if (matchId === null) throw new DomainError(400, "poll_potm_requires_match");
    throw new DomainError(400, "poll_single_match_scope_not_supported");
  }

  if (input.kind === "player_of_month") {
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
    voteMode: "anonymous",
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

export function validatePollOptions(options: readonly PollOptionInput[]) {
  if (options.length > MAX_CANDIDATES_PER_POLL) {
    throw new DomainError(400, "poll_candidates_count_invalid");
  }
  const seen = new Set<string>();
  return options.map((option) => {
    const playerId = "playerId" in option ? option.playerId.toLowerCase() : null;
    const label = "text" in option ? option.text.trim().normalize("NFC") : null;
    if (label === "") throw new DomainError(400, "poll_candidate_text_required");
    const key = playerId !== null ? `player:${playerId}` : `text:${label?.toLowerCase()}`;
    if (seen.has(key)) throw new DomainError(400, "poll_candidates_duplicated");
    seen.add(key);
    return { playerId, label };
  });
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
  awardable?: boolean;
}

/**
 * Applies winner-designation rules against the actual tally. A winner must come
 * from the leading tally and a zero-vote poll has no winner. On a tie the admin
 * may confirm either one of the tied candidates or *all* of them as shared
 * winners; picking a strict subset of a three-way tie is not an approved
 * outcome. Nothing is chosen automatically and no tally is rewritten. A zero-
 * vote poll may still publish its full zero-count results without winners via
 * the separate result-visibility operation.
 */
export function assertAnnouncementPolicy(
  tally: readonly CandidateTally[],
  requested: readonly string[],
): string[] {
  const totalVotes = tally.reduce((sum, entry) => sum + entry.votes, 0);
  if (totalVotes === 0) throw new DomainError(409, "poll_no_votes");
  const leaderVotes = Math.max(...tally.map((entry) => entry.votes));
  const leaders = tally.filter((entry) => entry.votes === leaderVotes && entry.awardable !== false)
    .map((entry) => entry.candidateId);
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
  scheduled_opens_at?: Date | string | null;
  closes_at: Date | string | null;
  candidates_frozen_at: Date | string | null;
  closed_at: Date | string | null;
  announced_at: Date | string | null;
  result_visibility?: "hidden" | "full" | "winners";
  recognition_match_ids?: string[] | null;
  recognition_scope_status?: "captured" | "incomplete_dates" | null;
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
    scheduledOpensAt: iso(row.scheduled_opens_at ?? null),
    closesAt: iso(row.closes_at),
    candidatesFrozenAt: iso(row.candidates_frozen_at),
    closedAt: iso(row.closed_at),
    announcedAt: iso(row.announced_at),
    resultVisibility: row.result_visibility ?? "hidden",
    recognitionMatchIds: row.recognition_match_ids ?? null,
    recognitionScopeStatus: row.recognition_scope_status ?? null,
    coverImageUrl: row.cover_image_url,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

export interface CandidateRowLike {
  id: string;
  player_id: string | null;
  display_name: string;
  sort_order: number;
  vote_count: number | string;
}

export function adminCandidateDto(row: CandidateRowLike): Omit<AdminPollCandidateDto, "position"> {
  return {
    id: row.id,
    playerId: row.player_id,
    displayName: row.display_name,
    sortOrder: row.sort_order,
    voteCount: Number(row.vote_count),
  };
}

/** Competition positions preserve tied places (e.g. 1, 2, 2, 4). */
function rankVotes<T extends { votes: number }>(entries: T[]) {
  const sorted = entries.sort((a, b) => b.votes - a.votes);
  const hasVotes = sorted.some(({ votes }) => votes > 0);
  let previousVotes: number | undefined;
  let position = 0;
  return sorted.map((entry, index) => {
    if (entry.votes !== previousVotes) position = index + 1;
    previousVotes = entry.votes;
    return { ...entry, position: hasVotes ? position : null };
  });
}

export function adminPollDto(
  row: PollRowLike,
  candidates: Omit<AdminPollCandidateDto, "position">[],
  winners: AdminPollDto["winners"],
): AdminPollDto {
  const totalVotes = candidates.reduce((sum, candidate) => sum + candidate.voteCount, 0);
  const ranked = rankVotes(candidates.map(({ id, voteCount }) => ({ id, votes: voteCount })));
  const positions = new Map(ranked.map(({ id, position }) => [id, position]));
  return {
    ...pollDto(row),
    candidates: candidates.map((candidate) => ({ ...candidate, position: positions.get(candidate.id) ?? null })),
    winners,
    totalVotes,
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
  if (row.status !== "announced" || row.result_visibility === "hidden") {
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
    results: row.result_visibility === "winners" ? [] : rankVotes(candidates.map((candidate, index) => ({
      candidateId: candidate.id,
      playerId: candidate.player_id,
      displayName: candidate.display_name,
      votes: counts[index] ?? 0,
      share: shares[index] ?? 0,
    }))),
    totalVotes: row.result_visibility === "winners" ? 0 : counts.reduce((sum, value) => sum + value, 0),
  };
}
