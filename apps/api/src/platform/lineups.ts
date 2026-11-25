import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  LineupEligibilityDto,
  LineupPlayerDto,
  LineupSourceKind,
  MatchLineupDto,
  MatchLineupEntryDto,
  MatchLineupPatchRequest,
  MatchLineupInitializeResultDto,
} from "@myteam/contracts";
import { DomainError } from "./errors.js";
import { assertLiveSportWriteAllowed } from "../persistence/live-session-fence.js";
import type { LiveSessionOwnership } from "../domain/live-session-ownership.js";

/**
 * Match lineups are an independent fact: a player listed for a match is not
 * thereby an actual participant and no appearance/minute statistic may be
 * derived from this table. Roster membership is only a selection aid for the
 * admin UI and is intentionally not enforced here, so historical lineups keep
 * former players and re-entering players without rewriting identity.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LINEUP_SOURCE_KINDS: ReadonlySet<string> = new Set([
  "admin_entry",
  "admin_correction",
  "external_official",
  "external_unofficial",
  "ios",
]);

export interface LineupActor {
  subject: string;
}

export interface ReplaceMatchLineupInput {
  matchId: string;
  playerIds: string[];
  expectedRevision: number;
  actor: LineupActor;
  sourceKind?: LineupSourceKind;
  reason?: string | null;
  liveProof?: LiveSessionOwnership | null;
}

interface MatchRow extends QueryResultRow {
  id: string;
  is_official: boolean;
  status: string;
  competition_is_official: boolean | null;
}

interface LineupHeaderRow extends QueryResultRow {
  id: string;
  match_id: string;
  season_id: string;
  revision: number;
  source_kind: LineupSourceKind;
  recorded_by: string;
  reason: string | null;
  created_at: Date | string;
}

interface LineupEntryRow extends QueryResultRow {
  subject_id: string;
  player_id: string | null;
  display_name: string;
  extra_first_name: string | null;
  extra_last_name: string | null;
  present: boolean;
  starter: boolean;
  jersey_number: number | null;
  suggested_jersey_number: number | null;
}

export interface LineupPlayerRow extends QueryResultRow {
  id: string;
  display_name: string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Normalizes and validates a manual lineup selection. Order is preserved.
 * Duplicate identities are rejected instead of being silently collapsed:
 * a lineups payload is a set and an ambiguous input is a caller bug.
 */
export function normalizeLineupPlayerIds(playerIds: readonly string[]): string[] {
  if (playerIds.length === 0) throw new DomainError(400, "lineup_players_required");
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const playerId of playerIds) {
    if (typeof playerId !== "string" || !UUID_PATTERN.test(playerId)) {
      throw new DomainError(400, "lineup_player_id_invalid");
    }
    if (seen.has(playerId)) throw new DomainError(400, "lineup_player_duplicated");
    seen.add(playerId);
    normalized.push(playerId);
  }
  return normalized;
}

function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function validateLineupPeriod(periodStart: string, periodEnd: string): void {
  if (!isCalendarDate(periodStart)) throw new DomainError(400, "poll_period_start_invalid");
  if (!isCalendarDate(periodEnd)) throw new DomainError(400, "poll_period_end_invalid");
  if (periodStart > periodEnd) throw new DomainError(400, "poll_period_invalid");
}

/**
 * Explicit guard for opening a POTM/POM poll: incomplete lineup coverage must
 * be completed first, so a partial union cannot silently become the official
 * candidate set. Callers decide when to apply it; it never selects candidates.
 */
export function assertLineupCoverageComplete(eligibility: LineupEligibilityDto): void {
  if (!eligibility.complete) throw new DomainError(409, "poll_eligibility_incomplete");
}

/**
 * Manual selection guard. It never adds, ranks or picks candidates: it only
 * verifies that the admin's explicit ids are a non-empty subset of the
 * persisted-lineup eligibility set.
 */
