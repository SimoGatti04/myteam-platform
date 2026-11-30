import type { QueryResultRow } from "pg";
import {
  adaptAward,
  aggregateAllStats,
  type AggregatedStatsResult,
  type MatchStatus,
  type StatAward,
  type StatMatch,
  type StatMatchEvent,
  type StatRosterEntry,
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
  readonly matchesWithFullRoster: number;
  readonly resultCoverage: ResultCoverage;
  /** Lineup revisions with durable participation intervals, or no usable roster evidence. */
  readonly rosterCoverage: "not_modeled" | "lineups_and_intervals";
  readonly awardsCoverage: "announced_polls" | "manual_recognitions" | "polls_and_manual_recognitions" | "not_available";
  readonly historicalAwardsCoverage: "not_modeled";
  readonly warnings: readonly StatsReadModelWarning[];
  readonly incompleteCategories: readonly ("result" | "goals" | "cards" | "lineup" | "participation" | "recognitions")[];
}

export type StatsReadModelWarning =
  | "lineups_not_modeled"
  | "appearances_event_derived_only"
  | "completed_matches_missing_result"
  | "poll_awards_tables_not_available"
  | "manual_recognitions_not_available"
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
  /** `lineup_and_intervals` when durable lineup/participation evidence exists. */
  readonly appearances: "event_derived_only" | "lineup_and_intervals";
  readonly appearancesAreComplete: boolean;
  readonly rosterCoverage: "not_modeled" | "lineups_and_intervals";
  readonly awardsSource: "announced_polls" | "manual_recognitions" | "polls_and_manual_recognitions" | "not_available";
  readonly historicalAwardsCoverage: "not_modeled";
  readonly warnings: readonly StatsReadModelWarning[];
}

export interface PublicStatsResult {
  readonly aggregate: AggregatedStatsResult;
  readonly quality: PublicStatsQuality;
  readonly incompleteCategories: StatsReadModelDiagnostics["incompleteCategories"];
}

interface TeamProfileVisibilityRow extends QueryResultRow {
  id: number;
  published_at: Date | string | null;
}

interface RosterRow extends QueryResultRow {
  match_id: string;
  subject_id: string;
  player_id: string | null;
  present: boolean;
  starter: boolean;
  player_name: string | null;
  extra_first_name: string | null;
  extra_last_name: string | null;
}

interface ParticipationIntervalRow extends QueryResultRow {
  match_id: string;
  lineup_subject_id: string;
  entered_at_total_ms: string | number;
  exited_at_total_ms: string | number | null;
}

interface ParticipationFactRow extends QueryResultRow {
  match_id: string;
  lineup_subject_id: string;
  status: "confirmed" | "excluded" | "unknown";
  minutes_override_ms: string | number | null;
}

interface MatchRow extends QueryResultRow {
  id: string;
  season_id: string;
  competition_id: string | null;
  opponent_name: string | null;
  is_official: boolean;
  status: MatchStatus;
  scheduled_at: Date | string | null;
  team_score: number | null;
  opponent_score: number | null;
}

interface MatchVisibilityRow extends QueryResultRow {
  match_id: string;
  category: "result" | "goals" | "cards" | "lineup" | "participation" | "recognitions";
  subject_id: string | null;
  field_name: string | null;
  mode: "hidden" | "missing";
  scope_type: "team" | "season" | "competition" | "match";
  scope_id: string;
}

interface TeamEventRow extends QueryResultRow {
  id: string;
  match_id: string;
  kind: string;
  team_side: string;
  player_id: string | null;
  player_name: string | null;
  subject_id: string | null;
  scorer_subject_id: string | null;
}

interface OptionalTablesRow extends QueryResultRow {
  polls: string | null;
  poll_candidates: string | null;
  poll_winners: string | null;
}

