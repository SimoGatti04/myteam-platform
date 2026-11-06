export interface PublicPlayerStats {
  playerId: string;
  playerName?: string;
  recordedAppearances: number;
  goals: number;
  yellowCards: number;
  redCards: number;
  awards: { potm: number; playerOfMonth: number; total: number };
}

export interface PublicStatsResponse {
  scope: {
    status: 'completed';
    officialOnly: boolean;
    publishedOnly: true;
    includeFriendlies: boolean;
    seasonId: string | null;
    competitionId: string | null;
  };
  team: {
    recordedMatches: number;
    wins: number;
    draws: number;
    losses: number;
    goalsFor: number;
    goalsAgainst: number;
    goalDifference: number;
    winRatePercentage: number;
    streak: Array<'W' | 'D' | 'L'>;
  };
  players: PublicPlayerStats[];
  leaderboards: {
    topScorers: PublicPlayerStats[];
    topRecordedAppearances: PublicPlayerStats[];
    topAwards: PublicPlayerStats[];
  };
}

export class PublicStatsApiError extends Error {
  constructor(readonly status: number) {
    super(status === 404
      ? 'Le statistiche pubbliche non sono disponibili: la squadra potrebbe non essere pubblicata.'
      : status === 0
        ? 'Impossibile raggiungere il servizio. Controlla la connessione e riprova.'
        : 'Non è stato possibile caricare le statistiche. Riprova tra poco.');
    this.name = 'PublicStatsApiError';
  }
}

export async function getPublicStats(options: { includeFriendlies?: boolean; seasonId?: string; competitionId?: string } = {}): Promise<PublicStatsResponse> {
  const query = new URLSearchParams();
  if (options.includeFriendlies) query.set('includeFriendlies', 'true');
  if (options.seasonId) query.set('seasonId', options.seasonId);
  if (options.competitionId) query.set('competitionId', options.competitionId);

  let response: Response;
  try {
    response = await fetch(`/api/v1/public/stats${query.size ? `?${query}` : ''}`, { method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' } });
  } catch {
    throw new PublicStatsApiError(0);
  }
  if (!response.ok) throw new PublicStatsApiError(response.status);
  return response.json() as Promise<PublicStatsResponse>;
}
