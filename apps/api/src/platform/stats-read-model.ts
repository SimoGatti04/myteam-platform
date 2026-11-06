import type { QueryResultRow } from "pg";
import {
  adaptAward,
  aggregateAllStats,
  type AggregatedStatsResult,
  type MatchStatus,
  type StatAward,
  type StatMatch,
  type StatMatchEvent,
  type StatsFilter,
} from "@myteam/stats";

/**
 * Read-only projection from the durable platform schema to the pure stats module.
 *
 * This module intentionally does not import the API service/routes and performs
 * SELECT queries only. Public functions are fail-closed in two layers:
 * - the singleton team profile (`id = 1`) must exist and be published;
 * - every public row must come from a published match.
 *
 * The team visibility check and every data query run in the same repeatable-read,
 * read-only snapshot. There is no public publication flag that a route, caller or
 * stray object property can disable.
 *
 * `loadAdminStatsSource` is a separate, explicitly named diagnostics API. It is
 * intended for an authenticated admin boundary and must never be mounted on a
 * public route.
 */

export interface StatsQueryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface StatsPoolClient extends StatsQueryable {
  release(): void;
}

export interface StatsPool extends StatsQueryable {
  connect(): Promise<StatsPoolClient>;
}

/**
 * Loads all SELECTs for one projection from a single repeatable-read,
 * read-only transaction. `BEGIN ... READ ONLY` is enforced even when the
 * caller passes a value that is structurally a PoolClient wrapped in a Pool-
 * compatible object; the loader only ever receives the acquired client.
 */
