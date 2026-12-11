import { randomUUID } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import type {
  AdminCompetitionParticipantsDto,
  AdminMatchesQuery,
  CompetitionClockSettings,
  CompetitionCreateRequest,
  CompetitionDto,
  MatchCreateRequest,
  MatchDto,
  MatchRescheduleRequest,
  MatchSchedulePatchRequest,
  PublicMatchDto,
  PublicMatchesDto,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { isValidCalendarDate } from "../domain/roster-membership-validation.js";
import { lockMatchIdentityCandidate } from "./match-identity-lock.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";
import {
  MATCH_DETAIL_COLUMNS,
  MATCH_DETAIL_JOINS,
  PUBLIC_MATCH_DETAIL_COLUMNS,
  PUBLIC_MATCH_DETAIL_JOINS,
  appendAudit,
  changesBetween,
  inTransaction,
  markAdminFieldAuthority,
  matchDto,
  publicMatchDto,
  readMatchDto,
  textOrNull,
  toDateTime,
  validateMatchSchedule,
  type AdminActor,
  type CompetitionParticipantRow,
  type MatchRow,
  type PublicMatchRow,
} from "./shared.js";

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

export class MatchesCompetitionsService {
  constructor(private readonly pool: Pool) {}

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
}
