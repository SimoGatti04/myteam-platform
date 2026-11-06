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

type AdminPollResult = Awaited<ReturnType<typeof apiService.getAdminPoll>>;
type AdminPollVotesResult = Awaited<ReturnType<typeof apiService.getAdminPollVotes>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAdminVote(pollId: string, voterName: string, playerDisplayName: string, id: string) {
  return {
    id,
    pollId,
    candidateId: CANDIDATE_1_ID,
    playerId: PLAYER_1_ID,
    playerDisplayName,
    voterName,
    createdAt: '2026-11-05T12:34:00.000Z',
  };
}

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

function makeAdminPollSummary(
  id: string,
  title: string,
  status: PollDto['status'] = 'draft',
): PollDto {
  return {
    id,
    kind: 'generic',
    title,
    description: 'Descrizione test',
    status,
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
}

function makeAdminPollDetail(summary: PollDto): AdminPollDto {
  return {
    ...summary,
    candidates: [
      { id: CANDIDATE_1_ID, playerId: PLAYER_1_ID, displayName: 'Mario Rossi', sortOrder: 0, voteCount: summary.status === 'draft' ? 0 : 1 },
      { id: CANDIDATE_2_ID, playerId: PLAYER_2_ID, displayName: 'Luigi Bianchi', sortOrder: 1, voteCount: 0 },
    ],
    winners: [],
  };
}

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
    const adminPollSummary = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    const adminPollDetail = makeAdminPollDetail(adminPollSummary);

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
    expect(document.querySelector('.admin-voting-layout--selected')).toBeTruthy();
  });

  it('6. Public VotazioniView distinguishes offline/API error from a real empty list and retries explicitly', async () => {
    const spy = vi.spyOn(apiService, 'getPublicPolls').mockResolvedValueOnce({
      success: false,
      status: 0,
      errorCode: 'network_offline',
      message: 'Server non raggiungibile (offline o connessione assente)',
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    await screen.findByText('Impossibile caricare le votazioni');
    expect(screen.queryByText('Nessuna votazione attiva')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();

    spy.mockResolvedValueOnce({ success: true, data: [] });
    fireEvent.click(screen.getByRole('button', { name: /Riprova/i }));

    await screen.findByText('Nessuna votazione attiva');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('7. Public VotazioniView shows a distinct detail error with retry instead of an endless spinner', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [publicPollSummary],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: false,
      status: 500,
      errorCode: 'internal_error',
      message: 'Errore interno del server.',
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    await screen.findByText('Impossibile caricare questa votazione');
    expect(screen.queryByText('Caricamento sondaggio...')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('non è disponibile');
    expect(screen.getByRole('button', { name: /Riprova/i })).toBeTruthy();
  });

  it('8. Public VotazioniView uses native, focusable radio controls for candidate selection', async () => {
    vi.spyOn(apiService, 'getPublicPolls').mockResolvedValue({
      success: true,
      data: [publicPollSummary],
    });
    vi.spyOn(apiService, 'getPublicPoll').mockResolvedValue({
      success: true,
      data: publicPollOpenDetail,
    });

    render(
      <AppProvider>
        <VotazioniView />
      </AppProvider>
    );

    const firstRadio = await screen.findByRole('radio', { name: 'Vota Mario Rossi' });
    const secondRadio = screen.getByRole('radio', { name: 'Vota Luigi Bianchi' });
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect((firstRadio as HTMLInputElement).type).toBe('radio');
    expect((firstRadio as HTMLInputElement).name).toBe(`candidate-${POLL_OPEN_ID}`);

    firstRadio.focus();
    expect(document.activeElement).toBe(firstRadio);

    fireEvent.click(secondRadio);
    expect((secondRadio as HTMLInputElement).checked).toBe(true);
    expect((firstRadio as HTMLInputElement).checked).toBe(false);
  });

  it('9. Admin create dialog is an accessible dialog, exposes unavailable POTM/POM without simulating eligibility, and responds to Escape', async () => {
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Gestione Votazioni e Sondaggi');
    const trigger = screen.getByRole('button', { name: /Nuova Votazione/i });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Nuova Votazione' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.querySelector('.admin-voting-dialog')).toBe(dialog);
    expect(document.querySelector('style')?.textContent).toContain('min-width: 900px');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    const potmOption = screen.getByRole('option', { name: /POTM - Uomo Partita/i }) as HTMLOptionElement;
    const monthOption = screen.getByRole('option', { name: /Giocatore del Mese/i }) as HTMLOptionElement;
    expect(potmOption.disabled).toBe(true);
    expect(monthOption.disabled).toBe(true);
    expect(screen.getAllByText(/non disponibile/i)).toHaveLength(2);

    const closeButton = screen.getByRole('button', { name: 'Chiudi' });
    const submitButton = screen.getByRole('button', { name: 'Crea Bozza' });
    submitButton.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(closeButton);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('10. Admin detail maps an HTTP failure to an accessible error with explicit retry instead of an endless spinner', async () => {
    const summary = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [summary] });
    const detailSpy = vi.spyOn(apiService, 'getAdminPoll')
      .mockResolvedValueOnce({
        success: false,
        status: 500,
        errorCode: 'internal_error',
        message: 'Errore interno del server.',
      })
      .mockResolvedValueOnce({ success: true, data: makeAdminPollDetail(summary) });
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Sondaggio Admin Test');
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));

    const alert = await screen.findByTestId('admin-poll-detail-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Errore interno del server.');
    expect(screen.queryByText('Caricamento dettagli...')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Riprova dettaglio' }));
    await screen.findByRole('heading', { name: 'Sondaggio Admin Test' });
    expect(screen.queryByTestId('admin-poll-detail-error')).toBeNull();
    expect(detailSpy).toHaveBeenCalledTimes(2);
  });

  it('11. Admin detail handles a rejected promise without leaving the loading state active', async () => {
    const summary = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [summary] });
    vi.spyOn(apiService, 'getAdminPoll').mockRejectedValueOnce(new Error('network failure'));
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Sondaggio Admin Test');
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));

    const alert = await screen.findByTestId('admin-poll-detail-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Controlla la connessione e riprova.');
    expect(screen.queryByText('Caricamento dettagli...')).toBeNull();
    expect(screen.getByRole('button', { name: 'Riprova dettaglio' })).toBeTruthy();
  });

  it('12. Admin detail clears a stale error when navigating to another poll', async () => {
    const first = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    const second = makeAdminPollSummary(POLL_CLOSED_ID, 'Sondaggio Admin Secondo', 'closed');
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [first, second] });
    vi.spyOn(apiService, 'getAdminPoll').mockImplementation(async (id: string) => {
      if (id === first.id) {
        return {
          success: false,
          status: 503,
          errorCode: 'service_unavailable',
          message: 'Servizio temporaneamente non disponibile.',
        };
      }
      return { success: true, data: makeAdminPollDetail(second) };
    });
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByRole('button', { name: 'Sondaggio Admin Secondo' });
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));
    await screen.findByTestId('admin-poll-detail-error');

    fireEvent.click(screen.getByTestId(`poll-item-${POLL_CLOSED_ID}`));
    await screen.findByRole('heading', { name: 'Sondaggio Admin Secondo' });
    expect(screen.queryByTestId('admin-poll-detail-error')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Riprova dettaglio' })).toBeNull();

    // Reselezionare la stessa votazione non deve svuotare il dettaglio già caricato.
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_CLOSED_ID}`));
    expect(screen.getByRole('heading', { name: 'Sondaggio Admin Secondo' })).toBeTruthy();
    expect(screen.queryByText('Caricamento dettagli...')).toBeNull();
  });

  it('13. Admin vote audit exposes an API error and retries without hiding the loaded poll detail', async () => {
    const summary = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [summary] });
    vi.spyOn(apiService, 'getAdminPoll').mockResolvedValue({ success: true, data: makeAdminPollDetail(summary) });
    const votesSpy = vi.spyOn(apiService, 'getAdminPollVotes')
      .mockResolvedValueOnce({
        success: false,
        status: 502,
        errorCode: 'upstream_error',
        message: 'Servizio voti non disponibile.',
      })
      .mockResolvedValueOnce({
        success: true,
        data: [{
          id: 'eeeeeeee-5555-4555-8555-555555555555',
          pollId: POLL_OPEN_ID,
          candidateId: CANDIDATE_1_ID,
          playerId: PLAYER_1_ID,
          playerDisplayName: 'Mario Rossi',
          voterName: null,
          createdAt: '2026-11-05T12:34:00.000Z',
        }],
      });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Sondaggio Admin Test');
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));

    await screen.findByRole('heading', { name: 'Sondaggio Admin Test' });
    const votesAlert = await screen.findByTestId('admin-poll-votes-error');
    expect(votesAlert.getAttribute('role')).toBe('alert');
    expect(votesAlert.textContent).toContain('Servizio voti non disponibile.');

    fireEvent.click(screen.getByRole('button', { name: 'Riprova voti' }));
    await screen.findByText(/Mario Rossi/);
    await waitFor(() => expect(screen.queryByTestId('admin-poll-votes-error')).toBeNull());
    expect(votesSpy).toHaveBeenCalledTimes(2);
  });

  it('14. Admin detail ignores a late response for poll A after navigating to poll B', async () => {
    const first = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Primo');
    const second = makeAdminPollSummary(POLL_CLOSED_ID, 'Sondaggio Admin Secondo', 'closed');
    const firstDetail = deferred<AdminPollResult>();
    const secondDetail = deferred<AdminPollResult>();
    const detailSpy = vi.spyOn(apiService, 'getAdminPoll').mockImplementation((id: string) =>
      id === first.id ? firstDetail.promise : secondDetail.promise
    );
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [first, second] });
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByRole('button', { name: 'Sondaggio Admin Secondo' });
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));
    await waitFor(() => expect(detailSpy).toHaveBeenCalledWith(POLL_OPEN_ID));

    fireEvent.click(screen.getByTestId(`poll-item-${POLL_CLOSED_ID}`));
    await waitFor(() => expect(detailSpy).toHaveBeenCalledWith(POLL_CLOSED_ID));

    secondDetail.resolve({ success: true, data: makeAdminPollDetail(second) });
    await screen.findByRole('heading', { name: 'Sondaggio Admin Secondo' });

    firstDetail.resolve({ success: true, data: makeAdminPollDetail(first) });
    await firstDetail.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(detailSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: 'Sondaggio Admin Secondo' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Sondaggio Admin Primo' })).toBeNull();
    expect(screen.queryByTestId('admin-poll-detail-error')).toBeNull();
    expect(screen.getByTestId('admin-poll-detail-panel').getAttribute('aria-busy')).toBe('false');
  });

  it('15. Admin vote audit ignores late votes when the selected poll changes during loading', async () => {
    const first = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Primo');
    const second = makeAdminPollSummary(POLL_CLOSED_ID, 'Sondaggio Admin Secondo', 'closed');
    const firstVotes = deferred<AdminPollVotesResult>();
    const votesSpy = vi.spyOn(apiService, 'getAdminPollVotes').mockImplementation((id: string) => {
      if (id === first.id) return firstVotes.promise;
      return Promise.resolve({
        success: true,
        data: [
          makeAdminVote(
            second.id,
            'Votante B',
            'Mario Rossi',
            'bbbbbbbb-6666-4666-8666-666666666666',
          ),
        ],
      });
    });
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [first, second] });
    vi.spyOn(apiService, 'getAdminPoll').mockImplementation(async (id: string) => ({
      success: true,
      data: makeAdminPollDetail(id === first.id ? first : second),
    }));

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByRole('button', { name: 'Sondaggio Admin Secondo' });
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));
    await screen.findByRole('heading', { name: 'Sondaggio Admin Primo' });
    await screen.findByText('Caricamento schede...');
    await waitFor(() => expect(votesSpy).toHaveBeenCalledWith(POLL_OPEN_ID));

    fireEvent.click(screen.getByTestId(`poll-item-${POLL_CLOSED_ID}`));
    await screen.findByRole('heading', { name: 'Sondaggio Admin Secondo' });
    await screen.findByText('Votante B');

    firstVotes.resolve({
      success: true,
      data: [
        makeAdminVote(
          first.id,
          'Votante A (stale)',
          'Luigi Bianchi',
          'aaaaaaaa-7777-4777-8777-777777777777',
        ),
      ],
    });
    await firstVotes.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('Votante A (stale)')).toBeNull();
    expect(screen.getByText('Votante B')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sondaggio Admin Secondo' })).toBeTruthy();
    expect(screen.queryByTestId('admin-poll-votes-error')).toBeNull();
  });

  it('16. Admin detail retry preserves focus/ARIA through a second failure and clears aria-busy on success', async () => {
    const summary = makeAdminPollSummary(POLL_OPEN_ID, 'Sondaggio Admin Test');
    const firstRetry = deferred<AdminPollResult>();
    const secondRetry = deferred<AdminPollResult>();
    const detailSpy = vi.spyOn(apiService, 'getAdminPoll')
      .mockResolvedValueOnce({
        success: false,
        status: 500,
        errorCode: 'internal_error',
        message: 'Errore interno del server.',
      })
      .mockImplementationOnce(() => firstRetry.promise)
      .mockImplementationOnce(() => secondRetry.promise);
    vi.spyOn(apiService, 'getAdminPolls').mockResolvedValue({ success: true, data: [summary] });
    vi.spyOn(apiService, 'getAdminPollVotes').mockResolvedValue({ success: true, data: [] });

    render(
      <AppProvider>
        <AdminVotazioniView />
      </AppProvider>
    );

    await screen.findByText('Sondaggio Admin Test');
    fireEvent.click(screen.getByTestId(`poll-item-${POLL_OPEN_ID}`));

    const alert = await screen.findByTestId('admin-poll-detail-error');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(alert.getAttribute('aria-atomic')).toBe('true');

    const panel = screen.getByRole('region', { name: 'Dettaglio votazione' });
    fireEvent.click(screen.getByRole('button', { name: 'Riprova dettaglio' }));
    expect(document.activeElement).toBe(panel);
    expect(panel.getAttribute('aria-busy')).toBe('true');

    firstRetry.resolve({
      success: false,
      status: 502,
      errorCode: 'bad_gateway',
      message: 'Secondo errore remoto.',
    });
    const secondAlert = await screen.findByTestId('admin-poll-detail-error');
    await screen.findByText(/Secondo errore remoto/);
    await waitFor(() => expect(document.activeElement).toBe(secondAlert));
    expect(panel.getAttribute('aria-busy')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Riprova dettaglio' }));
    expect(document.activeElement).toBe(panel);
    expect(panel.getAttribute('aria-busy')).toBe('true');

    secondRetry.resolve({ success: true, data: makeAdminPollDetail(summary) });
    await screen.findByRole('heading', { name: 'Sondaggio Admin Test' });
    await waitFor(() => expect(panel.getAttribute('aria-busy')).toBe('false'));
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(detailSpy).toHaveBeenCalledTimes(3);
  });

});
