import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppProvider } from '../src/context/AppContext';
import { VotazioniView } from '../src/views/VotazioniView';
import { AdminVotazioniView } from '../src/views/admin/AdminVotazioniView';
import { apiService } from '../src/services/api';
import type {
  PublicPollSummaryDto,
  PublicPollDto,
  AdminPollDto,
  PollDto,
  PlayerDto,
} from '@myteam/contracts';

const POLL_OPEN_ID = '11111111-2222-4333-8444-555555555555';
const POLL_CLOSED_ID = '22222222-3333-4444-8555-666666666666';
const POLL_ANNOUNCED_ID = '33333333-4444-4555-8666-777777777777';
const CANDIDATE_1_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const CANDIDATE_2_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const PLAYER_1_ID = 'cccccccc-3333-4333-8333-333333333333';
const PLAYER_2_ID = 'dddddddd-4444-4444-8444-444444444444';

const publicPollSummary: PublicPollSummaryDto = {
  id: POLL_OPEN_ID,
  kind: 'generic',
  title: 'Miglior gol della stagione',
  description: 'Vota il gol più spettacolare',
  status: 'open',
  voteMode: 'anonymous',
  matchId: null,
  periodStart: null,
  periodEnd: null,
  opensAt: '2026-11-05T12:00:00.000Z',
  closesAt: '2026-11-10T12:00:00.000Z',
  coverImageUrl: null,
};

