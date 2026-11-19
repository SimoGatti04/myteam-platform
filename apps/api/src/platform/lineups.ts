import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  LineupEligibilityDto,
  LineupPlayerDto,
  LineupSourceKind,
  MatchLineupDto,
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
  revision: number;
  source_kind: LineupSourceKind;
  recorded_by: string;
  reason: string | null;
  created_at: Date | string;
}

interface LineupEntryRow extends QueryResultRow {
  player_id: string;
  display_name: string;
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

function toHeaderDto(row: LineupHeaderRow, players: LineupPlayerDto[]): MatchLineupDto {
  return {
    matchId: row.match_id,
    revision: row.revision,
    sourceKind: row.source_kind,
    recordedBy: row.recorded_by,
    reason: row.reason,
    createdAt: toIso(row.created_at),
    players,
  };
}

async function loadCurrentLineup(input: {
  client: Pool | PoolClient;
  matchId: string;
}): Promise<MatchLineupDto | null> {
  const header = await input.client.query<LineupHeaderRow>(
    `SELECT id, match_id, revision, source_kind, recorded_by, reason, created_at
     FROM match_lineups
     WHERE match_id = $1
     ORDER BY revision DESC
     LIMIT 1`,
    [input.matchId],
  );
  const row = header.rows[0];
  if (!row) return null;

  const entries = await input.client.query<LineupEntryRow>(
    `SELECT e.player_id, p.display_name
     FROM match_lineup_entries e
     JOIN players p ON p.id = e.player_id
     WHERE e.lineup_id = $1
     ORDER BY e.sort_order, e.player_id`,
    [row.id],
  );
  return toHeaderDto(
    row,
    entries.rows.map((entry) => ({ id: entry.player_id, displayName: entry.display_name })),
  );
}

export async function getMatchLineup(pool: Pool, matchId: string): Promise<MatchLineupDto | null> {
  return loadCurrentLineup({ client: pool, matchId });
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
    const match = await client.query<{ id: string }>(
      "SELECT id FROM matches WHERE id = $1 FOR UPDATE",
      [input.matchId],
    );
    if (match.rowCount === 0) throw new DomainError(404, "match_not_found");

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
             WHERE lineup_id = $1 ORDER BY sort_order, player_id`,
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
      await client.query(
        `INSERT INTO match_lineup_entries (lineup_id, match_id, player_id, sort_order)
         VALUES ($1, $2, $3, $4)`,
        [lineupId, input.matchId, playerId, index],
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
         )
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