async function withConsistentSnapshot<T>(
  pool: StatsPool,
  operation: (snapshot: StatsQueryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Public filter contract. It deliberately has no `publishedOnly` field:
 * publication is a hard-coded public projection invariant.
 */
export interface StatsReadModelOptions {
  readonly includeFriendlies?: boolean;
  readonly seasonId?: string;
  readonly competitionId?: string;
}

export type PublicStatsFilter = StatsReadModelOptions;

export type PublicTeamVisibilityReason = "missing" | "unpublished";

/**
 * Internal reason for a fail-closed public projection. The public route maps
 * both reasons to the existing `public_team_not_found` response, while tests and
 * diagnostics can assert the precise cause.
 */
export class PublicTeamVisibilityError extends Error {
  readonly reason: PublicTeamVisibilityReason;

  constructor(reason: PublicTeamVisibilityReason) {
    super(`public stats unavailable: team_profile_${reason}`);
    this.name = "PublicTeamVisibilityError";
    this.reason = reason;
  }
}

export type ResultCoverage = "complete" | "partial" | "none";

export interface StatsReadModelDiagnostics {
  readonly matchesRead: number;
  readonly matchesWithResult: number;
  readonly matchesMissingResult: number;
  readonly matchesWithTeamEvents: number;
  readonly resultCoverage: ResultCoverage;
  /** The current durable schema has no confirmed-participation/lineup model. */
  readonly rosterCoverage: "not_modeled";
  readonly awardsCoverage: "announced_polls" | "not_available";
  readonly historicalAwardsCoverage: "not_modeled";
  readonly warnings: readonly StatsReadModelWarning[];
}

export type StatsReadModelWarning =
  | "lineups_not_modeled"
  | "appearances_event_derived_only"
  | "completed_matches_missing_result"
  | "poll_awards_tables_not_available"
  | "historical_awards_not_modeled";

export interface StatsSourceSnapshot {
  /**
   * Internal projection for tests and the aggregation boundary.
   * Do not return this object directly from a public API.
   */
  readonly matches: readonly StatMatch[];
  readonly awards: readonly StatAward[];
  readonly filter: StatsFilter;
  readonly diagnostics: StatsReadModelDiagnostics;
}

export interface PublicStatsQuality {
  readonly completedMatchesRead: number;
  readonly matchesWithResult: number;
  readonly matchesMissingResult: number;
  readonly resultCoverage: ResultCoverage;
  /** Presenze can only be inferred today from goals/cards, never from a lineup. */
  readonly appearances: "event_derived_only";
  readonly appearancesAreComplete: false;
  readonly rosterCoverage: "not_modeled";
  readonly awardsSource: "announced_polls" | "not_available";
  readonly historicalAwardsCoverage: "not_modeled";
  readonly warnings: readonly StatsReadModelWarning[];
}

export interface PublicStatsResult {
  readonly aggregate: AggregatedStatsResult;
  readonly quality: PublicStatsQuality;
}

interface TeamProfileVisibilityRow extends QueryResultRow {
  id: number;
  published_at: Date | string | null;
}

interface MatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  competition_id: string | null;
  is_official: boolean;
  status: MatchStatus;
  scheduled_at: Date | string | null;
  team_score: number | null;
  opponent_score: number | null;
}

interface TeamEventRow extends QueryResultRow {
  id: string;
  match_id: string;
  kind: string;
  team_side: string;
  player_id: string | null;
  player_name: string | null;
}

interface OptionalTablesRow extends QueryResultRow {
  polls: string | null;
  poll_candidates: string | null;
  poll_winners: string | null;
}

interface PollAwardRow extends QueryResultRow {
  poll_id: string;
  kind: string;
  match_id: string | null;
  player_id: string;
  player_name: string;
  match_season_id: string | null;
  period_season_id: string | null;
  winner_count: number;
}

type ProjectionScope = "public" | "admin";

function buildFilter(options: StatsReadModelOptions): StatsFilter {
  return {
    ...(options.includeFriendlies === true ? { includeFriendlies: true } : {}),
    ...(options.seasonId !== undefined ? { seasonId: options.seasonId } : {}),
    ...(options.competitionId !== undefined ? { competitionId: options.competitionId } : {}),
  };
}

function toIsoDateTime(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function isEventKind(value: string): value is StatMatchEvent["kind"] {
  return value === "goal" || value === "yellow_card" || value === "red_card";
}

function isTeamSide(value: string): value is StatMatchEvent["side"] {
  return value === "team" || value === "opponent";
}

function resultCoverage(matchesRead: number, matchesWithResult: number): ResultCoverage {
  if (matchesRead === 0 || matchesWithResult === 0) return "none";
  return matchesWithResult === matchesRead ? "complete" : "partial";
}

function publicationPredicate(scope: ProjectionScope): string {
  return scope === "public" ? "AND m.published_at IS NOT NULL" : "";
}

/**
 * Defense in depth: even if a future refactor accidentally skips the explicit
 * team visibility guard, no public row can be returned unless team_profile is
 * published in the same snapshot.
 */
function teamProfilePublicationPredicate(scope: ProjectionScope): string {
  return scope === "public"
    ? `AND EXISTS (
         SELECT 1
         FROM team_profile tp
         WHERE tp.id = 1 AND tp.published_at IS NOT NULL
       )`
    : "";
}

async function assertPublicTeamIsPublished(queryable: StatsQueryable): Promise<void> {
  const row = (
    await queryable.query<TeamProfileVisibilityRow>(
      `SELECT id, published_at
       FROM team_profile
       WHERE id = 1`,
    )
  ).rows[0];

  if (!row) throw new PublicTeamVisibilityError("missing");
  if (row.published_at === null) throw new PublicTeamVisibilityError("unpublished");
}

async function hasPollAwardTables(queryable: StatsQueryable): Promise<boolean> {
  const row = (
    await queryable.query<OptionalTablesRow>(
      `SELECT to_regclass('polls')::text AS polls,
              to_regclass('poll_candidates')::text AS poll_candidates,
              to_regclass('poll_winners')::text AS poll_winners`,
    )
  ).rows[0];
  return Boolean(row?.polls && row.poll_candidates && row.poll_winners);
}

async function loadPollAwards(
  queryable: StatsQueryable,
  options: StatsReadModelOptions,
  scope: ProjectionScope,
): Promise<StatAward[]> {
  const result = await queryable.query<PollAwardRow>(
    `SELECT p.id AS poll_id,
            p.kind,
            p.match_id,
            c.player_id,
            pl.display_name AS player_name,
            m.season_id AS match_season_id,
            s.id AS period_season_id,
            count(*) OVER (PARTITION BY p.id)::int AS winner_count
     FROM polls p
     JOIN poll_winners w ON w.poll_id = p.id
     JOIN poll_candidates c ON c.id = w.candidate_id AND c.poll_id = p.id
     JOIN players pl ON pl.id = c.player_id
     LEFT JOIN matches m ON m.id = p.match_id
     LEFT JOIN LATERAL (
       SELECT season.id
       FROM seasons season
       WHERE p.kind = 'player_of_month'
         AND p.period_start IS NOT NULL
         AND p.period_end IS NOT NULL
         AND p.period_start >= season.starts_on
         AND p.period_end <= season.ends_on
       ORDER BY season.starts_on DESC, season.id
       LIMIT 1
     ) s ON true
     WHERE p.status = 'announced'
       AND p.kind IN ('potm', 'player_of_month')
       ${teamProfilePublicationPredicate(scope)}
       ${scope === "public" ? "AND (m.id IS NULL OR m.published_at IS NOT NULL)" : ""}
       AND (
         p.kind <> 'potm'
         OR (
           m.id IS NOT NULL
           AND m.status = 'completed'
           AND m.is_official = true
           ${publicationPredicate(scope)}
         )
       )
       AND (
         $1::uuid IS NULL
         OR (p.kind = 'potm' AND m.season_id = $1::uuid)
         OR (p.kind = 'player_of_month' AND s.id = $1::uuid)
       )
       AND (
         $2::uuid IS NULL
         OR (p.kind = 'potm' AND m.competition_id = $2::uuid)
       )
     ORDER BY p.announced_at NULLS LAST, p.id, c.sort_order, c.id`,
    [options.seasonId ?? null, options.competitionId ?? null],
  );

  const awards: StatAward[] = [];
  for (const row of result.rows) {
    const kind = row.kind === "potm"
      ? "potm"
      : row.kind === "player_of_month"
        ? "player_of_month"
        : null;
    if (kind === null) continue;

    awards.push(adaptAward({
      id: `${row.poll_id}:${row.player_id}`,
      kind,
      player_id: row.player_id,
      player_name: row.player_name,
      match_id: row.match_id,
      season_id: row.match_season_id ?? row.period_season_id,
      is_historical: false,
      is_shared_winner: Number(row.winner_count) > 1,
      // The query above only admits officially announced POTM/POM awards.
      is_official_match: true,
    }));
  }
  return awards;
}

/**
 * Loads completed matches in the requested perimeter and projects only the
 * fields approved for the public boundary. Public callers always receive the
 * hard-coded published-match predicate; the separate admin diagnostic loader
 * is the only path that can read unpublished completed matches.
 *
 * Lineups/confirmed participation are not present in migrations 0001/0002, so
 * every match is marked `result_only`. A goal/card can still prove that a
 * player entered the pitch; a roster membership alone never can.
 */
async function loadStatsSourceWithQueryable(
  queryable: StatsQueryable,
  options: StatsReadModelOptions,
  scope: ProjectionScope,
): Promise<StatsSourceSnapshot> {
  if (scope === "public") {
    await assertPublicTeamIsPublished(queryable);
  }

  const includeFriendlies = options.includeFriendlies === true;
  const seasonId = options.seasonId ?? null;
  const competitionId = options.competitionId ?? null;

  const matchRows = (
    await queryable.query<MatchRow>(
      `SELECT m.id,
              m.season_id,
              m.competition_id,
              m.is_official,
              m.status,
              m.scheduled_at,
              r.team_score,
              r.opponent_score
       FROM matches m
       LEFT JOIN match_results r ON r.match_id = m.id
       WHERE m.status = 'completed'
         ${teamProfilePublicationPredicate(scope)}
         ${publicationPredicate(scope)}
         AND ($1::boolean = true OR m.is_official = true)
         AND ($2::uuid IS NULL OR m.season_id = $2::uuid)
         AND ($3::uuid IS NULL OR m.competition_id = $3::uuid)
       ORDER BY m.scheduled_at NULLS LAST, m.id`,
      [includeFriendlies, seasonId, competitionId],
    )
  ).rows;

  const eventRows = (
    await queryable.query<TeamEventRow>(
      `SELECT e.id,
              e.match_id,
              e.kind,
              e.team_side,
              e.player_id,
              p.display_name AS player_name
       FROM match_events e
       JOIN matches m ON m.id = e.match_id
       LEFT JOIN players p ON p.id = e.player_id
       WHERE e.team_side = 'team'
         AND m.status = 'completed'
         ${teamProfilePublicationPredicate(scope)}
         ${publicationPredicate(scope)}
         AND ($1::boolean = true OR m.is_official = true)
         AND ($2::uuid IS NULL OR m.season_id = $2::uuid)
         AND ($3::uuid IS NULL OR m.competition_id = $3::uuid)
       ORDER BY e.match_id, e.id`,
      [includeFriendlies, seasonId, competitionId],
    )
  ).rows;

  const eventsByMatch = new Map<string, StatMatchEvent[]>();
  for (const row of eventRows) {
    if (!isEventKind(row.kind) || !isTeamSide(row.team_side)) continue;
    const event: StatMatchEvent = {
      id: row.id,
      kind: row.kind,
      side: row.team_side,
      player: row.player_id === null
        ? null
        : { id: row.player_id, ...(row.player_name === null ? {} : { displayName: row.player_name }) },
    };
    const current = eventsByMatch.get(row.match_id);
    if (current) current.push(event);
    else eventsByMatch.set(row.match_id, [event]);
  }

  const matches: StatMatch[] = matchRows.map((row) => ({
    id: row.id,
    seasonId: row.season_id,
    competitionId: row.competition_id,
    isOfficial: row.is_official,
    status: row.status,
    teamScore: row.team_score,
    opponentScore: row.opponent_score,
    scheduledAt: toIsoDateTime(row.scheduled_at),
    events: eventsByMatch.get(row.id) ?? [],
    rosterEntries: [],
    rosterCoverage: "result_only",
  }));

  const pollAwardsAvailable = await hasPollAwardTables(queryable);
  const awards = pollAwardsAvailable
    ? await loadPollAwards(queryable, options, scope)
    : [];

  const matchesWithResult = matchRows.filter(
    (row) => row.team_score !== null && row.opponent_score !== null,
  ).length;
  const matchesMissingResult = matchRows.length - matchesWithResult;
  const matchesWithTeamEvents = matchRows.filter((row) => eventsByMatch.has(row.id)).length;
  const coverage = resultCoverage(matchRows.length, matchesWithResult);

  const warnings: StatsReadModelWarning[] = [
    "lineups_not_modeled",
    "historical_awards_not_modeled",
  ];
  if (matchesWithTeamEvents > 0) warnings.push("appearances_event_derived_only");
  if (matchesMissingResult > 0) warnings.push("completed_matches_missing_result");
  if (!pollAwardsAvailable) warnings.push("poll_awards_tables_not_available");

  return {
    matches,
    awards,
    filter: buildFilter(options),
    diagnostics: {
      matchesRead: matchRows.length,
      matchesWithResult,
      matchesMissingResult,
      matchesWithTeamEvents,
      resultCoverage: coverage,
      rosterCoverage: "not_modeled",
      awardsCoverage: pollAwardsAvailable ? "announced_polls" : "not_available",
      historicalAwardsCoverage: "not_modeled",
      warnings,
    },
  };
}

/**
 * Public source loader. The published-only predicates are not parameterized and
 * extra object properties (including a hostile `publishedOnly`) are ignored.
 * If team_profile is missing or unpublished, this rejects before reading any
 * match, event or award row.
 */
export async function loadStatsSource(
  pool: StatsPool,
  options: StatsReadModelOptions = {},
): Promise<StatsSourceSnapshot> {
  return withConsistentSnapshot(pool, (snapshot) =>
    loadStatsSourceWithQueryable(snapshot, options, "public"),
  );
}

/**
 * Internal admin diagnostics source. It is deliberately named differently from
 * the public loader and must be protected by the authenticated admin boundary
 * upstream. It is not mounted by the public stats route.
 */
export async function loadAdminStatsSource(
  pool: StatsPool,
  options: StatsReadModelOptions = {},
): Promise<StatsSourceSnapshot> {
  return withConsistentSnapshot(pool, (snapshot) =>
    loadStatsSourceWithQueryable(snapshot, options, "admin"),
  );
}

/**
 * Public aggregation boundary. No raw events, minutes or assists are returned.
 * The same team visibility and match publication rules as `loadStatsSource`
 * apply. When result/lineup coverage is incomplete,
 * `coverage.hasCompleteRosterCoverage` remains false; callers must label
 * confirmed appearances accordingly instead of presenting them as definitive
 * season totals.
 */
export async function loadPublicStats(
  pool: StatsPool,
  options: PublicStatsFilter = {},
): Promise<PublicStatsResult> {
  const source = await loadStatsSource(pool, options);
  const aggregate = aggregateAllStats(source.matches, source.awards, {
    filter: source.filter,
  });
  return {
    aggregate,
    quality: {
      completedMatchesRead: source.diagnostics.matchesRead,
      matchesWithResult: source.diagnostics.matchesWithResult,
      matchesMissingResult: source.diagnostics.matchesMissingResult,
      resultCoverage: source.diagnostics.resultCoverage,
      appearances: "event_derived_only",
      appearancesAreComplete: false,
      rosterCoverage: source.diagnostics.rosterCoverage,
      awardsSource: source.diagnostics.awardsCoverage,
      historicalAwardsCoverage: source.diagnostics.historicalAwardsCoverage,
      warnings: source.diagnostics.warnings,
    },
  };
}