interface RecognitionTablesRow extends QueryResultRow {
  recognitions: string | null;
  recognition_players: string | null;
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

interface RecognitionAwardRow extends QueryResultRow {
  recognition_id: string;
  kind: string;
  reference_kind: "match" | "period";
  match_id: string | null;
  scoped_match_id: string | null;
  player_id: string;
  player_name: string;
  match_season_id: string | null;
  period_season_id: string | null;
  winner_count: number;
  is_official_match: boolean | null;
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

async function hasRecognitionTables(queryable: StatsQueryable): Promise<boolean> {
  const row = (await queryable.query<RecognitionTablesRow>(
    `SELECT to_regclass('recognitions')::text AS recognitions,
            to_regclass('recognition_players')::text AS recognition_players`,
  )).rows[0];
  return Boolean(row?.recognitions && row.recognition_players);
}

/**
 * Projects direct admin recognitions independently from poll winners. Period
 * scope comes from the frozen match_ids captured on the recognition; no match
 * date is reconstructed from scheduled_at, which is only a fixture date.
 */
async function loadManualRecognitionAwards(
  queryable: StatsQueryable,
  options: StatsReadModelOptions,
  scope: ProjectionScope,
): Promise<StatAward[]> {
  const result = await queryable.query<RecognitionAwardRow>(
    `SELECT r.id AS recognition_id,
            r.kind,
            r.reference_kind,
            r.match_id,
            scoped_match.id AS scoped_match_id,
            rp.player_id,
            pl.display_name AS player_name,
            match_scope.season_id AS match_season_id,
            period_scope.id AS period_season_id,
            count(*) OVER (PARTITION BY r.id)::int AS winner_count,
            match_scope.is_official AS is_official_match
     FROM recognitions r
     JOIN recognition_players rp ON rp.recognition_id = r.id
     JOIN players pl ON pl.id = rp.player_id
     LEFT JOIN matches direct_match ON direct_match.id = r.match_id
     LEFT JOIN LATERAL (
       SELECT m.id, m.season_id, m.is_official
       FROM matches m
       WHERE m.archived_at IS NULL
         AND ((r.reference_kind = 'match' AND m.id = r.match_id)
          OR (r.reference_kind = 'period' AND m.id = ANY(r.match_ids)))
       ORDER BY m.id
       LIMIT 1
     ) match_scope ON true
     LEFT JOIN LATERAL (
       SELECT m.id
       FROM matches m
       WHERE r.reference_kind = 'period' AND m.id = ANY(r.match_ids) AND m.archived_at IS NULL
         AND ($2::uuid IS NULL OR m.competition_id = $2::uuid)
         AND m.status = 'completed' AND m.is_official = true
         ${publicationPredicate(scope)}
       ORDER BY m.id
       LIMIT 1
     ) scoped_match ON true
     LEFT JOIN LATERAL (
       SELECT season.id
       FROM seasons season
       WHERE r.reference_kind = 'period'
         AND r.period_start >= season.starts_on
         AND r.period_end <= season.ends_on
       ORDER BY season.starts_on DESC, season.id
       LIMIT 1
     ) period_scope ON true
     WHERE r.status IN (${scope === "public" ? "'published'" : "'private', 'published'"})
       ${teamProfilePublicationPredicate(scope)}
       AND (r.reference_kind <> 'match' OR (
         direct_match.archived_at IS NULL AND direct_match.status = 'completed' AND direct_match.is_official = true
         ${scope === "public" ? "AND direct_match.published_at IS NOT NULL" : ""}
         AND ($2::uuid IS NULL OR direct_match.competition_id = $2::uuid)
       ))
       AND (r.reference_kind <> 'period' OR $2::uuid IS NULL OR scoped_match.id IS NOT NULL)
       AND (
         $1::uuid IS NULL
         OR (r.reference_kind = 'match' AND direct_match.season_id = $1::uuid)
         OR (r.reference_kind = 'period' AND period_scope.id = $1::uuid)
       )
     ORDER BY r.created_at, r.id, rp.player_id`,
    [options.seasonId ?? null, options.competitionId ?? null],
  );

  const awards: StatAward[] = [];
  for (const row of result.rows) {
    // The stats package currently has counters only for these two established
    // award categories. Preserve generic recognition kinds in their own API,
    // without misclassifying them as POTM/POM statistics.
    const kind = row.kind === "potm" || row.kind === "player_of_month"
      ? row.kind
      : null;
    if (kind === null) continue;
    awards.push(adaptAward({
      id: `recognition:${row.recognition_id}:${row.player_id}`,
      kind,
      player_id: row.player_id,
      player_name: row.player_name,
      match_id: row.reference_kind === "match" ? row.match_id : null,
      season_id: row.reference_kind === "match" ? row.match_season_id : row.period_season_id,
      is_historical: false,
      is_shared_winner: Number(row.winner_count) > 1,
      ...(row.reference_kind === "match"
        ? { is_official_match: row.is_official_match === true }
        : {}),
    }));
  }
  return awards;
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
       ${scope === "public" ? "AND p.result_visibility <> 'hidden'" : ""}
       AND p.kind IN ('potm', 'player_of_month')
       ${teamProfilePublicationPredicate(scope)}
       ${scope === "public" ? "AND (m.id IS NULL OR m.published_at IS NOT NULL)" : ""}
       AND (
         p.kind <> 'potm'
         OR (
           m.id IS NOT NULL AND m.archived_at IS NULL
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
              CASE
                WHEN c.our_participant_id IS NOT NULL
                  AND m.home_participant_id = c.our_participant_id
                  THEN COALESCE(NULLIF(btrim(away_opponent.name), ''), NULLIF(btrim(legacy_opponent.name), ''), away_participant.display_name)
                WHEN c.our_participant_id IS NOT NULL
                  AND m.away_participant_id = c.our_participant_id
                  THEN COALESCE(NULLIF(btrim(home_opponent.name), ''), NULLIF(btrim(legacy_opponent.name), ''), home_participant.display_name)
                ELSE legacy_opponent.name
              END AS opponent_name,
              m.is_official,
              m.status,
              m.scheduled_at,
              r.team_score,
              r.opponent_score
       FROM matches m
       LEFT JOIN competitions c ON c.id = m.competition_id
       LEFT JOIN competition_participants home_participant
         ON home_participant.id = m.home_participant_id
       LEFT JOIN opponents home_opponent ON home_opponent.id = home_participant.opponent_id
       LEFT JOIN competition_participants away_participant
         ON away_participant.id = m.away_participant_id
       LEFT JOIN opponents away_opponent ON away_opponent.id = away_participant.opponent_id
       LEFT JOIN opponents legacy_opponent ON legacy_opponent.id = m.opponent_id
       LEFT JOIN match_results r ON r.match_id = m.id
       WHERE m.archived_at IS NULL AND m.status = 'completed'
         ${teamProfilePublicationPredicate(scope)}
         ${publicationPredicate(scope)}
         AND ($1::boolean = true OR m.is_official = true)
         AND ($2::uuid IS NULL OR m.season_id = $2::uuid)
         AND ($3::uuid IS NULL OR m.competition_id = $3::uuid)
       ORDER BY m.scheduled_at NULLS LAST, m.id`,
      [includeFriendlies, seasonId, competitionId],
    )
  ).rows;

  const visibilityRows = matchRows.length === 0 ? [] : (
    await queryable.query<MatchVisibilityRow>(
      `SELECT m.id AS match_id, v.category, v.subject_id, v.field_name, v.mode, v.scope_type, v.scope_id
       FROM matches m
       LEFT JOIN competitions c ON c.id=m.competition_id
       JOIN visibility_overrides v ON
         (v.scope_type='match' AND v.scope_id=m.id::text)
         OR (v.scope_type='season' AND v.scope_id=m.season_id::text)
         OR (v.scope_type='competition' AND v.scope_id=m.competition_id::text)
         OR (v.scope_type='team' AND v.scope_id='1'
           AND (m.opponent_id IS NOT NULL OR (c.our_participant_id IS NOT NULL
             AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id)))
         )
       WHERE m.id=ANY($1::uuid[])
       ORDER BY m.id, v.category, v.subject_id NULLS FIRST, v.field_name NULLS FIRST`,
      [matchRows.map((row) => row.id)],
    )
  ).rows;
  const visibilityByMatch = new Map<string, MatchVisibilityRow[]>();
  for (const rule of visibilityRows) {
    const current = visibilityByMatch.get(rule.match_id);
    if (current) current.push(rule);
    else visibilityByMatch.set(rule.match_id, [rule]);
  }
  const statsCategories = new Set<StatsReadModelDiagnostics["incompleteCategories"][number]>(["result", "goals", "cards", "lineup", "participation", "recognitions"]);
  const incompleteCategories = [...new Set(visibilityRows
    .map((rule) => rule.category)
    .filter((category) => statsCategories.has(category)))].sort() as StatsReadModelDiagnostics["incompleteCategories"];

  const eventRows = (
    await queryable.query<TeamEventRow>(
      `SELECT e.id,
              e.match_id,
              e.kind,
              e.team_side,
              e.player_id,
              p.display_name AS player_name,
              e.subject_id,
              e.scorer_subject_id
       FROM match_events e
       JOIN matches m ON m.id = e.match_id
       LEFT JOIN players p ON p.id = e.player_id
       WHERE e.team_side = 'team'
         AND e.retired_at IS NULL
         AND m.archived_at IS NULL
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

  // A D6 rule can be stored against the stable match subject while a legacy or
  // provider event only carries the player id. Resolve both directions so a
  // subject-scoped hide is not bypassed by the legacy row shape.
  const subjectPlayerRows = matchRows.length === 0 ? [] : (
    await queryable.query<{ match_id: string; subject_id: string; player_id: string }>(
      `SELECT match_id, id AS subject_id, player_id
       FROM match_lineup_subjects
       WHERE match_id = ANY($1::uuid[]) AND player_id IS NOT NULL`,
      [matchRows.map((row) => row.id)],
    )
  ).rows;
  const subjectsByPlayer = new Map<string, string[]>();
  for (const row of subjectPlayerRows) {
    const key = `${row.match_id}:${row.player_id}`;
    const current = subjectsByPlayer.get(key);
    if (current) current.push(row.subject_id);
    else subjectsByPlayer.set(key, [row.subject_id]);
  }

  const eventsByMatch = new Map<string, StatMatchEvent[]>();
  for (const row of eventRows) {
    if (!isEventKind(row.kind) || !isTeamSide(row.team_side)) continue;
    const category = row.kind === "goal" ? "goals" : "cards";
    const rules = visibilityByMatch.get(row.match_id) ?? [];
    // Rules can target the event row or any stable sport subject carried by it
    // (legacy events only have the row id; canonical events also expose the
    // scored/assisted subjects).
    const visibilityIds = [row.id, row.subject_id, row.scorer_subject_id,
      ...(row.player_id === null ? [] : subjectsByPlayer.get(`${row.match_id}:${row.player_id}`) ?? [])]
      .filter((value): value is string => value !== null && value !== undefined);
    const hidden = (fieldName: string | null = null) => scope === "public" && rules.some((rule) => rule.mode === "hidden"
      && rule.category === category
      && (rule.subject_id === null || visibilityIds.includes(rule.subject_id))
      && (rule.field_name === null || rule.field_name === fieldName));
    if (hidden()) continue;
    // Hiding presence does not erase an independent event, but the event must
    // not re-establish a public appearance for that subject.
    const presenceHidden = scope === "public" && rules.some((rule) => rule.mode === "hidden"
      && (rule.category === "participation" || rule.category === "lineup")
      && (rule.subject_id === null || visibilityIds.includes(rule.subject_id)));
    const scorerHidden = row.player_id === null || hidden(row.kind === "goal" ? "scorer" : "person");
    const event: StatMatchEvent = {
      id: row.id,
      kind: row.kind,
      side: row.team_side,
      player: scorerHidden
        ? null
        : { id: row.player_id!, ...(row.player_name === null ? {} : { displayName: row.player_name }) },
      ...(presenceHidden ? { presenceHidden: true } : {}),
    };
    const current = eventsByMatch.get(row.match_id);
    if (current) current.push(event);
    else eventsByMatch.set(row.match_id, [event]);
  }

  const statsMatchIds = matchRows.map((row) => row.id);
  const rosterRows = statsMatchIds.length === 0 ? [] : (
    await queryable.query<RosterRow>(
      `SELECT ml.match_id, e.subject_id, e.player_id, e.present, e.starter,
              p.display_name AS player_name,
              mls.extra_first_name, mls.extra_last_name
       FROM match_lineups ml
       JOIN match_lineup_entries e ON e.lineup_id = ml.id
       JOIN match_lineup_subjects mls ON mls.id = e.subject_id AND mls.match_id = ml.match_id
       LEFT JOIN players p ON p.id = e.player_id
       WHERE ml.match_id = ANY($1::uuid[])
         AND ml.revision = (SELECT max(x.revision) FROM match_lineups x WHERE x.match_id = ml.match_id)
       ORDER BY ml.match_id, e.sort_order, e.subject_id`,
      [statsMatchIds],
    )
  ).rows;
  const intervalRows = statsMatchIds.length === 0 ? [] : (
    await queryable.query<ParticipationIntervalRow>(
      `SELECT match_id, lineup_subject_id, entered_at_total_ms, exited_at_total_ms
       FROM match_participation_intervals WHERE match_id = ANY($1::uuid[])
       ORDER BY match_id, entered_at_total_ms, id`,
      [statsMatchIds],
    )
  ).rows;
  const factRows = statsMatchIds.length === 0 ? [] : (
    await queryable.query<ParticipationFactRow>(
      `SELECT match_id, lineup_subject_id, status, minutes_override_ms
       FROM match_participation_facts WHERE match_id = ANY($1::uuid[])`,
      [statsMatchIds],
    )
  ).rows;
  const clockRows = statsMatchIds.length === 0 ? [] : (
    await queryable.query<{ match_id: string }>(
      "SELECT match_id FROM match_sport_clock WHERE match_id = ANY($1::uuid[])",
      [statsMatchIds],
    )
  ).rows;
  const startedMatches = new Set(clockRows.map((row) => row.match_id));

  const intervalsBySubject = new Map<string, { closedMs: number; hasAny: boolean }>();
  for (const row of intervalRows) {
    const key = `${row.match_id}:${row.lineup_subject_id}`;
    const current = intervalsBySubject.get(key) ?? { closedMs: 0, hasAny: false };
    current.hasAny = true;
    if (row.exited_at_total_ms !== null) {
      current.closedMs += Math.max(0, Number(row.exited_at_total_ms) - Number(row.entered_at_total_ms));
    }
    intervalsBySubject.set(key, current);
  }
  const factsBySubject = new Map<string, ParticipationFactRow>();
  for (const row of factRows) factsBySubject.set(`${row.match_id}:${row.lineup_subject_id}`, row);

  const rosterByMatch = new Map<string, StatRosterEntry[]>();
  const listedPlayersByMatch = new Map<string, Array<{ id: string; displayName?: string }>>();
  const partialRosterMatches = new Set<string>();
  for (const row of rosterRows) {
    const rules = visibilityByMatch.get(row.match_id) ?? [];
    const hidden = (category: "lineup" | "participation", fieldName: string | null = null) =>
      scope === "public" && rules.some((rule) => rule.mode === "hidden"
        && rule.category === category
        && (rule.subject_id === null || rule.subject_id === row.subject_id)
        && (rule.field_name === null || rule.field_name === fieldName));
    // Extras have no season identity: they never create player statistics.
    if (row.player_id === null) continue;
    if (row.present && !hidden("lineup")) {
      const listed = listedPlayersByMatch.get(row.match_id) ?? [];
      listed.push({ id: row.player_id, ...(row.player_name === null ? {} : { displayName: row.player_name }) });
      listedPlayersByMatch.set(row.match_id, listed);
    }
    if (hidden("lineup") || hidden("participation")) continue;

    const key = `${row.match_id}:${row.subject_id}`;
    const intervals = intervalsBySubject.get(key);
    const fact = factsBySubject.get(key);
    const played = fact
      ? fact.status === "confirmed"
      : (intervals?.closedMs ?? 0) > 0;
    const rawMinutes = fact?.minutes_override_ms !== null && fact?.minutes_override_ms !== undefined
      ? Number(fact.minutes_override_ms)
      : (intervals?.hasAny ? intervals.closedMs : null);
    const minutes = hidden("participation", "minutes") ? null
      : !played && rawMinutes === null ? null
        : !played && (rawMinutes ?? 0) === 0 ? null : rawMinutes;
    const entry: StatRosterEntry = {
      playerId: row.player_id,
      ...(row.player_name === null ? {} : { playerName: row.player_name }),
      wasStarter: row.starter && played,
      playedInMatch: played,
      minutesPlayedMs: played ? minutes : null,
    };
    const list = rosterByMatch.get(row.match_id);
    if (list) list.push(entry);
    else rosterByMatch.set(row.match_id, [entry]);
    if (!startedMatches.has(row.match_id)) partialRosterMatches.add(row.match_id);
  }

  const matches: StatMatch[] = matchRows.map((row) => ({
    id: row.id,
    seasonId: row.season_id,
    competitionId: row.competition_id,
    opponentName: row.opponent_name,
    isOfficial: row.is_official,
    status: row.status,
    teamScore: scope === "public" && (visibilityByMatch.get(row.id) ?? []).some((rule) => rule.mode === "hidden"
      && rule.category === "result" && (rule.field_name === null || ["team_score", "home_score", "away_score"].includes(rule.field_name)))
      ? null : row.team_score,
    opponentScore: scope === "public" && (visibilityByMatch.get(row.id) ?? []).some((rule) => rule.mode === "hidden"
      && rule.category === "result" && (rule.field_name === null || ["opponent_score", "home_score", "away_score"].includes(rule.field_name)))
      ? null : row.opponent_score,
    scheduledAt: toIsoDateTime(row.scheduled_at),
    events: eventsByMatch.get(row.id) ?? [],
    rosterEntries: rosterByMatch.get(row.id) ?? [],
    listedPlayers: listedPlayersByMatch.get(row.id) ?? [],
    rosterCoverage: rosterByMatch.has(row.id)
      ? (partialRosterMatches.has(row.id) ? "partial_roster" : "full")
      : "result_only",
  }));

  const [pollAwardsAvailable, manualRecognitionsAvailable] = await Promise.all([
    hasPollAwardTables(queryable),
    hasRecognitionTables(queryable),
  ]);
  const [pollAwards, manualAwards] = await Promise.all([
    pollAwardsAvailable ? loadPollAwards(queryable, options, scope) : Promise.resolve([]),
    manualRecognitionsAvailable
      ? loadManualRecognitionAwards(queryable, options, scope)
      : Promise.resolve([]),
  ]);
  const recognitionRules = visibilityRows.filter((rule) => rule.category === "recognitions");
  const awards = [...pollAwards, ...manualAwards].filter((award) => scope !== "public" || !recognitionRules.some((rule) => {
    if (rule.mode !== "hidden" || (rule.subject_id !== null && rule.subject_id !== award.playerId)) return false;
    if (rule.scope_type === "team") return true;
    if (rule.scope_type === "match") return award.matchId === rule.scope_id;
    if (rule.scope_type === "season") return award.seasonId === rule.scope_id;
    return options.competitionId === rule.scope_id;
  }));

  const matchesWithResult = matches.filter(
    (match) => match.teamScore !== null && match.teamScore !== undefined
      && match.opponentScore !== null && match.opponentScore !== undefined,
  ).length;
  const matchesMissingResult = matches.length - matchesWithResult;
  const matchesWithTeamEvents = matchRows.filter((row) => eventsByMatch.has(row.id)).length;
  const coverage = resultCoverage(matchRows.length, matchesWithResult);

  const matchesWithRoster = rosterByMatch.size;
  const rosterModeled = matchesWithRoster > 0;
  const warnings: StatsReadModelWarning[] = ["historical_awards_not_modeled"];
  if (!rosterModeled) warnings.push("lineups_not_modeled");
  if ((!rosterModeled && matchesWithTeamEvents > 0) || (rosterModeled && matchesWithRoster < matches.length)) {
    warnings.push("appearances_event_derived_only");
  }
  if (matchesMissingResult > 0) warnings.push("completed_matches_missing_result");
  if (!pollAwardsAvailable) warnings.push("poll_awards_tables_not_available");
  if (!manualRecognitionsAvailable) warnings.push("manual_recognitions_not_available");

  const awardsCoverage = pollAwardsAvailable && manualRecognitionsAvailable
    ? "polls_and_manual_recognitions"
    : pollAwardsAvailable
      ? "announced_polls"
      : manualRecognitionsAvailable
        ? "manual_recognitions"
        : "not_available";

  return {
    matches,
    awards,
    filter: buildFilter(options),
    diagnostics: {
      matchesRead: matchRows.length,
      matchesWithResult,
      matchesMissingResult,
      matchesWithTeamEvents,
      matchesWithFullRoster: matches.length - partialRosterMatches.size,
      resultCoverage: coverage,
      rosterCoverage: rosterModeled ? "lineups_and_intervals" : "not_modeled",
      awardsCoverage,
      historicalAwardsCoverage: "not_modeled",
      warnings,
      incompleteCategories,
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
      appearances: source.diagnostics.rosterCoverage === "lineups_and_intervals"
        ? "lineup_and_intervals" : "event_derived_only",
      appearancesAreComplete: source.diagnostics.rosterCoverage === "lineups_and_intervals"
        && source.diagnostics.matchesWithFullRoster === source.diagnostics.matchesRead,
      rosterCoverage: source.diagnostics.rosterCoverage,
      awardsSource: source.diagnostics.awardsCoverage,
      historicalAwardsCoverage: source.diagnostics.historicalAwardsCoverage,
      warnings: source.diagnostics.warnings,
    },
    incompleteCategories: source.diagnostics.incompleteCategories,
  };
}
