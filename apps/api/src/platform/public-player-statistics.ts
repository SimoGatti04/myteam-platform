import type { PoolClient, QueryResultRow } from "pg";
import type {
  PublicPlayerStatisticsQuery,
  PublicPlayerStatisticsResponse,
  VisibilityCategory,
} from "@myteam/contracts";
import { readMatchParticipation } from "./match-participation.js";
import {
  getMatchVisibilityRules,
  hasVisibilityMissing,
  isVisibilityHidden,
  type VisibilityRule,
} from "./visibility.js";
import { PublicTeamVisibilityError, type StatsPool, type StatsPoolClient } from "./stats-read-model.js";

const ownMatch = `(m.opponent_id IS NOT NULL OR (c.our_participant_id IS NOT NULL
  AND (m.home_participant_id=c.our_participant_id OR m.away_participant_id=c.our_participant_id)))`;

type ScopeKind = "match" | "competition" | "season";
interface ScopeMatch extends QueryResultRow {
  id: string;
  season_id: string;
  competition_id: string | null;
  is_official: boolean;
  status: "completed" | "scheduled" | "to_be_scheduled" | "postponed" | "cancelled";
}
interface EventRow extends QueryResultRow {
  id: string;
  kind: "goal" | "yellow_card" | "red_card";
  scorer_subject_id: string | null;
  assist_subject_id: string | null;
  subject_id: string | null;
  player_id: string | null;
  assist_player_id: string | null;
  scorer_player_id: string | null;
  assist_resolved_player_id: string | null;
}
interface SubjectRow extends QueryResultRow {
  subject_id: string;
  player_id: string | null;
  display_name: string | null;
  extra_first_name: string | null;
  extra_last_name: string | null;
  present: boolean | null;
}

export class PublicPlayerStatisticsNotFound extends Error {
  readonly kind: "match" | "scope";
  constructor(kind: "match" | "scope") {
    super("public player statistics not found");
    this.name = "PublicPlayerStatisticsNotFound";
    this.kind = kind;
  }
}

