import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import type {
  CompetitionPointAdjustmentDto,
  CompetitionPointAdjustmentInput,
  CompetitionStandingsRulesDto,
  CompetitionStandingsRulesInput,
  DerivedCompetitionStanding,
} from "@myteam/contracts";
import { calculateCompetitionStandings, type StandingsMatch, type StandingsTiebreak } from "@myteam/stats";
import { DomainError } from "./errors.js";
import type { AdminActor } from "./auth.js";
import type { VisibilityRule } from "./visibility.js";
import { getMatchVisibilityRules } from "./visibility.js";

const DEFAULT_RULES = {
  pointsWin: 3,
  pointsDraw: 1,
  pointsLoss: 0,
  tiebreakPriority: ["goal_difference", "goals_for", "wins", "head_to_head"] as StandingsTiebreak[],
};

interface ParticipantRow extends QueryResultRow {
  id: string;
  display_name: string;
  logo_ref: string | null;
  is_our_team: boolean;
  points_adjustment: string | number;
}
interface MatchRow extends QueryResultRow {
  home_participant_id: string;
  away_participant_id: string;
  status: StandingsMatch["status"];
  is_live: boolean;
  home_score: number | null;
  away_score: number | null;
}
interface RuleRow extends QueryResultRow {
  points_win: number;
  points_draw: number;
  points_loss: number;
  tiebreak_priority: StandingsTiebreak[] | string;
  updated_by: string;
  updated_at: Date | string;
}

async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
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

function parsePriority(value: RuleRow["tiebreak_priority"]): StandingsTiebreak[] {
  const priority = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!Array.isArray(priority) || priority.some((item) => !["goal_difference", "goals_for", "wins", "head_to_head"].includes(item)) || new Set(priority).size !== priority.length) {
    throw new DomainError(500, "competition_standings_rules_invalid");
  }
  return priority as StandingsTiebreak[];
}

function ruleDto(row: RuleRow): CompetitionStandingsRulesDto {
  return {
    pointsWin: row.points_win,
    pointsDraw: row.points_draw,
    pointsLoss: row.points_loss,
    tiebreakPriority: parsePriority(row.tiebreak_priority),
    updatedBy: row.updated_by,
    updatedAt: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  };
}

export async function getCompetitionStandingsRules(pool: Pool, competitionId: string): Promise<CompetitionStandingsRulesDto | null> {
  const row = (await pool.query<RuleRow>(
    `SELECT points_win, points_draw, points_loss, tiebreak_priority, updated_by, updated_at
     FROM competition_rule_sets WHERE competition_id = $1`, [competitionId],
  )).rows[0];
  return row ? ruleDto(row) : null;
}

export async function updateCompetitionStandingsRules(
  pool: Pool, actor: AdminActor, seasonId: string, competitionId: string,
  input: CompetitionStandingsRulesInput,
): Promise<CompetitionStandingsRulesDto> {
  parsePriority(JSON.stringify(input.tiebreakPriority));
  return transaction(pool, async (client) => {
    const scope = await client.query("SELECT 1 FROM competitions WHERE id=$1 AND season_id=$2 FOR UPDATE", [competitionId, seasonId]);
    if (!scope.rowCount) throw new DomainError(404, "standing_scope_not_found");
    const previous = (await client.query<RuleRow>(
      `SELECT points_win, points_draw, points_loss, tiebreak_priority, updated_by, updated_at
       FROM competition_rule_sets WHERE competition_id=$1 FOR UPDATE`, [competitionId],
    )).rows[0];
    const row = (await client.query<RuleRow>(
      `INSERT INTO competition_rule_sets
         (competition_id, points_win, points_draw, points_loss, tiebreak_priority, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,clock_timestamp())
       ON CONFLICT (competition_id) DO UPDATE SET points_win=EXCLUDED.points_win,
         points_draw=EXCLUDED.points_draw, points_loss=EXCLUDED.points_loss,
         tiebreak_priority=EXCLUDED.tiebreak_priority, updated_by=EXCLUDED.updated_by,
         updated_at=EXCLUDED.updated_at
       RETURNING points_win, points_draw, points_loss, tiebreak_priority, updated_by, updated_at`,
      [competitionId, input.pointsWin, input.pointsDraw, input.pointsLoss, JSON.stringify(input.tiebreakPriority), actor.subject],
    )).rows[0]!;
    await client.query(
      `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,changes)
       VALUES ($1,'competition_standings_rules',$2,'update','admin_correction',$3,$4::jsonb)`,
      [randomUUID(), competitionId, actor.subject, JSON.stringify({
        before: previous ? ruleDto(previous) : null,
        after: { pointsWin: row.points_win, pointsDraw: row.points_draw, pointsLoss: row.points_loss, tiebreakPriority: parsePriority(row.tiebreak_priority) },
      })],
    );
    return ruleDto(row);
  });
}

