import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiService } from '../src/services/api';
import { authService } from '../src/services/auth';

const matchId = 'aaaaaaaa-1111-4111-8111-111111111111';
const saved = {
  matchId, revision: 2, sourceKind: 'admin_entry', recordedBy: 'admin', reason: null,
  createdAt: '2026-11-01T18:00:00.000Z',
  players: [{ id: 'bbbbbbbb-2222-4222-8222-222222222222', displayName: 'Ada Rossi' }],
};
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

describe('admin match lineup API transport', () => {
  it('sends authenticated GET and PUT to the persisted admin endpoint', async () => {
    vi.spyOn(authService, 'getAuthHeaders').mockReturnValue({ Authorization: 'Bearer test-token' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => saved })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => saved });
    globalThis.fetch = fetchMock as typeof fetch;

    expect((await apiService.getAdminMatchLineup(matchId)).success).toBe(true);
    const replacement = { expectedRevision: saved.revision, playerIds: [saved.players[0].id], reason: 'Verifica' };
    expect((await apiService.replaceAdminMatchLineup(matchId, replacement)).success).toBe(true);

    const [getUrl, getOptions] = fetchMock.mock.calls[0];
    expect(getUrl).toContain(`/api/v1/admin/matches/${matchId}/lineup`);
    expect(new Headers((getOptions as RequestInit).headers).get('Authorization')).toBe('Bearer test-token');
    const [, putOptions] = fetchMock.mock.calls[1];
    expect((putOptions as RequestInit).method).toBe('PUT');
    expect(new Headers((putOptions as RequestInit).headers).get('Authorization')).toBe('Bearer test-token');
    expect(JSON.parse(String((putOptions as RequestInit).body))).toEqual(replacement);
  });
});
