import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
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
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { eligiblePollCandidateIds } from "./poll-eligibility.js";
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
import { appendAudit, inTransaction, type AdminActor } from "./shared.js";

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

export class PollsService {
  constructor(private readonly pool: Pool) {}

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