export async function addCompetitionPointAdjustment(
  pool: Pool, actor: AdminActor, seasonId: string, competitionId: string,
  input: CompetitionPointAdjustmentInput,
): Promise<CompetitionPointAdjustmentDto> {
  const reason = input.reason.trim();
  if (!reason) throw new DomainError(400, "standing_adjustment_reason_required");
  return transaction(pool, async (client) => {
    const scope = await client.query(
      `SELECT 1 FROM competitions c JOIN competition_participants p ON p.competition_id=c.id
       WHERE c.id=$1 AND c.season_id=$2 AND p.id=$3 FOR SHARE OF c,p`,
      [competitionId, seasonId, input.participantId],
    );
    if (!scope.rowCount) throw new DomainError(404, "standing_adjustment_scope_not_found");
    const row = (await client.query<{
      id: string; competition_id: string; participant_id: string; points_delta: number;
      reason: string; actor: string; created_at: Date | string;
    }>(
      `INSERT INTO competition_point_adjustments (id,competition_id,participant_id,points_delta,reason,actor)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,competition_id,participant_id,points_delta,reason,actor,created_at`,
      [randomUUID(), competitionId, input.participantId, input.pointsDelta, reason, actor.subject],
    )).rows[0]!;
    await client.query(
      `INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
       VALUES ($1,'competition_point_adjustment',$2,'create','admin_entry',$3,$4,$5::jsonb)`,
      [randomUUID(), row.id, actor.subject, reason, JSON.stringify({ competitionId, participantId: input.participantId, pointsDelta: input.pointsDelta })],
    );
    return {
      id: row.id, competitionId: row.competition_id, participantId: row.participant_id,
      pointsDelta: row.points_delta, reason: row.reason, actor: row.actor,
      createdAt: (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).toISOString(),
    };
  });
}

