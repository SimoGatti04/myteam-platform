export type StandingsTiebreak = "goal_difference" | "goals_for" | "wins" | "head_to_head";

export interface StandingsParticipant {
  participantId: string;
  teamName: string;
  isOurTeam: boolean;
  pointsAdjustment?: number;
}

export interface StandingsMatch {
  homeParticipantId: string;
  awayParticipantId: string;
  status: "scheduled" | "to_be_scheduled" | "postponed" | "cancelled" | "completed";
  isLive: boolean;
  homeScore: number | null;
  awayScore: number | null;
}

export interface CompetitionStandingsRules {
  pointsWin?: number;
  pointsDraw?: number;
  pointsLoss?: number;
  tiebreakPriority?: StandingsTiebreak[];
}

export interface CompetitionStandingRow {
  participantId: string;
  teamName: string;
  isOurTeam: boolean;
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  basePoints: number;
  pointsAdjustment: number;
  points: number;
  rank: number;
}

export interface CompetitionStandings {
  rows: CompetitionStandingRow[];
  hasMissingResults: boolean;
}

const DEFAULT_TIEBREAK_PRIORITY: StandingsTiebreak[] = [
  "goal_difference",
  "goals_for",
  "wins",
  "head_to_head",
];

/** Calculate the one current competition table from valid, persisted match scores. */
export function calculateCompetitionStandings(
  participants: StandingsParticipant[],
  matches: StandingsMatch[],
  rules: CompetitionStandingsRules = {},
): CompetitionStandings {
  const pointsWin = rules.pointsWin ?? 3;
  const pointsDraw = rules.pointsDraw ?? 1;
  const pointsLoss = rules.pointsLoss ?? 0;
  const priority = rules.tiebreakPriority ?? DEFAULT_TIEBREAK_PRIORITY;
  const allowedTiebreaks = new Set<StandingsTiebreak>(["goal_difference", "goals_for", "wins", "head_to_head"]);
  if (priority.some((item) => !allowedTiebreaks.has(item)) || new Set(priority).size !== priority.length) {
    throw new Error("standings_tiebreak_priority_invalid");
  }
  const participantById = new Map<string, StandingsParticipant>();
  for (const participant of participants) {
    if (participantById.has(participant.participantId)) throw new Error("duplicate_standings_participant");
    participantById.set(participant.participantId, participant);
  }

  const totals = new Map<string, Omit<CompetitionStandingRow, "rank">>();
  for (const participant of participants) {
    const pointsAdjustment = participant.pointsAdjustment ?? 0;
    totals.set(participant.participantId, {
      participantId: participant.participantId,
      teamName: participant.teamName,
      isOurTeam: participant.isOurTeam,
      played: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      goalDifference: 0,
      basePoints: 0,
      pointsAdjustment,
      points: pointsAdjustment,
    });
  }

  const validMatches: StandingsMatch[] = [];
  let hasMissingResults = false;
  for (const match of matches) {
    if (match.status === "cancelled") continue;
    if (!participantById.has(match.homeParticipantId) || !participantById.has(match.awayParticipantId)) {
      throw new Error("standings_match_participant_not_found");
    }
    const isPlayed = match.isLive || match.status === "completed";
    if (!isPlayed) continue;
    if (match.homeScore === null || match.awayScore === null) {
      hasMissingResults = true;
      continue;
    }
    validMatches.push(match);
    const home = totals.get(match.homeParticipantId)!;
    const away = totals.get(match.awayParticipantId)!;
    home.played += 1;
    away.played += 1;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;
    if (match.homeScore > match.awayScore) {
      home.wins += 1;
      away.losses += 1;
      home.basePoints += pointsWin;
      away.basePoints += pointsLoss;
    } else if (match.homeScore < match.awayScore) {
      away.wins += 1;
      home.losses += 1;
      away.basePoints += pointsWin;
      home.basePoints += pointsLoss;
    } else {
      home.draws += 1;
      away.draws += 1;
      home.basePoints += pointsDraw;
      away.basePoints += pointsDraw;
    }
  }

  for (const row of totals.values()) {
    row.goalDifference = row.goalsFor - row.goalsAgainst;
    row.points = row.basePoints + row.pointsAdjustment;
  }

  let groups: string[][] = [];
  const idsByPoints = new Map<number, string[]>();
  for (const row of totals.values()) {
    const group = idsByPoints.get(row.points) ?? [];
    group.push(row.participantId);
    idsByPoints.set(row.points, group);
  }
  groups = [...idsByPoints.entries()]
    .sort(([a], [b]) => b - a)
    .map(([, ids]) => ids.sort());

  for (const tiebreak of priority) {
    groups = groups.flatMap((group) => {
      if (group.length < 2) return [group];
      const values = tiebreak === "head_to_head"
        ? headToHeadPoints(group, validMatches, pointsWin, pointsDraw, pointsLoss)
        : new Map(group.map((id) => {
            const row = totals.get(id)!;
            const value = tiebreak === "goal_difference" ? row.goalDifference
              : tiebreak === "goals_for" ? row.goalsFor
                : row.wins;
            return [id, value] as const;
          }));
      if (!values) return [group];
      const split = new Map<number, string[]>();
      for (const id of group) {
        const value = values.get(id)!;
        const rows = split.get(value) ?? [];
        rows.push(id);
        split.set(value, rows);
      }
      return [...split.entries()].sort(([a], [b]) => b - a).map(([, ids]) => ids.sort());
    });
  }

  const rows: CompetitionStandingRow[] = [];
  let offset = 0;
  for (const group of groups) {
    const rank = offset + 1;
    for (const id of group.sort()) rows.push({ ...totals.get(id)!, rank });
    offset += group.length;
  }
  return { rows, hasMissingResults };
}

function headToHeadPoints(
  group: string[],
  matches: StandingsMatch[],
  pointsWin: number,
  pointsDraw: number,
  pointsLoss: number,
): Map<string, number> | null {
  const members = new Set(group);
  const pairings = new Set<string>();
  const points = new Map(group.map((id) => [id, 0]));
  for (const match of matches) {
    if (!members.has(match.homeParticipantId) || !members.has(match.awayParticipantId)) continue;
    pairings.add([match.homeParticipantId, match.awayParticipantId].sort().join("\u0000"));
    if (match.homeScore! > match.awayScore!) {
      points.set(match.homeParticipantId, points.get(match.homeParticipantId)! + pointsWin);
      points.set(match.awayParticipantId, points.get(match.awayParticipantId)! + pointsLoss);
    } else if (match.homeScore! < match.awayScore!) {
      points.set(match.awayParticipantId, points.get(match.awayParticipantId)! + pointsWin);
      points.set(match.homeParticipantId, points.get(match.homeParticipantId)! + pointsLoss);
    } else {
      points.set(match.homeParticipantId, points.get(match.homeParticipantId)! + pointsDraw);
      points.set(match.awayParticipantId, points.get(match.awayParticipantId)! + pointsDraw);
    }
  }
  if (pairings.size !== (group.length * (group.length - 1)) / 2) return null;
  return points;
}