export function validateManualCandidateSelection(
  eligibility: LineupEligibilityDto,
  selectedPlayerIds: readonly string[],
): string[] {
  if (eligibility.eligiblePlayers.length === 0) {
    throw new DomainError(409, "poll_eligibility_unavailable");
  }
  const selected = normalizeLineupPlayerIds(selectedPlayerIds);
  const eligible = new Set(eligibility.eligiblePlayers.map((player) => player.id));
  for (const playerId of selected) {
    if (!eligible.has(playerId)) throw new DomainError(409, "poll_candidate_not_eligible");
  }
  return selected;
}

function toPlayerDto(row: LineupPlayerRow): LineupPlayerDto {
  return { id: row.id, displayName: row.display_name };
}

function toHeaderDto(
  row: LineupHeaderRow,
  players: LineupPlayerDto[],
  entries: MatchLineupEntryDto[],
  availablePlayers: MatchLineupDto["availablePlayers"],
): MatchLineupDto {
  return {
    matchId: row.match_id,
    revision: row.revision,
    sourceKind: row.source_kind,
    recordedBy: row.recorded_by,
    reason: row.reason,
    createdAt: toIso(row.created_at),
    players,
    entries,
    availablePlayers,
  };
}

async function loadCurrentLineup(input: {
  client: Pool | PoolClient;
  matchId: string;
}): Promise<MatchLineupDto | null> {
  const header = await input.client.query<LineupHeaderRow>(
    `SELECT l.id, l.match_id, m.season_id, l.revision, l.source_kind, l.recorded_by, l.reason, l.created_at
     FROM match_lineups l
     JOIN matches m ON m.id = l.match_id
     WHERE l.match_id = $1
     ORDER BY l.revision DESC
     LIMIT 1`,
    [input.matchId],
  );
  const row = header.rows[0];
  if (!row) return null;

  const entries = await input.client.query<LineupEntryRow>(
    `SELECT s.id AS subject_id, s.player_id,
            COALESCE(p.display_name, s.extra_first_name || ' ' || s.extra_last_name) AS display_name,
            s.extra_first_name, s.extra_last_name, e.present, e.starter,
            e.jersey_number, s.suggested_jersey_number
     FROM match_lineup_entries e
     JOIN match_lineup_subjects s ON s.id = e.subject_id AND s.match_id = e.match_id
     LEFT JOIN players p ON p.id = s.player_id
     WHERE e.lineup_id = $1
     ORDER BY e.sort_order, e.subject_id`,
    [row.id],
  );
  const available = await input.client.query<{ player_id: string; display_name: string; jersey_number: number | null }>(
    `SELECT rm.player_id, p.display_name, rm.jersey_number
     FROM season_roster_memberships rm
     JOIN players p ON p.id = rm.player_id
     WHERE rm.season_id = $1
       AND rm.active_until IS NULL
       AND rm.archived_at IS NULL
     ORDER BY p.display_name, p.id`,
    [row.season_id],
  );
  return toHeaderDto(
    row,
    entries.rows.filter((entry) => entry.player_id !== null).map((entry) => ({ id: entry.player_id!, displayName: entry.display_name })),
    entries.rows.map((entry) => ({
      subjectId: entry.subject_id,
      playerId: entry.player_id,
      displayName: entry.display_name,
      extra: entry.player_id === null ? { firstName: entry.extra_first_name!, lastName: entry.extra_last_name! } : null,
      present: entry.present,
      starter: entry.starter,
      jerseyNumber: entry.jersey_number,
      suggestedJerseyNumber: entry.suggested_jersey_number,
      needsNumberResolution: entry.suggested_jersey_number !== null && entry.jersey_number === null,
    })),
    available.rows.map((player) => ({
      playerId: player.player_id,
      displayName: player.display_name,
      jerseyNumber: player.jersey_number,
    })),
  );
}

export async function getMatchLineup(pool: Pool, matchId: string): Promise<MatchLineupDto | null> {
  return loadCurrentLineup({ client: pool, matchId });
}

