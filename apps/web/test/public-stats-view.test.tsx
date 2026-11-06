import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { StatisticheView } from '../src/views/StatisticheView';
import type { PublicStatsResponse } from '../src/services/publicStatsApi';

const appState = { selectedPlayerId: null as string | null, setSelectedPlayerId: vi.fn(), isDemoData: false };
vi.mock('../src/context/AppContext', () => ({ useApp: () => appState }));
vi.mock('../src/services/api', () => ({ apiService: { getDemoTeamStats: vi.fn(() => ({ played: 2, won: 1, drawn: 0, lost: 1, goalsFor: 3, goalsAgainst: 2 })), getDemoPlayerStats: vi.fn(() => [{ id: 'demo-person', displayName: 'Demo Player', appearances: 1, goals: 1, potmCount: 0 }]) } }));
vi.mock('../src/services/publicStatsApi', async () => {
  const actual = await vi.importActual<typeof import('../src/services/publicStatsApi')>('../src/services/publicStatsApi');
  return { ...actual, getPublicStats: vi.fn() };
});
import { getPublicStats, PublicStatsApiError } from '../src/services/publicStatsApi';

afterEach(() => { cleanup(); vi.clearAllMocks(); appState.selectedPlayerId = null; appState.isDemoData = false; });
const response: PublicStatsResponse = {
  scope: { status: 'completed', officialOnly: true, publishedOnly: true, includeFriendlies: false, seasonId: null, competitionId: null },
  team: { recordedMatches: 1, wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 0, goalDifference: 2, winRatePercentage: 100, streak: ['W'] },
  players: [{ playerId: 'p1', playerName: 'Ada Rossi', recordedAppearances: 1, goals: 2, yellowCards: 0, redCards: 0, awards: { potm: 1, playerOfMonth: 0, total: 1 } }],
  leaderboards: { topScorers: [], topRecordedAppearances: [], topAwards: [] },
};

describe('StatisticheView public mode', () => {
  it('renders loaded public stats and exposes friendlies as an explicit opt-in', async () => {
    vi.mocked(getPublicStats).mockResolvedValue(response);
    render(<StatisticheView />);
    expect(screen.getByRole('status').textContent).toContain('Caricamento');
    await screen.findByText('Riepilogo squadra');
    expect(screen.getByText('Partite registrate')).toBeTruthy();
    expect(screen.getByText(/presenze mostrate sono quelle registrate nel sistema/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Includi amichevoli'));
    await waitFor(() => expect(getPublicStats).toHaveBeenLastCalledWith({ includeFriendlies: true }));
  });

  it('keeps demo fixtures out of real mode after 404 and on empty published stats', async () => {
    vi.mocked(getPublicStats).mockRejectedValue(new PublicStatsApiError(404));
    render(<StatisticheView />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Demo Player')).toBeNull();
    expect(screen.queryByText('Modalità demo')).toBeNull();
    vi.mocked(getPublicStats).mockResolvedValue({ ...response, team: { ...response.team, recordedMatches: 0 }, players: [] });
    fireEvent.click(screen.getByRole('button', { name: /Riprova/i }));
    expect(await screen.findByText('Nessuna statistica pubblicata')).toBeTruthy();
    expect(screen.queryByText('Demo Player')).toBeNull();
  });

  it('fits a 390px viewport without forcing horizontal overflow', async () => {
    vi.mocked(getPublicStats).mockResolvedValue(response);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<StatisticheView />);
    await screen.findByText('Riepilogo squadra');
    expect(document.querySelector('.stats-leaderboards')?.getAttribute('class')).toContain('stats-leaderboards');
    expect(screen.getByLabelText('Includi amichevoli')).toBeTruthy();
  });
});