export async function getDerivedCompetitionStandings(
  pool: Pool, seasonId: string, competitionId: string, publicOnly = false,
): Promise<DerivedCompetitionStanding | null> {
  return transaction(pool, async (client) => {
    if (publicOnly) {
      const published = await client.query("SELECT 1 FROM team_profile WHERE id=1 AND published_at IS NOT NULL");
      if (!published.rowCount) return null;
    }
    const scope = await client.query<{ id: string }>(
      "SELECT id FROM competitions WHERE id=$1 AND season_id=$2", [competitionId, seasonId],
    );
    if (!scope.rowCount) return null;
    const asOf = await client.query<{ as_of: Date | string }>("SELECT transaction_timestamp() AS as_of");
    const ruleResult = await client.query<RuleRow>(
      `SELECT points_win, points_draw, points_loss, tiebreak_priority, updated_by, updated_at
       FROM competition_rule_sets WHERE competition_id=$1`, [competitionId],
    );
    const participantResult = await client.query<ParticipantRow>(
    `SELECT p.id,
            CASE WHEN p.id=c.our_participant_id
              THEN COALESCE(NULLIF(btrim(tp.name),''), p.display_name)
              ELSE COALESCE(NULLIF(btrim(o.name),''), p.display_name) END AS display_name,
            CASE WHEN p.id=c.our_participant_id
              THEN COALESCE(NULLIF(btrim(tp.crest_url),''), p.logo_ref)
              ELSE COALESCE(NULLIF(btrim(o.crest_url),''), p.logo_ref) END AS logo_ref,
            p.id=c.our_participant_id AS is_our_team,
              COALESCE(adj.points_adjustment,0)::integer AS points_adjustment
       FROM competitions c JOIN competition_participants p ON p.competition_id=c.id
       LEFT JOIN team_profile tp ON tp.id=1
       LEFT JOIN opponents o ON o.id=p.opponent_id
       LEFT JOIN (
         SELECT participant_id, sum(points_delta)::integer AS points_adjustment
         FROM competition_point_adjustments WHERE competition_id=$1 GROUP BY participant_id
       ) adj ON adj.participant_id=p.id
       WHERE c.id=$1 AND c.season_id=$2 ORDER BY p.id`, [competitionId, seasonId],
    );
    const matchResult = await client.query<MatchRow & { id: string }>(
      `SELECT m.id, m.home_participant_id, m.away_participant_id, m.status,
              (ls.id IS NOT NULL) AS is_live,
              r.home_score, r.away_score
       FROM matches m
       LEFT JOIN match_results r ON r.match_id=m.id
       LEFT JOIN match_sport_clock sc ON sc.match_id=m.id
       LEFT JOIN live_sessions ls ON ls.id=sc.session_id AND ls.state='active'
       WHERE m.season_id=$1 AND m.competition_id=$2 AND m.archived_at IS NULL AND m.status <> 'cancelled'
         AND m.home_participant_id IS NOT NULL AND m.away_participant_id IS NOT NULL
         AND (m.status='completed' OR ls.id IS NOT NULL)
         AND ($3::boolean=false OR m.published_at IS NOT NULL)
       ORDER BY m.id`, [seasonId, competitionId, publicOnly],
    );
    const rule = ruleResult.rows[0] ?? {
      points_win: DEFAULT_RULES.pointsWin,
      points_draw: DEFAULT_RULES.pointsDraw,
      points_loss: DEFAULT_RULES.pointsLoss,
      tiebreak_priority: DEFAULT_RULES.tiebreakPriority,
      updated_by: "default",
      updated_at: new Date(),
    };
    const priority = parsePriority(rule.tiebreak_priority);
    const participantsById = new Map(participantResult.rows.map((participant) => [participant.id, participant]));
    const rulesByMatch = new Map<string, VisibilityRule[]>();
    const allRules: VisibilityRule[] = [];
    if (publicOnly) {
      for (const match of matchResult.rows) {
        const rules = await getMatchVisibilityRules(client, match.id);
        rulesByMatch.set(match.id, rules);
        allRules.push(...rules);
      }
      const scopeRules = await client.query<{
        category: VisibilityRule["category"]; subject_id: string | null; field_name: string | null;
        mode: VisibilityRule["mode"]; reason: string | null;
      }>(
        `SELECT category,subject_id,field_name,mode,reason FROM visibility_overrides
         WHERE (scope_type='team' AND scope_id='1') OR (scope_type='season' AND scope_id=$1)
            OR (scope_type='competition' AND scope_id=$2)`, [seasonId, competitionId],
      );
      allRules.push(...scopeRules.rows.map((row) => ({
        category: row.category, subjectId: row.subject_id, fieldName: row.field_name,
        mode: row.mode, reason: row.reason,
      })));
    }
    const incompleteCategories = new Set<string>();
    const hasRule = (category: VisibilityRule["category"], subjectId?: string, fieldName?: string, mode?: VisibilityRule["mode"]) =>
      allRules.some((rule) => rule.category === category && (rule.subjectId === null || rule.subjectId === subjectId) &&
        (rule.fieldName === null || rule.fieldName === fieldName) && (mode === undefined || rule.mode === mode));
    const standingsUnavailable = publicOnly && allRules.some((rule) => rule.category === "standings" &&
      rule.subjectId === null && rule.fieldName === null && rule.mode === "hidden");
    if (publicOnly) {
      if (allRules.some((rule) => rule.category === "standings")) incompleteCategories.add("standings");
      if (allRules.some((rule) => rule.category === "result")) incompleteCategories.add("result");
    }
    // A hidden score is not a public 0–0 input. `missing` is metadata: it keeps the recorded value.
    const matchesForCalculation = publicOnly
      ? matchResult.rows.filter((match) => !rulesByMatch.get(match.id)?.some((rule) => rule.category === "result" && rule.mode === "hidden"))
      : matchResult.rows;
    const result = calculateCompetitionStandings(
      participantResult.rows.map((row) => ({
        participantId: row.id, teamName: row.display_name, isOurTeam: row.is_our_team,
        pointsAdjustment: Number(row.points_adjustment),
      })),
      matchesForCalculation.map((row) => ({
        homeParticipantId: row.home_participant_id,
        awayParticipantId: row.away_participant_id,
        status: row.status,
        isLive: row.is_live,
        homeScore: row.home_score,
        awayScore: row.away_score,
      })),
      { pointsWin: rule.points_win, pointsDraw: rule.points_draw, pointsLoss: rule.points_loss, tiebreakPriority: priority },
    );
    const rankingAvailable = !publicOnly || (!standingsUnavailable && !allRules.some((rule) =>
      (rule.category === "standings" && rule.mode === "hidden") ||
      (rule.category === "result" && rule.mode === "hidden")));
    const rows = standingsUnavailable ? [] : result.rows
      .filter((row) => !allRules.some((rule) => rule.category === "standings" &&
        rule.subjectId === row.participantId && rule.fieldName === null && rule.mode === "hidden"))
      .map((row) => {
      const participant = participantsById.get(row.participantId);
      const hiddenFields = ["played", "wins", "draws", "losses", "goals_for", "goals_against", "goal_difference", "points"]
        .filter((field) => hasRule("standings", row.participantId, field, "hidden"));
      if (hiddenFields.length) incompleteCategories.add("standings");
      return {
        ...row,
        logoRef: participant?.logo_ref ?? null,
        played: hiddenFields.includes("played") ? null : row.played,
        wins: hiddenFields.includes("wins") ? null : row.wins,
        draws: hiddenFields.includes("draws") ? null : row.draws,
        losses: hiddenFields.includes("losses") ? null : row.losses,
        goalsFor: hiddenFields.includes("goals_for") ? null : row.goalsFor,
        goalsAgainst: hiddenFields.includes("goals_against") ? null : row.goalsAgainst,
        goalDifference: hiddenFields.includes("goal_difference") ? null : row.goalDifference,
        basePoints: hiddenFields.includes("points") ? null : row.basePoints,
        pointsAdjustment: hiddenFields.includes("points") ? null : row.pointsAdjustment,
        points: hiddenFields.includes("points") ? null : row.points,
        rank: rankingAvailable ? row.rank : null,
      };
    });
    if (!rankingAvailable) rows.sort((a, b) => a.teamName.localeCompare(b.teamName) || a.participantId.localeCompare(b.participantId));
    return {
      competitionId,
      asOf: (asOf.rows[0]!.as_of instanceof Date ? asOf.rows[0]!.as_of : new Date(asOf.rows[0]!.as_of)).toISOString(),
      basis: publicOnly ? (matchesForCalculation.length === matchResult.rows.length ? "published_core_results" : "public_visible_subset") : "current_core_results",
      rankingAvailable,
      hasMissingResults: result.hasMissingResults,
      isIncomplete: incompleteCategories.size > 0 || result.hasMissingResults,
      incompleteCategories: [...incompleteCategories].sort(),
      rows,
    };
  });
}