export async function initializeMatchLineup(
  pool: Pool,
  input: { matchId: string; actor: LineupActor; liveProof?: LiveSessionOwnership | null },
): Promise<MatchLineupInitializeResultDto> {
  return withTransaction(pool, async (client) => {
    await assertLiveSportWriteAllowed(client, input.matchId, input.liveProof ?? null);
    const match = await client.query<{
      id: string; season_id: string; home_participant_id: string | null;
      away_participant_id: string | null; our_participant_id: string | null;
    }>(
      `SELECT m.id, m.season_id, m.home_participant_id, m.away_participant_id, c.our_participant_id
       FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.id = $1 FOR UPDATE OF m`, [input.matchId],
    );
    const identity = match.rows[0];
    if (!identity) throw new DomainError(404, "match_not_found");
    if (identity.home_participant_id !== null && identity.away_participant_id !== null &&
        identity.our_participant_id !== identity.home_participant_id && identity.our_participant_id !== identity.away_participant_id) {
      throw new DomainError(409, "third_party_match_has_no_lineup");
    }
    const existing = await loadCurrentLineup({ client, matchId: input.matchId });
    if (existing) return { ...existing, initialized: false };

    const roster = await client.query<{ player_id: string; jersey_number: number | null; jersey_count: number }>(
      `SELECT player_id, jersey_number,
              CASE WHEN jersey_number IS NULL THEN 0 ELSE count(*) OVER (PARTITION BY jersey_number)::int END AS jersey_count
       FROM season_roster_memberships
       WHERE season_id = $1 AND active_until IS NULL AND archived_at IS NULL
       ORDER BY player_id`, [identity.season_id],
    );
    const lineupId = randomUUID();
    await client.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, 1, 'admin_entry', $3, 'Initial snapshot from season roster')`,
      [lineupId, input.matchId, input.actor.subject],
    );
    for (const [sortOrder, member] of roster.rows.entries()) {
      const subjectId = randomUUID();
      await client.query(
        `INSERT INTO match_lineup_subjects (id, match_id, player_id, suggested_jersey_number)
         VALUES ($1, $2, $3, $4)`,
        [subjectId, input.matchId, member.player_id, member.jersey_number],
      );
      await client.query(
        `INSERT INTO match_lineup_entries
          (lineup_id, match_id, player_id, subject_id, sort_order, present, starter, jersey_number)
         VALUES ($1, $2, $3, $4, $5, true, false, $6)`,
        [lineupId, input.matchId, member.player_id, subjectId, sortOrder,
          member.jersey_count === 1 ? member.jersey_number : null],
      );
    }
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
       VALUES ($1, 'match_lineup', $2, 'match_lineup_initialize', 'admin_entry', $3,
               'Initial snapshot from season roster', $4::jsonb)`,
      [randomUUID(), lineupId, input.actor.subject, JSON.stringify({
        matchId: input.matchId, seasonId: identity.season_id,
        playerIds: roster.rows.map((member) => member.player_id),
      })],
    );
    const created = await loadCurrentLineup({ client, matchId: input.matchId });
    if (!created) throw new Error("Initialized lineup was not persisted");
    return { ...created, initialized: true };
  });
}

