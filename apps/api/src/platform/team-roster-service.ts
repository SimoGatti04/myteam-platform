import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  AdminPlayerReferenceGroup,
  AdminPlayerReferenceItem,
  AdminPlayerReferencesDto,
  AdminRosterMembershipsQuery,
  AdminTeamDto,
  OpponentCorrectionRequest,
  OpponentCreateRequest,
  OpponentDto,
  PlayerCorrectionRequest,
  PlayerCreateRequest,
  PlayerDto,
  PublicRosterDto,
  PublicTeamDto,
  RosterMembershipCorrectionRequest,
  RosterMembershipCreateRequest,
  RosterMembershipDto,
  RosterMembershipEndRequest,
  RosterMembershipJerseyUpdateRequest,
  RosterMembershipRestoreRequest,
  SeasonArchiveRequest,
  SeasonCreateRequest,
  SeasonDto,
  SeasonRenameRequest,
  SeasonReopenRequest,
  SeasonRosterInitializeRequest,
  SeasonRosterInitializeResult,
  SeasonStatus,
  TeamConfigurationRequest,
} from "@myteam/contracts";
import { DomainError, isPostgresErrorCode } from "./errors.js";
import { isValidCalendarDate } from "../domain/roster-membership-validation.js";
import {
  appendAudit,
  changesBetween,
  inTransaction,
  textOrNull,
  toDateTime,
  validateHttpsUrl,
  validateSocialProfileUrl,
  type AdminActor,
} from "./shared.js";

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

export class TeamRosterService {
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
}
