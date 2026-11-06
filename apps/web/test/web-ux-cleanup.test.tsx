import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AppProvider } from '../src/context/AppContext';
import { Navbar } from '../src/components/Navbar';
import { App } from '../src/App';
import { HomeView } from '../src/views/HomeView';
import { PartiteView } from '../src/views/PartiteView';
import { RosaView } from '../src/views/RosaView';
import { StatisticheView } from '../src/views/StatisticheView';
import { VotazioniView } from '../src/views/VotazioniView';
import { RealMatchDetailDialog } from '../src/views/match/RealMatchDetailDialog';
import { apiService } from '../src/services/api';
import type { PublicMatchDto, PublicMatchScoreboardDto } from '@myteam/contracts';
import * as publicStatsApi from '../src/services/publicStatsApi';

const MATCH_ID = '11111111-1111-4111-8111-111111111111';

const publicMatch: PublicMatchDto = {
  id: MATCH_ID,
  seasonId: '22222222-2222-4222-8222-222222222222',
  opponentName: 'ASD Rivali FC',
  competitionName: 'Campionato Eccellenza',
  isOfficial: true,
  scheduledAt: '2026-11-05T15:00:00.000Z',
  status: 'completed',
};

const scoreboard: PublicMatchScoreboardDto = {
  matchId: MATCH_ID,
  teamScore: 3,
  opponentScore: 1,
  events: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      matchId: MATCH_ID,
      kind: 'goal',
      side: 'team',
      period: 1,
      minute: 24,
      player: { id: 'p1', displayName: 'Marco Rossi' },
      assist: null,
    },
  ],
};

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe('Web UX Cleanup — Visitor Visibility Verification', () => {
  it('1. Navbar header in visitor mode does not display technical demo/API/environment labels', () => {
    render(
      <AppProvider>
        <Navbar />
      </AppProvider>
    );

    expect(screen.getByText(/Area Riservata/)).toBeTruthy();
    expect(screen.queryByText(/MODALITÀ DIMOSTRATIVA/i)).toBeNull();
    expect(screen.queryByText(/MOCK DI SVILUPPO/i)).toBeNull();
    expect(screen.queryByText(/DATI REALI/i)).toBeNull();
    expect(screen.queryByText(/Core Platform API/i)).toBeNull();
    expect(screen.queryByText(/Passa a Demo/i)).toBeNull();
    expect(screen.queryByText(/myteam-platform • Produzione/i)).toBeNull();
  });

  it('2. Footer in visitor mode shows official team site info and no internal contracts/specs jargon', () => {
    render(
      <AppProvider>
        <App />
      </AppProvider>
    );

    expect(screen.getByText(/Sito ufficiale/)).toBeTruthy();
    expect(screen.getByText(/Tutti i diritti riservati/)).toBeTruthy();
    expect(screen.queryByText(/myteam-platform • PWA & Responsive Web Frontend/i)).toBeNull();
    expect(screen.queryByText(/Conforme a contratti di dominio Core/i)).toBeNull();
    expect(screen.queryByText(/Specifiche di prodotto approvate/i)).toBeNull();
  });

  it('3. HomeView does not expose Core C1/C2 API roadmap notes or DEMO MOCK badges', async () => {
    render(
      <AppProvider>
        <HomeView />
      </AppProvider>
    );

    expect(screen.queryByText(/DEMO MOCK/)).toBeNull();
    expect(screen.queryByText(/server Core \(C1\.1\/C2\)/i)).toBeNull();
    expect(screen.queryByText(/Roadmap Fase 2/i)).toBeNull();
    expect(screen.queryByText(/Stile tecnico neutro/i)).toBeNull();
    expect(screen.queryByText(/porta 3000/i)).toBeNull();
  });

  it('4. PartiteView standings and cards are clean of DEMO MOCK badges and Core API mentions', async () => {
    render(
      <AppProvider>
        <PartiteView />
      </AppProvider>
    );

    expect(screen.queryByText(/DEMO MOCK/)).toBeNull();
    expect(screen.queryByText(/server Core \(C1\.1\/C2\)/i)).toBeNull();
    expect(screen.queryByText(/Classifica Campionato \(Dimostrativa\)/)).toBeNull();
  });

  it('5. RosaView does not render methodology notes with HTTP methods or C1.1/C2 contracts', async () => {
    render(
      <AppProvider>
        <RosaView />
      </AppProvider>
    );

    expect(screen.queryByText(/DEMO MOCK/)).toBeNull();
    expect(screen.queryByText(/GET \/api\/v1\/public\/roster/)).toBeNull();
    expect(screen.queryByText(/membership attive registrate nel backend Core/i)).toBeNull();
    expect(screen.queryByText(/C1\.1\/C2/)).toBeNull();
  });

  it('6. StatisticheView displays user-facing unavailable message and hides internal contract roadmap/demo toggle', async () => {
    vi.spyOn(publicStatsApi, 'getPublicStats').mockRejectedValue(new publicStatsApi.PublicStatsApiError(404));
    render(
      <AppProvider>
        <StatisticheView />
      </AppProvider>
    );

    expect(await screen.findByText('Statistiche non disponibili')).toBeTruthy();
    expect(screen.queryByText(/nelle API Core/i)).toBeNull();
    expect(screen.queryByText(/Core Platform \(C0\/C1\)/i)).toBeNull();
    expect(screen.queryByText(/Modalità Demo/i)).toBeNull();
    expect(screen.queryByText(/dati mock di sviluppo/i)).toBeNull();
    expect(screen.queryByText(/DEMO MOCK/)).toBeNull();
  });

  it('7. VotazioniView displays user-facing empty state and hides milestone/backend jargon', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({ success: true, data: [] });
    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    expect(await screen.findByText('Nessuna votazione attiva')).toBeTruthy();
    expect(screen.queryByText(/Fase 2/i)).toBeNull();
    expect(screen.queryByText(/milestone di backend/i)).toBeNull();
    expect(screen.queryByText(/Attiva Modalità Demo/i)).toBeNull();
    expect(screen.queryByText(/DEMO MOCK/)).toBeNull();
  });

  it('8. RealMatchDetailDialog displays "Tabellino ufficiale" instead of "DATI DAL SERVER" and omits API path', async () => {
    vi.spyOn(apiService, 'getPublicMatch').mockResolvedValue({ success: true, data: publicMatch });
    vi.spyOn(apiService, 'getPublicMatchScoreboard').mockResolvedValue({ success: true, data: scoreboard });

    render(<RealMatchDetailDialog matchId={MATCH_ID} onClose={() => undefined} />);

    await screen.findByText('3 - 1');
    expect(screen.getByText('Tabellino ufficiale')).toBeTruthy();
    expect(screen.queryByText('DATI DAL SERVER')).toBeNull();
    expect(screen.queryByText(/\/api\/v1\/public\/matches/)).toBeNull();
    expect(screen.queryByText(/modalità reale/i)).toBeNull();
  });
});