export async function patchMatchLineup(
  pool: Pool,
  input: {
    matchId: string; expectedRevision: number; changes: MatchLineupPatchRequest["changes"];
    addPlayers?: MatchLineupPatchRequest["addPlayers"];
    addExtras?: MatchLineupPatchRequest["addExtras"]; actor: LineupActor;
    reason?: string | null; liveProof?: LiveSessionOwnership | null;
  },
): Promise<MatchLineupDto> {
  const reason = input.reason?.trim() || null;
  if (reason && reason.length > 500) throw new DomainError(400, "lineup_reason_too_long");
  if (input.changes.length === 0 && (input.addPlayers?.length ?? 0) === 0 && (input.addExtras?.length ?? 0) === 0) {
    throw new DomainError(400, "lineup_patch_empty");
  }
  return withTransaction(pool, async (client) => {
    await assertLiveSportWriteAllowed(client, input.matchId, input.liveProof ?? null);
    const match = await client.query<{
      id: string; season_id: string; home_participant_id: string | null; away_participant_id: string | null; our_participant_id: string | null;
    }>(
      `SELECT m.id, m.season_id, m.home_participant_id, m.away_participant_id, c.our_participant_id
       FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.id = $1 FOR UPDATE OF m`, [input.matchId],
    );
    if (!match.rowCount) throw new DomainError(404, "match_not_found");
    const identity = match.rows[0]!;
    if (identity.home_participant_id !== null && identity.away_participant_id !== null &&
        identity.our_participant_id !== identity.home_participant_id && identity.our_participant_id !== identity.away_participant_id) {
      throw new DomainError(409, "third_party_match_has_no_lineup");
    }
    const current = await client.query<{ id: string; revision: number }>(
      "SELECT id, revision FROM match_lineups WHERE match_id = $1 ORDER BY revision DESC LIMIT 1", [input.matchId],
    );
    const previous = current.rows[0];
    if (!previous || previous.revision !== input.expectedRevision) throw new DomainError(409, "lineup_revision_conflict");
    const entries = await client.query<{
      subject_id: string; player_id: string | null; extra_first_name: string | null; extra_last_name: string | null;
      present: boolean; starter: boolean; jersey_number: number | null;
    }>(
      `SELECT e.subject_id, s.player_id, s.extra_first_name, s.extra_last_name, e.present, e.starter, e.jersey_number
       FROM match_lineup_entries e JOIN match_lineup_subjects s ON s.id = e.subject_id
       WHERE e.lineup_id = $1 ORDER BY e.sort_order`, [previous.id],
    );
    const byId = new Map(entries.rows.map((entry) => [entry.subject_id, { ...entry }]));
    const changedIds = new Set<string>();
    const removedSubjects = new Set<string>();
    for (const change of input.changes) {
      if (changedIds.has(change.subjectId)) throw new DomainError(400, "lineup_subject_duplicated");
      changedIds.add(change.subjectId);
      const entry = byId.get(change.subjectId);
      if (!entry) throw new DomainError(404, "lineup_subject_not_found");
      const wasPresent = entry.present;
      if (change.present !== undefined) entry.present = change.present;
      if (change.starter !== undefined) entry.starter = change.starter;
      if (change.jerseyNumber !== undefined) entry.jersey_number = change.jerseyNumber;
      if (entry.starter && !entry.present) throw new DomainError(400, "lineup_starter_must_be_present");
      if (wasPresent && change.present === false) removedSubjects.add(change.subjectId);
    }
    const addedPlayerEntries: Array<{
      subjectId: string; playerId: string; present: boolean; starter: boolean; jerseyNumber: number | null;
    }> = [];
    const addPlayerIds = (input.addPlayers ?? []).map((player) => player.playerId);
    if (new Set(addPlayerIds).size !== addPlayerIds.length) {
      throw new DomainError(400, "lineup_player_duplicated");
    }
    if (addPlayerIds.length > 0) {
      const roster = await client.query<{ player_id: string; jersey_number: number | null }>(
        `SELECT player_id, jersey_number
         FROM season_roster_memberships
         WHERE season_id = $1
           AND player_id = ANY($2::uuid[])
           AND active_until IS NULL
           AND archived_at IS NULL`,
        [identity.season_id, addPlayerIds],
      );
      const rosterById = new Map(roster.rows.map((member) => [member.player_id, member]));
      if (rosterById.size !== addPlayerIds.length) {
        throw new DomainError(409, "lineup_player_not_in_roster");
      }
      const byPlayerId = new Map(
        [...byId.values()]
          .filter((entry) => entry.player_id !== null)
          .map((entry) => [entry.player_id!, entry] as const),
      );
      for (const add of input.addPlayers!) {
        const existing = byPlayerId.get(add.playerId);
        if (existing) {
          if (add.present !== undefined) existing.present = add.present;
          if (add.starter !== undefined) existing.starter = add.starter;
          if (add.jerseyNumber !== undefined) existing.jersey_number = add.jerseyNumber;
          if (existing.starter && !existing.present) throw new DomainError(400, "lineup_starter_must_be_present");
          continue;
        }
        const rosterEntry = rosterById.get(add.playerId)!;
        const subject = await client.query<{ id: string }>(
          `INSERT INTO match_lineup_subjects (id, match_id, player_id, suggested_jersey_number)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (match_id, player_id) WHERE player_id IS NOT NULL
           DO UPDATE SET suggested_jersey_number = COALESCE(match_lineup_subjects.suggested_jersey_number, EXCLUDED.suggested_jersey_number)
           RETURNING id`,
          [randomUUID(), input.matchId, add.playerId, rosterEntry.jersey_number],
        );
        const entry = {
          subject_id: subject.rows[0]!.id,
          player_id: add.playerId,
          extra_first_name: null,
          extra_last_name: null,
          present: add.present ?? true,
          starter: add.starter ?? false,
          jersey_number: add.jerseyNumber !== undefined ? add.jerseyNumber : rosterEntry.jersey_number,
        };
        if (entry.starter && !entry.present) throw new DomainError(400, "lineup_starter_must_be_present");
        byId.set(entry.subject_id, entry);
        byPlayerId.set(add.playerId, entry);
        addedPlayerEntries.push({
          subjectId: entry.subject_id,
          playerId: add.playerId,
          present: entry.present,
          starter: entry.starter,
          jerseyNumber: entry.jersey_number,
        });
      }
    }
    const seenNumbers = new Set<number>();
    for (const entry of byId.values()) {
      if (entry.jersey_number === null) continue;
      if (seenNumbers.has(entry.jersey_number)) throw new DomainError(409, "lineup_jersey_number_conflict");
      seenNumbers.add(entry.jersey_number);
    }
    for (const extra of input.addExtras ?? []) {
      const firstName = extra.firstName.trim();
      const lastName = extra.lastName.trim();
      if (!firstName || !lastName) throw new DomainError(400, "lineup_extra_name_required");
      if (extra.jerseyNumber !== undefined && extra.jerseyNumber !== null) {
        if (seenNumbers.has(extra.jerseyNumber)) throw new DomainError(409, "lineup_jersey_number_conflict");
        seenNumbers.add(extra.jerseyNumber);
      }
    }
    const revision = previous.revision + 1;
    const lineupId = randomUUID();
    await client.query(
      `INSERT INTO match_lineups (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, $3, 'admin_correction', $4, $5)`,
      [lineupId, input.matchId, revision, input.actor.subject, reason],
    );
    let order = 0;
    for (const entry of byId.values()) {
      await client.query(
        `INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, subject_id, sort_order, present, starter, jersey_number)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [lineupId, input.matchId, entry.player_id, entry.subject_id, order++, entry.present, entry.starter, entry.jersey_number],
      );
    }
    for (const extra of input.addExtras ?? []) {
      const subjectId = randomUUID();
      await client.query(
        `INSERT INTO match_lineup_subjects (id, match_id, extra_first_name, extra_last_name, suggested_jersey_number)
         VALUES ($1, $2, $3, $4, $5)`,
        [subjectId, input.matchId, extra.firstName.trim(), extra.lastName.trim(), extra.jerseyNumber ?? null],
      );
      await client.query(
        `INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, subject_id, sort_order, present, starter, jersey_number)
         VALUES ($1, $2, NULL, $3, $4, true, false, $5)`,
        [lineupId, input.matchId, subjectId, order++, extra.jerseyNumber ?? null],
      );
    }
    if (removedSubjects.size > 0) {
      const subjectIds = [...removedSubjects];
      // Removing a convocato also removes match-specific participation data.
      // Event rows remain separate sports history and are not rewritten here.
      const intervals = await client.query(
        `DELETE FROM match_participation_intervals
         WHERE match_id=$1 AND lineup_subject_id = ANY($2::uuid[])`,
        [input.matchId, subjectIds],
      );
      const facts = await client.query(
        `DELETE FROM match_participation_facts
         WHERE match_id=$1 AND lineup_subject_id = ANY($2::uuid[])`,
        [input.matchId, subjectIds],
      );
      await client.query(
        `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
         VALUES ($1, 'match_lineup', $2, 'match_lineup_participation_cleared', 'admin_correction', $3, $4, $5::jsonb)`,
        [randomUUID(), lineupId, input.actor.subject, reason, JSON.stringify({
          subjectIds,
          deletedIntervals: intervals.rowCount ?? 0,
          deletedFacts: facts.rowCount ?? 0,
        })],
      );
    }
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
       VALUES ($1, 'match_lineup', $2, 'match_lineup_patch', 'admin_correction', $3, $4, $5::jsonb)`,
      [randomUUID(), lineupId, input.actor.subject, reason, JSON.stringify({
        revision: { before: previous.revision, after: revision },
        entries: input.changes,
        addedPlayers: addedPlayerEntries,
        addedExtras: (input.addExtras ?? []).map((extra) => ({
          firstName: extra.firstName.trim(), lastName: extra.lastName.trim(), jerseyNumber: extra.jerseyNumber ?? null,
        })),
      })],
    );
    const result = await loadCurrentLineup({ client, matchId: input.matchId });
    if (!result) throw new Error("Lineup revision missing after insert");
    return result;
  });
}

