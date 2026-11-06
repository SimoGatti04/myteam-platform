import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MatchLineupDto, PlayerDto, RosterMembershipDto } from '@myteam/contracts';

const mocks = vi.hoisted(() => ({ get: vi.fn(), replace: vi.fn(), roster: vi.fn(), players: vi.fn() }));
vi.mock('../src/services/adminLineupsApi', () => ({ adminLineupsApi: { get: mocks.get, replace: mocks.replace } }));
vi.mock('../src/services/api', () => ({ apiService: { getAdminRosterMemberships: mocks.roster, getAdminPlayers: mocks.players } }));
import { MatchLineupEditor } from '../src/views/admin/MatchLineupEditor';

const matchId = 'aaaaaaaa-1111-4111-8111-111111111111';
const seasonId = 'eeeeeeee-5555-4555-8555-555555555555';
const playerA: PlayerDto = { id: 'bbbbbbbb-2222-4222-8222-222222222222', displayName: 'Ada Rossi' };
const playerB: PlayerDto = { id: 'cccccccc-3333-4333-8333-333333333333', displayName: 'Luca Bianchi' };
const players = [playerA, playerB];
const memberships: RosterMembershipDto[] = [
  { id: 'dddddddd-4444-4444-8444-444444444444', playerId: playerA.id, seasonId, jerseyNumber: 10, activeFrom: '2026-09-01', activeUntil: null },
  { id: 'ffffffff-6666-4666-8666-666666666666', playerId: playerB.id, seasonId, jerseyNumber: null, activeFrom: '2026-09-01', activeUntil: null },
];
const saved: MatchLineupDto = {
  matchId, revision: 3, sourceKind: 'admin_correction', recordedBy: 'admin@example.test', reason: 'Correzione verificata',
  createdAt: '2026-11-01T18:00:00.000Z', players: [playerA],
};
const ok = <T,>(data: T) => ({ success: true as const, data });
const fail = (status: number, message = `errore ${status}`) => ({ success: false as const, status, errorCode: `http_${status}`, message });

beforeEach(() => {
  mocks.get.mockReset().mockResolvedValue(ok(null));
  mocks.replace.mockReset();
  mocks.roster.mockReset().mockResolvedValue(ok(memberships));
  mocks.players.mockReset().mockResolvedValue(ok(players));
});
afterEach(() => cleanup());

function setup() { return render(<MatchLineupEditor matchId={matchId} seasonId={seasonId} />); }

describe('MatchLineupEditor', () => {
  it('loads the actual season roster without preselecting players for a new lineup', async () => {
    setup();
    expect(await screen.findByText('Ada Rossi')).toBeTruthy();
    expect(mocks.roster).toHaveBeenCalledWith({ seasonId });
    expect((screen.getByLabelText('Ada Rossi') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Luca Bianchi') as HTMLInputElement).checked).toBe(false);
  });

  it('loads and displays persisted revision and provenance, then saves explicit selection and reason', async () => {
    mocks.get.mockResolvedValue(ok(saved));
    mocks.replace.mockResolvedValue(ok({ ...saved, revision: 4, reason: 'Motivo aggiornato' }));
    setup();
    expect(await screen.findByText(/Revisione 3/)).toBeTruthy();
    expect(screen.getByText(/Correzione admin/)).toBeTruthy();
    expect((screen.getByLabelText('Ada Rossi') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('Luca Bianchi'));
    fireEvent.change(screen.getByLabelText('Motivo (facoltativo)'), { target: { value: 'Motivo aggiornato' } });
    fireEvent.click(screen.getByRole('button', { name: /Salva distinta/ }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith(matchId, {
      expectedRevision: saved.revision, playerIds: [playerA.id, playerB.id], reason: 'Motivo aggiornato',
    }));
    expect((await screen.findByRole('status')).textContent).toMatch(/revisione 4/i);
  });

  it('blocks the PUT when preflight detects a newer persisted revision', async () => {
    mocks.get.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ ...saved, revision: 4, players: [playerB] }))
      .mockResolvedValueOnce(ok({ ...saved, revision: 4, players: [playerB] }));
    setup();
    expect(await screen.findByText(/Revisione 3/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Luca Bianchi'));
    fireEvent.click(screen.getByRole('button', { name: /Salva distinta/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cambiata sul server/i);
    expect(mocks.replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Ricarica versione server' }));
    expect((await screen.findByLabelText('Luca Bianchi') as HTMLInputElement).checked).toBe(true);
  });

  it('surfaces HTTP 409 and requires reload instead of pretending to save', async () => {
    mocks.get.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved))
      .mockResolvedValueOnce(ok({ ...saved, revision: 4, players: [playerB] }));
    mocks.replace.mockResolvedValue(fail(409, 'Conflitto server'));
    setup();
    expect(await screen.findByText('Ada Rossi')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Luca Bianchi'));
    fireEvent.click(screen.getByRole('button', { name: /Salva distinta/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Conflitto rilevato/i);
    fireEvent.click(screen.getByRole('button', { name: 'Ricarica versione server' }));
    expect(await screen.findByText(/Revisione 4/)).toBeTruthy();
    expect(mocks.get).toHaveBeenCalledTimes(3);
    expect(mocks.replace).toHaveBeenCalledTimes(1);
  });

  it('reports 401 and 403 access errors without a success state', async () => {
    mocks.get.mockResolvedValue(fail(401, 'non autorizzato'));
    setup();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Sessione admin scaduta/i);
    expect(screen.queryByText(/Distinta salvata/)).toBeNull();
    cleanup();
    mocks.get.mockResolvedValue(fail(403, 'vietato'));
    setup();
    expect((await screen.findByRole('alert')).textContent).toMatch(/permessi admin/i);
  });

  it('shows retryable network failures and does not display persisted success', async () => {
    mocks.get.mockRejectedValueOnce(new Error('Rete non disponibile'));
    setup();
    expect((await screen.findByRole('alert')).textContent).toContain('Rete non disponibile');
    expect(screen.getByRole('button', { name: /Riprova/ })).toBeTruthy();
    expect(screen.queryByText(/Distinta salvata/)).toBeNull();
  });

  it('retries a transient load failure and then shows the server roster', async () => {
    mocks.get.mockRejectedValueOnce(new Error('Rete non disponibile')).mockResolvedValueOnce(ok(saved));
    setup();
    expect((await screen.findByRole('alert')).textContent).toContain('Rete non disponibile');
    fireEvent.click(screen.getByRole('button', { name: /Riprova/ }));
    expect(await screen.findByText(/Revisione 3/)).toBeTruthy();
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('reports 404 and does not issue a save', async () => {
    mocks.get.mockResolvedValue(fail(404, 'partita mancante'));
    setup();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Partita o stagione non trovata/i);
    expect(mocks.replace).not.toHaveBeenCalled();
  });
});
