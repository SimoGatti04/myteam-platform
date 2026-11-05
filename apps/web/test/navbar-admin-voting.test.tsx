import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider, useApp } from '../src/context/AppContext';
import { Navbar } from '../src/components/Navbar';
import { apiService } from '../src/services/api';
import type { AdminTeamDto, PublicTeamDto } from '@myteam/contracts';

const adminTeam: AdminTeamDto = {
  id: 1,
  name: 'ASD Aurora Calcio',
  crestUrl: null,
  primaryColor: null,
  secondaryColor: null,
  currentSeasonId: null,
  publishedAt: '2026-11-01T10:00:00.000Z',
};

const publicTeam: PublicTeamDto = {
  name: 'ASD Aurora Calcio',
  crestUrl: 'https://example.test/crest.png',
  primaryColor: null,
  secondaryColor: null,
  currentSeason: null,
};

function AuthHarness() {
  const { loginAdminWithToken, setAdminMode, adminTab } = useApp();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setAdminMode(true);
          void loginAdminWithToken('test-admin-token');
        }}
      >
        Login di prova
      </button>
      <span data-testid="admin-tab">{adminTab}</span>
    </>
  );
}

describe('Navbar admin voting access', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.spyOn(apiService, 'getPublicTeam').mockResolvedValue({ success: true, data: publicTeam });
    vi.spyOn(apiService, 'getAdminTeam').mockResolvedValue({ success: true, data: adminTeam });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the real Votazioni admin entry after a verified login (not demo-only)', async () => {
    render(
      <AppProvider>
        <Navbar />
        <AuthHarness />
      </AppProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Login di prova' }));

    const votingEntries = await screen.findAllByRole('button', { name: 'Votazioni', hidden: true });
    expect(votingEntries.length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: 'Votazioni (Demo)', hidden: true })).toHaveLength(0);

    fireEvent.click(votingEntries[0]!);
    expect(screen.getByTestId('admin-tab').textContent).toBe('votazioni');
  });
});