async function withTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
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

async function withReadSnapshot<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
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

/**
 * Persists a new immutable lineup revision and its audit event. The match row
 * lock serializes concurrent saves so revisions cannot collide.
 */
export async function replaceMatchLineup(
  pool: Pool,
  input: ReplaceMatchLineupInput,
): Promise<MatchLineupDto> {
  const playerIds = normalizeLineupPlayerIds(input.playerIds);
  const sourceKind = input.sourceKind ?? "admin_entry";
  if (!LINEUP_SOURCE_KINDS.has(sourceKind)) throw new DomainError(400, "lineup_source_kind_invalid");
  const reason = input.reason?.trim() || null;
  if (reason !== null && reason.length > 500) throw new DomainError(400, "lineup_reason_too_long");

  return withTransaction(pool, async (client) => {
    // D4: a lineup write to the match owning the active LIVE requires that
    // session's proof; legacy admin routes carry none, so this fails closed.
    await assertLiveSportWriteAllowed(client, input.matchId, input.liveProof ?? null);
    const match = await client.query<{
      id: string;
      opponent_id: string | null;
      home_participant_id: string | null;
      away_participant_id: string | null;
      our_participant_id: string | null;
    }>(
      `SELECT m.id, m.opponent_id, m.home_participant_id, m.away_participant_id, c.our_participant_id
       FROM matches m LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.id = $1 FOR UPDATE OF m`,
      [input.matchId],
    );
    if (match.rowCount === 0) throw new DomainError(404, "match_not_found");
    const matchIdentity = match.rows[0]!;
    if (matchIdentity.home_participant_id !== null && matchIdentity.away_participant_id !== null &&
        matchIdentity.our_participant_id !== matchIdentity.home_participant_id &&
        matchIdentity.our_participant_id !== matchIdentity.away_participant_id) {
      throw new DomainError(409, "third_party_match_has_no_lineup");
    }

    const players = await client.query<{ id: string }>(
      "SELECT id FROM players WHERE id = ANY($1::uuid[])",
      [playerIds],
    );
    if (players.rowCount !== playerIds.length) throw new DomainError(404, "player_not_found");

    const previous = await client.query<{ id: string; revision: number }>(
      `SELECT id, revision
       FROM match_lineups
       WHERE match_id = $1
       ORDER BY revision DESC
       LIMIT 1`,
      [input.matchId],
    );
    const previousRow = previous.rows[0];
    if ((previousRow?.revision ?? 0) !== input.expectedRevision) {
      throw new DomainError(409, "lineup_revision_conflict");
    }
    const previousPlayerIds = previousRow
      ? (
          await client.query<{ player_id: string }>(
          `SELECT player_id FROM match_lineup_entries
             WHERE lineup_id = $1 AND player_id IS NOT NULL ORDER BY sort_order, player_id`,
            [previousRow.id],
          )
        ).rows.map((row) => row.player_id)
      : [];
    const revision = (previousRow?.revision ?? 0) + 1;
    const lineupId = randomUUID();

    await client.query(
      `INSERT INTO match_lineups
        (id, match_id, revision, source_kind, recorded_by, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [lineupId, input.matchId, revision, sourceKind, input.actor.subject, reason],
    );
    for (const [index, playerId] of playerIds.entries()) {
      const subject = await client.query<{ id: string }>(
        `INSERT INTO match_lineup_subjects (id, match_id, player_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (match_id, player_id) WHERE player_id IS NOT NULL
         DO UPDATE SET player_id = EXCLUDED.player_id
         RETURNING id`,
        [randomUUID(), input.matchId, playerId],
      );
      const subjectId = subject.rows[0]!.id;
      await client.query(
        `UPDATE match_lineup_subjects subject
         SET suggested_jersey_number = membership.jersey_number
         FROM matches match
         LEFT JOIN LATERAL (
           SELECT jersey_number FROM season_roster_memberships
           WHERE season_id = match.season_id AND player_id = $2 AND archived_at IS NULL
           ORDER BY active_until NULLS FIRST, active_from DESC, id DESC LIMIT 1
         ) membership ON true
         WHERE match.id = $1 AND subject.id = $3 AND subject.suggested_jersey_number IS NULL`,
        [input.matchId, playerId, subjectId],
      );
      await client.query(
        `INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, subject_id, sort_order, present, starter)
         VALUES ($1, $2, $3, $4, $5, true, false)`,
        [lineupId, input.matchId, playerId, subjectId, index],
      );
    }

    await client.query(
      `INSERT INTO audit_events
        (id, entity_type, entity_id, operation, source_kind, actor_subject, reason, changes)
       VALUES ($1, 'match_lineup', $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        randomUUID(),
        lineupId,
        previousRow ? "match_lineup_replace" : "match_lineup_create",
        sourceKind,
        input.actor.subject,
        reason,
        JSON.stringify({
          matchId: { before: null, after: input.matchId },
          revision: { before: previousRow?.revision ?? null, after: revision },
          playerIds: { before: previousPlayerIds, after: playerIds },
        }),
      ],
    );

    const created = await loadCurrentLineup({ client, matchId: input.matchId });
    if (!created) throw new Error("Lineup insert returned no row");
    return created;
  });
}