async function withSnapshot<T>(pool: StatsPool, work: (client: StatsPoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function queryScope(query: PublicPlayerStatisticsQuery): { kind: ScopeKind; id: string; includeFriendlies: boolean } {
  const includeFriendlies = query.includeFriendlies === true;
  if ("matchId" in query) return { kind: "match", id: query.matchId, includeFriendlies };
  if ("competitionId" in query) return { kind: "competition", id: query.competitionId, includeFriendlies };
  return { kind: "season", id: query.seasonId, includeFriendlies };
}

function hidden(rules: readonly VisibilityRule[], category: VisibilityCategory, subjectId: string | null = null, field: string | null = null): boolean {
  return isVisibilityHidden(rules, category, subjectId, field);
}
function missing(rules: readonly VisibilityRule[], category: VisibilityCategory, subjectId: string | null = null, field: string | null = null): boolean {
  return hasVisibilityMissing(rules, category, subjectId, field);
}

function displayName(row: SubjectRow): string | null {
  if (row.player_id !== null) return row.display_name;
  const name = [row.extra_first_name, row.extra_last_name].filter(Boolean).join(" ").trim();
  return name || null;
}

interface MutablePlayer {
  playerId: string;
  displayName: string | null;
  appearanceStatus: "confirmed" | "excluded" | "unknown" | null;
  recordedAppearances: number | null;
  lineupAppearances: number;
  minutesPlayedMs: number | null;
  minutesPrecision: "known" | "partial" | "provisional" | "unknown";
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  coverage: { appearance: "complete" | "partial" | "unknown"; minutes: "complete" | "partial" | "unknown"; goals: "complete" | "partial" | "unknown"; assists: "complete" | "partial" | "unknown"; cards: "complete" | "partial" | "unknown" };
}

/** Public, D6-filtered per-player facts. All reads share one repeatable-read snapshot. */
export async function loadPublicPlayerStatistics(
  pool: StatsPool,
  query: PublicPlayerStatisticsQuery,
): Promise<PublicPlayerStatisticsResponse> {
  const scope = queryScope(query);
  return withSnapshot(pool, async (client) => {
    const team = await client.query<{ published_at: Date | string | null }>(
      "SELECT published_at FROM team_profile WHERE id=1",
    );
    if (team.rows[0]?.published_at == null) {
      throw new PublicTeamVisibilityError(team.rows.length ? "unpublished" : "missing");
    }

    if (scope.kind === "season") {
      const exists = await client.query("SELECT 1 FROM seasons WHERE id=$1", [scope.id]);
      if (exists.rows.length === 0) throw new PublicPlayerStatisticsNotFound("scope");
    } else if (scope.kind === "competition") {
      const exists = await client.query("SELECT 1 FROM competitions WHERE id=$1", [scope.id]);
      if (exists.rows.length === 0) throw new PublicPlayerStatisticsNotFound("scope");
    }

    let matches: ScopeMatch[];
    if (scope.kind === "match") {
      const result = await client.query<ScopeMatch>(
        `SELECT m.id,m.season_id,m.competition_id,m.is_official,m.status
         FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id
         WHERE m.id=$1 AND m.archived_at IS NULL AND m.published_at IS NOT NULL AND ${ownMatch}
           AND (m.status='completed' OR EXISTS (
             SELECT 1 FROM live_sessions ls WHERE ls.match_id=m.id AND ls.state='active'))
           AND ($2::boolean OR m.is_official=true)`,
        [scope.id, scope.includeFriendlies],
      );
      if (!result.rows[0]) throw new PublicPlayerStatisticsNotFound("match");
      matches = result.rows;
    } else {
      const result = await client.query<ScopeMatch>(
        `SELECT m.id,m.season_id,m.competition_id,m.is_official,m.status
         FROM matches m LEFT JOIN competitions c ON c.id=m.competition_id
         WHERE m.archived_at IS NULL AND m.published_at IS NOT NULL AND m.status='completed' AND ${ownMatch}
           AND ($1::boolean OR m.is_official=true)
           AND ($2::uuid IS NULL OR m.season_id=$2::uuid)
           AND ($3::uuid IS NULL OR m.competition_id=$3::uuid)
         ORDER BY m.id`,
        [scope.includeFriendlies, scope.kind === "season" ? scope.id : null, scope.kind === "competition" ? scope.id : null],
      );
      matches = result.rows;
    }

    const players = new Map<string, MutablePlayer>();
    const extras: PublicPlayerStatisticsResponse["matchExtras"][number][] = [];
    const incomplete = new Set<"lineup" | "participation" | "goals" | "cards">();
    const markIncomplete = (...categories: Array<"lineup" | "participation" | "goals" | "cards">) => categories.forEach((item) => incomplete.add(item));
    const zeroCoverage = () => ({ appearance: "unknown" as const, minutes: "unknown" as const, goals: "unknown" as const, assists: "unknown" as const, cards: "unknown" as const });
    const getPlayer = (id: string, name: string | null): MutablePlayer => {
      let player = players.get(id);
      if (!player) {
        player = { playerId: id, displayName: name, appearanceStatus: null, recordedAppearances: null, lineupAppearances: 0, minutesPlayedMs: null, minutesPrecision: "unknown", goals: null, assists: null, yellowCards: null, redCards: null, coverage: zeroCoverage() };
        players.set(id, player);
      } else if (player.displayName === null && name !== null) player.displayName = name;
      return player;
    };

    for (const match of matches) {
      const rules = await getMatchVisibilityRules(client as PoolClient, match.id);
      if (hidden(rules, "lineup") || missing(rules, "lineup")) markIncomplete("lineup");
      if (hidden(rules, "participation") || missing(rules, "participation")) markIncomplete("participation");
      if (hidden(rules, "goals") || missing(rules, "goals")) markIncomplete("goals");
      if (hidden(rules, "cards") || missing(rules, "cards")) markIncomplete("cards");

      const participation = await readMatchParticipation(client as PoolClient, match.id);
      const subjectRows = await client.query<SubjectRow>(
        `SELECT s.id AS subject_id,s.player_id,p.display_name,s.extra_first_name,s.extra_last_name,e.present
         FROM match_lineup_subjects s
         LEFT JOIN players p ON p.id=s.player_id
         LEFT JOIN match_lineups ml ON ml.match_id=s.match_id
           AND ml.revision=(SELECT max(x.revision) FROM match_lineups x WHERE x.match_id=s.match_id)
         LEFT JOIN match_lineup_entries e ON e.lineup_id=ml.id AND e.subject_id=s.id
         WHERE s.match_id=$1`, [match.id],
      );
      const subjects = new Map(subjectRows.rows.map((row) => [row.subject_id, row]));
      const participationBySubject = new Map(participation.entries.map((entry) => [entry.subjectId, entry]));
      const listedPlayerIds = new Set<string>();
      for (const row of subjectRows.rows) {
        const lineupHidden = hidden(rules, "lineup", row.subject_id);
        if (row.player_id !== null && row.present === true && !lineupHidden && !listedPlayerIds.has(row.player_id)) {
          listedPlayerIds.add(row.player_id);
          const player = getPlayer(row.player_id, row.display_name);
          player.lineupAppearances += 1;
        }
        if (missing(rules, "lineup", row.subject_id)) markIncomplete("lineup");
        if (missing(rules, "participation", row.subject_id)
          || missing(rules, "participation", row.subject_id, "appearance")
          || missing(rules, "participation", row.subject_id, "status")
          || missing(rules, "participation", row.subject_id, "minutes")) {
          markIncomplete("participation");
        }
        const fact = participationBySubject.get(row.subject_id);
        if (!fact || row.player_id === null) {
          if (scope.kind === "match" && row.player_id === null && !hidden(rules, "lineup", row.subject_id) && !hidden(rules, "participation", row.subject_id)) {
            const appearanceHidden = hidden(rules, "participation", row.subject_id, "appearance")
              || hidden(rules, "participation", row.subject_id, "status");
            const minutesHidden = hidden(rules, "participation", row.subject_id, "minutes");
            if (appearanceHidden || minutesHidden) markIncomplete("participation");
            extras.push({
              subjectId: row.subject_id,
              displayName: displayName(row),
              appearanceStatus: appearanceHidden ? "unknown" : fact?.status ?? "unknown",
              minutesPlayedMs: fact && !minutesHidden ? fact.minutesPlayedMs : null,
              minutesPrecision: fact && !minutesHidden ? fact.minutesPrecision : "unknown",
            });
          }
          continue;
        }
        if (lineupHidden) {
          markIncomplete("lineup");
          continue;
        }
        const appearanceHidden = hidden(rules, "participation", row.subject_id) || hidden(rules, "participation", row.subject_id, "appearance") || hidden(rules, "participation", row.subject_id, "status");
        const minutesHidden = hidden(rules, "participation", row.subject_id, "minutes");
        if (appearanceHidden) markIncomplete("participation");
        if (minutesHidden) markIncomplete("participation");
        const player = getPlayer(row.player_id, row.display_name);
        const status = appearanceHidden ? "unknown" : fact.status;
        if (scope.kind === "match") {
          player.appearanceStatus = status;
          player.recordedAppearances = appearanceHidden ? null : status === "confirmed" ? 1 : status === "excluded" ? 0 : null;
          player.minutesPlayedMs = minutesHidden ? null : fact.minutesPlayedMs;
          player.minutesPrecision = minutesHidden ? "unknown" : fact.minutesPrecision;
          player.coverage.appearance = appearanceHidden || status === "unknown" ? "unknown" : "complete";
          player.coverage.minutes = minutesHidden || fact.minutesPlayedMs === null ? "unknown" : fact.minutesPrecision === "partial" || fact.minutesPrecision === "provisional" ? "partial" : "complete";
        } else {
          if (!appearanceHidden && (status === "confirmed" || status === "excluded")) {
            player.recordedAppearances = (player.recordedAppearances ?? 0) + (status === "confirmed" ? 1 : 0);
            player.coverage.appearance = "partial";
          } else if (status === "unknown" || appearanceHidden) {
            player.coverage.appearance = player.recordedAppearances === null ? "unknown" : "partial";
          }
          if (!minutesHidden && fact.minutesPlayedMs !== null) {
            player.minutesPlayedMs = (player.minutesPlayedMs ?? 0) + fact.minutesPlayedMs;
            player.minutesPrecision = "partial";
            player.coverage.minutes = "partial";
          } else {
            player.coverage.minutes = player.minutesPlayedMs === null ? "unknown" : "partial";
          }
        }
      }

      const events = await client.query<EventRow>(
        `SELECT e.id,e.kind,e.scorer_subject_id,e.assist_subject_id,e.subject_id,e.player_id,e.assist_player_id,
                scorer.player_id AS scorer_player_id,assist.player_id AS assist_resolved_player_id
         FROM match_events e
         LEFT JOIN match_lineup_subjects scorer ON scorer.id=e.scorer_subject_id AND scorer.match_id=e.match_id
         LEFT JOIN match_lineup_subjects assist ON assist.id=e.assist_subject_id AND assist.match_id=e.match_id
         WHERE e.match_id=$1 AND e.retired_at IS NULL AND e.credited_side='team'
           AND e.kind IN ('goal','yellow_card','red_card') ORDER BY e.id`, [match.id],
      );
      for (const event of events.rows) {
        const legacyId = event.player_id;
        const attributedId = (event.kind === "goal" ? event.scorer_player_id : null) ?? legacyId;
        const subjectId = (event.kind === "goal" ? event.scorer_subject_id : event.subject_id)
          ?? (attributedId === null ? null : subjectRows.rows.find((candidate) => candidate.player_id === attributedId)?.subject_id ?? null);
        if (event.kind === "goal") {
          if (["scorer", "minute", "assist", "subtype"].some((field) =>
            hidden(rules, "goals", event.id, field) || missing(rules, "goals", event.id, field),
          ) || hidden(rules, "goals", event.id) || missing(rules, "goals", event.id)) markIncomplete("goals");
          const goalHidden = hidden(rules, "goals", event.id, "scorer") || hidden(rules, "goals", event.id);
          if (attributedId !== null && !goalHidden) {
            const subject = subjectId ? subjects.get(subjectId) : subjectRows.rows.find((candidate) => candidate.player_id === attributedId);
            if (subject?.player_id) {
              const player = getPlayer(subject.player_id, subject.display_name);
              player.goals = (player.goals ?? 0) + 1;
              player.coverage.goals = "partial";
            }
          } else if (goalHidden) markIncomplete("goals");
          const assistSubject = event.assist_subject_id ? subjects.get(event.assist_subject_id) : subjectRows.rows.find((candidate) => candidate.player_id === event.assist_player_id);
          if (missing(rules, "goals", event.id, "assist") || missing(rules, "goals", event.id)) markIncomplete("goals");
          const assistHidden = hidden(rules, "goals", event.id, "assist") || hidden(rules, "goals", event.id);
          const assistPlayerId = event.assist_resolved_player_id ?? event.assist_player_id;
          if (assistPlayerId && assistSubject?.player_id && !assistHidden) {
            const player = getPlayer(assistSubject.player_id, assistSubject.display_name);
            player.assists = (player.assists ?? 0) + 1;
            player.coverage.assists = "partial";
          } else if (assistHidden) markIncomplete("goals");
        } else {
          const eventRuleHidden = hidden(rules, "cards", event.id);
          const personHidden = hidden(rules, "cards", event.id, "person");
          const kindHidden = hidden(rules, "cards", event.id, "kind");
          if (["person", "kind", "minute"].some((field) =>
            hidden(rules, "cards", event.id, field) || missing(rules, "cards", event.id, field),
          ) || eventRuleHidden || missing(rules, "cards", event.id)) markIncomplete("cards");
          const cardHidden = eventRuleHidden || personHidden || kindHidden;
          const cardSubject = subjectId ? subjects.get(subjectId) : subjectRows.rows.find((candidate) => candidate.player_id === attributedId);
          if (attributedId && cardSubject?.player_id && !cardHidden) {
            const player = getPlayer(cardSubject.player_id, cardSubject.display_name);
            if (event.kind === "yellow_card") player.yellowCards = (player.yellowCards ?? 0) + 1;
            else player.redCards = (player.redCards ?? 0) + 1;
            player.coverage.cards = "partial";
          } else if (cardHidden) markIncomplete("cards");
        }
      }
    }

    for (const player of players.values()) {
      if (player.goals !== null) player.coverage.goals = "partial";
      if (player.assists !== null) player.coverage.assists = "partial";
      if (player.yellowCards !== null || player.redCards !== null) player.coverage.cards = "partial";
      if (scope.kind !== "match" && player.recordedAppearances !== null) player.coverage.appearance = "partial";
    }

    return {
      scope: {
        kind: scope.kind, id: scope.id,
        matchState: scope.kind === "match" ? (matches[0]!.status === "completed" ? "completed" : "live") : null,
        publishedOnly: true,
        officialOnly: !scope.includeFriendlies,
        includeFriendlies: scope.includeFriendlies,
      },
      isIncomplete: incomplete.size > 0 || [...players.values()].some((player) => Object.values(player.coverage).some((value) => value !== "complete")),
      incompleteCategories: [...incomplete].sort(),
      players: [...players.values()].sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? "") || a.playerId.localeCompare(b.playerId)),
      matchExtras: scope.kind === "match" ? extras : [],
    };
  });
}