const publicPollOpenDetail: PublicPollDto = {
  ...publicPollSummary,
  candidates: [
    { id: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi' },
    { id: CANDIDATE_2_ID, playerId: PLAYER_2_ID, displayName: 'Luigi Bianchi' },
  ],
  winners: [],
  results: [],
  totalVotes: 0,
};

const publicPollAnnouncedDetail: PublicPollDto = {
  ...publicPollSummary,
  id: POLL_ANNOUNCED_ID,
  title: 'Gol dell\'anno - Risultati',
  status: 'announced',
  candidates: [
    { id: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi' },
    { id: CANDIDATE_2_ID, playerId: PLAYER_2_ID, displayName: 'Luigi Bianchi' },
  ],
  winners: [
    { id: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi' },
  ],
  results: [
    { candidateId: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi', votes: 15, share: 0.75 },
    { candidateId: CANDIDATE_2_ID, playerId: PLAYER_2_ID, displayName: 'Luigi Bianchi', votes: 5, share: 0.25 },
  ],
  totalVotes: 20,
};

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe('Web Votazioni UI — Public & Admin Verification', () => {
  it('1. Public VotazioniView loads open poll, casts anonymous vote, and receives confirmation', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [publicPollSummary],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: true,
      data: publicPollOpenDetail,
    });
    const castVoteSpy = vi.spyOn(apiService, 'castVote').mockResolvedValue({
      success: true,
      data: { status: 'recorded' },
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    // Attende il caricamento del sondaggio e dei candidati
    await screen.findByText('Miglior gol della stagione');
    expect(screen.getByText('Mario Rossi')).toBeTruthy();
    expect(screen.getByText('Luigi Bianchi')).toBeTruthy();

    // In open status, nessuna percentuale deve essere visibile (Zero Leakage)
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.queryByText(/voti complessivi/i)).toBeNull();

    // Seleziona Mario Rossi
    fireEvent.click(screen.getByText('Mario Rossi'));

    // Clicca Conferma Voto
    const voteBtn = screen.getByRole('button', { name: /Conferma Voto/i });
    fireEvent.click(voteBtn);

    await waitFor(() => {
      expect(castVoteSpy).toHaveBeenCalledWith(POLL_OPEN_ID, {
        candidateId: CANDIDATE_1_ID,
        voterName: undefined,
      });
    });

    // Feedback di successo
    await screen.findByText(/Il tuo voto è stato registrato con successo/i);
  });

  it('2. Public VotazioniView enforces required voter name for named polls with privacy notice', async () => {
    const namedPoll: PublicPollDto = {
      ...publicPollOpenDetail,
      voteMode: 'named',
    };

    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [{ ...publicPollSummary, voteMode: 'named' }],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: true,
      data: namedPoll,
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    await screen.findByText('Miglior gol della stagione');
    // Informativa privacy visibile
    expect(screen.getByText(/Informativa privacy: il tuo nome e la tua preferenza sono visibili esclusivamente all'amministratore/i)).toBeTruthy();

    // Seleziona candidato ma lascia nome vuoto
    fireEvent.click(screen.getByText('Luigi Bianchi'));
    const voteBtn = screen.getByRole('button', { name: /Conferma Voto/i });
    fireEvent.click(voteBtn);

    // Messaggio di validazione
    await screen.findByText(/Inserisci il tuo nome per confermare il voto/i);
  });

  it('3. Public VotazioniView displays friendly error on 409 poll_already_voted (cookie mp_voter duplicate)', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [publicPollSummary],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: true,
      data: publicPollOpenDetail,
    });
    vi.spyOn(apiService, 'castVote').mockResolvedValue({
      success: false,
      status: 409,
      errorCode: 'poll_already_voted',
      message: 'Hai già espresso il tuo voto in questa votazione con questo browser.',
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    await screen.findByText('Mario Rossi');
    fireEvent.click(screen.getByText('Mario Rossi'));
    fireEvent.click(screen.getByRole('button', { name: /Conferma Voto/i }));

    await screen.findByText(/Hai già espresso il tuo voto in questa votazione con questo browser/i);
  });

  it('4. Public VotazioniView displays winners and certified results only in announced status', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [{ ...publicPollSummary, id: POLL_ANNOUNCED_ID, status: 'announced' }],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: true,
      data: publicPollAnnouncedDetail,
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    await screen.findByText('Gol dell\'anno - Risultati');
    expect(screen.getByText('Vincitore Ufficiale')).toBeTruthy();
    expect(screen.getByText('75% (15 voti)')).toBeTruthy();
    expect(screen.getByText('25% (5 voti)')).toBeTruthy();
    expect(screen.getByText('20 voti complessivi')).toBeTruthy();
  });

  it('5. AdminVotazioniView displays polls and provides draft creation and lifecycle triggers', async () => {
    const adminPollSummary: PollDto = {
      id: POLL_OPEN_ID,
      kind: 'generic',
      title: 'Sondaggio Admin Test',
      description: 'Descrizione test',
      status: 'draft',
      voteMode: 'anonymous',
      matchId: null,
      periodStart: null,
      periodEnd: null,
      opensAt: null,
      closesAt: null,
      candidatesFrozenAt: null,
      closedAt: null,
      announcedAt: null,
      coverImageUrl: null,
      createdAt: '2026-11-05T10:00:00.000Z',
      updatedAt: '2026-11-05T10:00:00.000Z',
    };

    const adminPollDetail: AdminPollDto = {
      ...adminPollSummary,
      candidates: [
        { id: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi', sortOrder: 0, voteCount: 0 },
        { id: CANDIDATE_2_ID, playerId: PLAYER_2_ID, displayName: 'Luigi Bianchi', sortOrder: 1, voteCount: 0 },
      ],
      winners: [],
    };

    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({
      success: true,
      data: [adminPollSummary],
    });
    vi.spyOn(apiService, 'getAdminPoll').mockResolvedValue({
      success: true,
      data: adminPollDetail,
    });
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({
      success: true,
      data: [],
    });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Gestione Votazioni e Sondaggi');
    await screen.findByText('Sondaggio Admin Test');

    // Seleziona la riga
    const btn = screen.getByTestId(`poll-item-${POLL_OPEN_ID}`);
    fireEvent.click(btn);

    // Verifica la presenza dei comandi di lifecycle per bozza con candidati sufficienti
    await screen.findByText(/Gestisci Candidati \(2\)/i);
    expect(screen.getByRole('button', { name: /Apri Votazione/i })).toBeTruthy();
  });
});