/**
 * POTM: players listed in the current lineup of this exact match. Official
 * matches only; a cancelled match is never eligible. Missing lineups fail
 * closed (empty candidate set), never fall back to the season roster.
 */
export async function getPotmLineupEligibility(
  pool: Pool,
  matchId: string,
): Promise<LineupEligibilityDto> {
  return withReadSnapshot(pool, async (client) => {
    const matchResult = await client.query<MatchRow>(
      `SELECT m.id, m.is_official, m.status, c.is_official AS competition_is_official
       FROM matches m
       LEFT JOIN competitions c ON c.id = m.competition_id
       WHERE m.id = $1`,
      [matchId],
    );
    const match = matchResult.rows[0];
    if (!match) throw new DomainError(404, "match_not_found");
    if (match.status === "cancelled") throw new DomainError(409, "poll_match_cancelled");
    if (!match.is_official || match.competition_is_official === false) {
      throw new DomainError(409, "poll_match_not_official");
    }

    const players = await client.query<LineupPlayerRow>(
      `SELECT DISTINCT p.id, p.display_name
       FROM match_lineups ml
       JOIN match_lineup_entries e ON e.lineup_id = ml.id
       JOIN players p ON p.id = e.player_id
       WHERE ml.match_id = $1
         AND ml.revision = (
           SELECT max(current.revision) FROM match_lineups current WHERE current.match_id = ml.match_id
         ) AND e.present = true AND e.player_id IS NOT NULL
       ORDER BY p.display_name, p.id`,
      [matchId],
    );
    const hasLineup = players.rows.length > 0;
    return {
      eligiblePlayers: players.rows.map(toPlayerDto),
      consideredMatchIds: [matchId],
      matchesWithLineup: hasLineup ? [matchId] : [],
      missingLineupMatchIds: hasLineup ? [] : [matchId],
      complete: hasLineup,
    };
  });
}

