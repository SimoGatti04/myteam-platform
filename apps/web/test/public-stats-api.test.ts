import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPublicStats, PublicStatsApiError } from '../src/services/publicStatsApi';

afterEach(() => vi.restoreAllMocks());

const payload = {
  scope: { status: 'completed', officialOnly: true, publishedOnly: true, includeFriendlies: false, seasonId: null, competitionId: null },
  team: { recordedMatches: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0, goalDifference: 2, winRatePercentage: 100, streak: ['W'] },
  players: [],
  leaderboards: { topScorers: [], topRecordedAppearances: [], topAwards: [] },
};

describe('public stats API', () => {
  it('loads the exact public DTO without credentials and defaults to official matches', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
    await expect(getPublicStats()).resolves.toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/public/stats', expect.objectContaining({ method: 'GET', credentials: 'omit' }));
  });

  it('requests friendlies only when explicitly enabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ...payload, scope: { ...payload.scope, officialOnly: false, includeFriendlies: true } }), { status: 200 }));
    await getPublicStats({ includeFriendlies: true });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/public/stats?includeFriendlies=true');
  });

  it('preserves HTTP errors, including unpublished-team 404', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    await expect(getPublicStats()).rejects.toMatchObject<Partial<PublicStatsApiError>>({ status: 404 });
  });
});