/**
 * POM: union of current lineups for all official matches whose effective
 * schedule date falls inside the explicit inclusive period. Friendlies,
 * cancelled/postponed/to-be-scheduled matches and matches outside the period
 * are excluded. Scheduled-but-not-yet-played official matches inside the
 * period are included when a lineup already exists. Results are deduplicated
 * by permanent player id.
 *
 * The effective date is currently derived from matches.scheduled_at in UTC
 * because the model does not yet store a per-match local date/timezone.
 */
export async function getPlayerOfMonthLineupEligibility(
  pool: Pool,
  periodStart: string,
  periodEnd: string,
): Promise<LineupEligibilityDto> {
  validateLineupPeriod(periodStart, periodEnd);

  return withReadSnapshot(pool, async (client) => {
    const matches = await client.query<{ id: string; has_lineup: boolean }>(
      `WITH relevant_matches AS (
         SELECT m.id,
                EXISTS (
                  SELECT 1 FROM match_lineups ml WHERE ml.match_id = m.id
                ) AS has_lineup
         FROM matches m
         LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.is_official = true
           AND (m.competition_id IS NULL OR c.is_official = true)
           AND m.status IN ('scheduled', 'completed')
           AND m.scheduled_at IS NOT NULL
           AND (m.scheduled_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
       )
       SELECT id, has_lineup FROM relevant_matches ORDER BY id`,
      [periodStart, periodEnd],
    );

    const players = await client.query<LineupPlayerRow>(
      `WITH relevant_matches AS (
         SELECT m.id
         FROM matches m
         LEFT JOIN competitions c ON c.id = m.competition_id
         WHERE m.is_official = true
           AND (m.competition_id IS NULL OR c.is_official = true)
           AND m.status IN ('scheduled', 'completed')
           AND m.scheduled_at IS NOT NULL
           AND (m.scheduled_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
       ),
       current_lineups AS (
         SELECT ml.id, ml.match_id
         FROM match_lineups ml
         JOIN relevant_matches rm ON rm.id = ml.match_id
         WHERE ml.revision = (
           SELECT max(current.revision) FROM match_lineups current WHERE current.match_id = ml.match_id
         )
       )
       SELECT DISTINCT p.id, p.display_name
       FROM current_lineups cl
       JOIN match_lineup_entries e ON e.lineup_id = cl.id
       JOIN players p ON p.id = e.player_id
       WHERE e.present = true AND e.player_id IS NOT NULL
       ORDER BY p.display_name, p.id`,
      [periodStart, periodEnd],
    );

    const consideredMatchIds = matches.rows.map((row) => row.id);
    const matchesWithLineup = matches.rows.filter((row) => row.has_lineup).map((row) => row.id);
    const missingLineupMatchIds = matches.rows.filter((row) => !row.has_lineup).map((row) => row.id);
    return {
      eligiblePlayers: players.rows.map(toPlayerDto),
      consideredMatchIds,
      matchesWithLineup,
      missingLineupMatchIds,
      complete: consideredMatchIds.length > 0 && missingLineupMatchIds.length === 0,
    };
  });
}
