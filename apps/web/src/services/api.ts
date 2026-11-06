import type {
  PublicTeamDto,
  AdminTeamDto,
  PublicMatchDto,
  PublicMatchesDto,
  PublicRosterDto,
  TeamConfigurationRequest,
  SeasonCreateRequest,
  SeasonDto,
  PlayerCreateRequest,
  PlayerDto,
  RosterMembershipCreateRequest,
  RosterMembershipDto,
  RosterMembershipEndRequest,
  OpponentCreateRequest,
  OpponentDto,
  CompetitionCreateRequest,
  CompetitionDto,
  MatchCreateRequest,
  MatchSchedulePatchRequest,
  MatchDto,
  AdminRosterMembershipsQuery,
  AdminMatchesQuery,
  MatchResultDto,
  MatchResultUpsertRequest,
  MatchEventCreateRequest,
  MatchEventDto,
  AdminMatchEventsDto,
  PublicMatchScoreboardDto,
  PublicPollsDto,
  PublicPollDto,
  PollVoteRequest,
  PollVoteResponse,
  AdminPollsDto,
  AdminPollDto,
  PollCreateRequest,
  PollCandidatesReplaceRequest,
  PollOpenRequest,
  PollAnnounceRequest,
  PollCancelRequest,
  AdminPollVotesDto,
  MatchLineupDto,
  MatchLineupReplaceRequest,
} from '@myteam/contracts';
import { authService } from './auth';
import {
  DEMO_PUBLIC_TEAM,
  DEMO_ADMIN_TEAM,
  DEMO_SEASON,
  DEMO_PAST_SEASON,
  DEMO_COMPETITIONS,
  DEMO_OPPONENTS,
  DEMO_PLAYERS,
  DEMO_ROSTER_MEMBERS,
  DEMO_MATCH_DETAILS,
  DEMO_STANDINGS,
  DEMO_TEAM_STATS_OFFICIAL,
  DEMO_TEAM_STATS_ALL,
  DEMO_PLAYER_STATS,
} from '../fixtures/demoData';
import { applyMatchPreview } from './matchPreviewStore';

export type ApiResult<T> =
  | { success: true; data: T }
  | { success: false; status: number; errorCode: string; message: string };

class ApiService {
  /**
   * Helper generico per fetch con gestione rigida degli errori HTTP.
   * Restituisce sempre un ApiResult tipizzato senza fallback silenziosi.
   */
  private async request<T>(
    url: string,
    options: RequestInit = {}
  ): Promise<ApiResult<T>> {
    try {
      const headers = new Headers(options.headers || {});
      // Inietta Authorization header SOLO per endpoint amministrativi riservati (/admin)
      // NESSUN token amministrativo deve essere inviato nelle richieste pubbliche!
      const isAdminEndpoint = url.includes("/api/v1/admin");
      if (isAdminEndpoint) {
        const authHeaders = authService.getAuthHeaders();
        for (const [k, v] of Object.entries(authHeaders)) {
          if (!headers.has(k)) {
            headers.set(k, v);
          }
        }
      }

      const res = await fetch(url, {
        ...options,
        headers,
      });

      if (res.ok) {
        if (res.status === 204) {
          return { success: true, data: undefined as unknown as T };
        }
        const data = await res.json();
        return { success: true, data };
      }

      // Risposta di errore HTTP (400, 401, 403, 404, 409, 500, 503)
      let errorCode = `http_${res.status}`;
      try {
        const errorJson = await res.json();
        if (errorJson && typeof errorJson.error === 'string') {
          errorCode = errorJson.error;
        }
      } catch {
        // Nessun body json d'errore
      }

      const errorMessage = this.mapErrorMessage(res.status, errorCode);

      // Gestione automatica 401 su endpoint admin: invalida la sessione
      if (res.status === 401 && isAdminEndpoint) {
        authService.handleUnauthorized(errorMessage);
      }

      return {
        success: false,
        status: res.status,
        errorCode,
        message: errorMessage,
      };
    } catch (networkError: any) {
      // Backend offline o errore di rete
      return {
        success: false,
        status: 0,
        errorCode: 'network_offline',
        message: 'Server non raggiungibile (offline o connessione assente)',
      };
    }
  }

  private mapErrorMessage(status: number, code: string): string {
    switch (status) {
      case 400:
        if (code === 'poll_title_required') return 'Il titolo della votazione è obbligatorio.';
        if (code === 'poll_potm_requires_match') return 'Il premio Uomo Partita richiede di selezionare una partita ufficiale.';
        if (code === 'poll_potm_forbids_period') return 'Il premio Uomo Partita non supporta un intervallo di date.';
        if (code === 'poll_month_requires_period') return 'Il premio Giocatore del Mese richiede data inizio e fine.';
        if (code === 'poll_month_forbids_match') return 'Il premio Giocatore del Mese non si riferisce a una singola partita.';
        if (code === 'poll_generic_forbids_context') return 'I sondaggi generici non devono avere partite o periodi associati.';
        if (code === 'poll_voter_name_required') return 'Nome obbligatorio per confermare il voto in questa votazione.';
        if (code === 'poll_voter_name_not_allowed') return 'Questa votazione è anonima: nessun nominativo consentito.';
        if (code === 'poll_winner_required') return 'Seleziona almeno un vincitore per procedere con l\'annuncio.';
        if (code === 'poll_candidates_count_invalid') return 'Un sondaggio richiede tra 2 e 60 candidati.';
        if (code === 'roster_membership_outside_season') {
          return 'Le date di appartenenza devono ricadere nell\'intervallo della stagione.';
        }
        if (code === 'roster_membership_period_overlaps') {
          return 'Il periodo di appartenenza si sovrappone a uno già esistente per questo giocatore.';
        }
        if (code === 'membership_end_before_start') {
          return 'La data di fine appartenenza non può precedere la data di inizio.';
        }
        if (code === 'invalid_season_date') {
          return 'Date di inizio o fine stagione non valide (formato AAAA-MM-GG).';
        }
        if (code === 'season_end_before_start') {
          return 'La data di conclusione della stagione non può precedere la data di inizio.';
        }
        return `Parametri non validi (${code}).`;
      case 401:
        return 'Autenticazione richiesta (HTTP 401). Effettua l\'accesso con token autorizzato.';
      case 403:
        return 'Accesso negato. Permessi insufficienti per questa operazione.';
      case 404:
        if (code === 'public_team_not_found') {
          return 'Squadra non ancora pubblicata. Il sito è attualmente in bozza.';
        }
        if (code === 'public_match_not_found') {
          return 'Partita non trovata o non ancora pubblicata.';
        }
        if (code === 'public_match_scoreboard_not_found') {
          return 'Risultato non pubblicato: la partita non è ancora completata o pubblicata.';
        }
        if (code === 'match_result_not_found') {
          return 'Nessun risultato registrato per questa partita.';
        }
        if (code === 'match_not_found') {
          return 'Partita non trovata.';
        }
        if (code === 'idempotency_key_conflict') {
          return 'Lo stesso identificativo evento è già stato usato con dati diversi.';
        }
        if (code === 'cancelled_match_result_not_allowed' || code === 'cancelled_match_event_not_allowed') {
          return 'La partita è annullata: risultato ed eventi non sono modificabili.';
        }
        if (code === 'season_not_found') {
          return 'Stagione sportiva specificata non trovata.';
        }
        return `Risorsa non trovata (${code}).`;
      case 429:
        if (code === 'poll_rate_limited') return 'Troppi tentativi di voto ravvicinati. Riprova tra poco.';
        return 'Troppe richieste. Riprova tra qualche istante.';
      case 409:
        if (code === 'poll_already_voted') return 'Hai già espresso il tuo voto in questa votazione con questo browser.';
        if (code === 'poll_not_open') return 'Questa votazione non è aperta o è scaduta.';
        if (code === 'poll_status_conflict') return 'Operazione non valida per lo stato attuale del sondaggio.';
        if (code === 'poll_candidates_frozen') return 'I candidati sono congelati e non possono essere modificati.';
        if (code === 'poll_eligibility_unavailable') return 'In questa versione i candidati POTM/Mese richiedono la distinta ufficiale delle partite, al momento non disponibile nel database.';
        if (code === 'poll_no_votes') return 'Non è possibile annunciare un vincitore: questa votazione non ha ricevuto voti.';
        if (code === 'poll_winner_not_top') return 'Il vincitore selezionato non è il candidato con il maggior numero di voti.';
        if (code === 'poll_winner_selection_invalid') return 'La selezione dei vincitori non è valida: in caso di pari merito scegli un solo candidato o tutti i candidati a pari merito.';
        if (code === 'season_label_exists') {
          return 'Una stagione con questa denominazione esiste già.';
        }
        if (code === 'roster_membership_already_ended') {
          return 'L\'appartenenza del giocatore è già stata terminata.';
        }
        return `Conflitto nei dati inviati (${code}).`;
      case 503:
        return 'Servizio momentaneamente non disponibile o configurazione incompleta.';
      default:
        if (status >= 500) {
          return 'Errore interno del server.';
        }
        return `Errore HTTP ${status} (${code})`;
    }
  }

  // ==========================================
  // LETTURE PUBBLICHE REALI (Core Platform C0/C1/C1.1)
  // ==========================================

  async getPublicTeam(): Promise<ApiResult<PublicTeamDto>> {
    return this.request<PublicTeamDto>('/api/v1/public/team');
  }

  async getPublicRoster(): Promise<ApiResult<PublicRosterDto>> {
    return this.request<PublicRosterDto>('/api/v1/public/roster');
  }

  async getPublicMatches(): Promise<ApiResult<PublicMatchesDto>> {
    return this.request<PublicMatchesDto>('/api/v1/public/matches');
  }

  async getPublicMatch(id: string): Promise<ApiResult<PublicMatchDto>> {
    return this.request<PublicMatchDto>(`/api/v1/public/matches/${encodeURIComponent(id)}`);
  }

  // ==========================================
  // AMMINISTRAZIONE REALE (Core Platform C1.1)
  // Richiedono Bearer token Logto
  // ==========================================

  async getAdminTeam(): Promise<ApiResult<AdminTeamDto | null>> {
    return this.request<AdminTeamDto | null>('/api/v1/admin/team');
  }

  async configureTeam(req: TeamConfigurationRequest): Promise<ApiResult<AdminTeamDto>> {
    return this.request<AdminTeamDto>('/api/v1/admin/team', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async publishTeam(): Promise<ApiResult<AdminTeamDto>> {
    return this.request<AdminTeamDto>('/api/v1/admin/team/publish', {
      method: 'POST',
    });
  }

  async getAdminSeasons(): Promise<ApiResult<SeasonDto[]>> {
    return this.request<SeasonDto[]>('/api/v1/admin/seasons');
  }

  async createSeason(req: SeasonCreateRequest): Promise<ApiResult<SeasonDto>> {
    return this.request<SeasonDto>('/api/v1/admin/seasons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async getAdminPlayers(): Promise<ApiResult<PlayerDto[]>> {
    return this.request<PlayerDto[]>('/api/v1/admin/players');
  }

  async createPlayer(req: PlayerCreateRequest): Promise<ApiResult<PlayerDto>> {
    return this.request<PlayerDto>('/api/v1/admin/players', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async getAdminRosterMemberships(query?: AdminRosterMembershipsQuery): Promise<ApiResult<RosterMembershipDto[]>> {
    const params = new URLSearchParams();
    if (query?.seasonId) params.set('seasonId', query.seasonId);
    if (query?.playerId) params.set('playerId', query.playerId);
    const qs = params.toString();
    const url = qs ? `/api/v1/admin/roster-memberships?${qs}` : '/api/v1/admin/roster-memberships';
    return this.request<RosterMembershipDto[]>(url);
  }

  async createRosterMembership(req: RosterMembershipCreateRequest): Promise<ApiResult<RosterMembershipDto>> {
    return this.request<RosterMembershipDto>('/api/v1/admin/roster-memberships', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async endRosterMembership(id: string, req: RosterMembershipEndRequest): Promise<ApiResult<RosterMembershipDto>> {
    return this.request<RosterMembershipDto>(`/api/v1/admin/roster-memberships/${encodeURIComponent(id)}/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async getAdminOpponents(): Promise<ApiResult<OpponentDto[]>> {
    return this.request<OpponentDto[]>('/api/v1/admin/opponents');
  }

  async createOpponent(req: OpponentCreateRequest): Promise<ApiResult<OpponentDto>> {
    return this.request<OpponentDto>('/api/v1/admin/opponents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async getAdminCompetitions(): Promise<ApiResult<CompetitionDto[]>> {
    return this.request<CompetitionDto[]>('/api/v1/admin/competitions');
  }

  async createCompetition(req: CompetitionCreateRequest): Promise<ApiResult<CompetitionDto>> {
    return this.request<CompetitionDto>('/api/v1/admin/competitions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async getAdminMatches(query?: AdminMatchesQuery): Promise<ApiResult<MatchDto[]>> {
    const params = new URLSearchParams();
    if (query?.seasonId) params.set('seasonId', query.seasonId);
    const qs = params.toString();
    const url = qs ? `/api/v1/admin/matches?${qs}` : '/api/v1/admin/matches';
    return this.request<MatchDto[]>(url);
  }

  async createMatch(req: MatchCreateRequest): Promise<ApiResult<MatchDto>> {
    return this.request<MatchDto>('/api/v1/admin/matches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async updateMatchSchedule(id: string, req: MatchSchedulePatchRequest): Promise<ApiResult<MatchDto>> {
    return this.request<MatchDto>(`/api/v1/admin/matches/${encodeURIComponent(id)}/schedule`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  async publishMatch(id: string): Promise<ApiResult<MatchDto>> {
    return this.request<MatchDto>(`/api/v1/admin/matches/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
    });
  }

  // ==========================================
  // C2 — RISULTATI ED EVENTI (contratto Core PR7)
  // ==========================================

  /** Admin: legge il risultato registrato; 404 `match_result_not_found` = nessun risultato. */
  async getAdminMatchLineup(matchId: string): Promise<ApiResult<MatchLineupDto | null>> {
    return this.request<MatchLineupDto | null>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/lineup`);
  }

  async replaceAdminMatchLineup(
    matchId: string,
    request: MatchLineupReplaceRequest
  ): Promise<ApiResult<MatchLineupDto>> {
    return this.request<MatchLineupDto>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/lineup`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
  }

  async getAdminMatchResult(matchId: string): Promise<ApiResult<MatchResultDto>> {
    return this.request<MatchResultDto>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/result`);
  }

  /** Admin: inserisce o corregge il punteggio finale (transazione separata dagli eventi). */
  async upsertMatchResult(
    matchId: string,
    req: MatchResultUpsertRequest
  ): Promise<ApiResult<MatchResultDto>> {
    return this.request<MatchResultDto>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/result`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: elenco eventi salvati (sola lettura lato C2). */
  async getAdminMatchEvents(matchId: string): Promise<ApiResult<AdminMatchEventsDto>> {
    return this.request<AdminMatchEventsDto>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/events`);
  }

  /** Admin: inserisce un evento. `clientEventId` rende il retry idempotente. */
  async createMatchEvent(
    matchId: string,
    req: MatchEventCreateRequest
  ): Promise<ApiResult<MatchEventDto>> {
    return this.request<MatchEventDto>(`/api/v1/admin/matches/${encodeURIComponent(matchId)}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Pubblico: scoreboard di una partita completata e pubblicata; 404 se non pubblicata. */
  async getPublicMatchScoreboard(matchId: string): Promise<ApiResult<PublicMatchScoreboardDto>> {
    return this.request<PublicMatchScoreboardDto>(
      `/api/v1/public/matches/${encodeURIComponent(matchId)}/scoreboard`
    );
  }

  // ==========================================
  // FORNITURA DATI DEMO ESPLICITA
  // Richiamata SOLO ed ESCLUSIVAMENTE quando dataMode === 'demo'
  // in ambienti di sviluppo autorizzati.
  // ==========================================

  getDemoPublicTeam(): PublicTeamDto {
    return DEMO_PUBLIC_TEAM;
  }

  getDemoAdminTeam(): AdminTeamDto {
    return DEMO_ADMIN_TEAM;
  }

  getDemoRoster(): PublicRosterDto {
    return {
      season: { id: DEMO_SEASON.id, label: DEMO_SEASON.label },
      players: DEMO_ROSTER_MEMBERS.filter(m => m.isActive).map(m => ({
        id: m.playerId,
        displayName: m.displayName,
        jerseyNumber: m.jerseyNumber,
      })),
    };
  }

  getDemoMatches(): PublicMatchesDto {
    const scheduled: PublicMatchDto[] = [];
    const toBeScheduled: PublicMatchDto[] = [];

    for (const m of applyMatchPreview(DEMO_MATCH_DETAILS)) {
      const publicItem: PublicMatchDto = {
        id: m.id,
        seasonId: m.seasonId,
        opponentName: m.isHome ? m.awayTeamName : m.homeTeamName,
        competitionName: m.competitionName || null,
        isOfficial: m.isOfficial,
        scheduledAt: m.scheduledAt,
        status: m.status,
      };
      if (m.status === 'to_be_scheduled' || !m.scheduledAt) {
        toBeScheduled.push(publicItem);
      } else {
        scheduled.push(publicItem);
      }
    }

    return { scheduled, toBeScheduled };
  }

  getDemoAdminMatches(seasonId?: string): MatchDto[] {
    const list: MatchDto[] = [];
    for (const m of applyMatchPreview(DEMO_MATCH_DETAILS)) {
      if (seasonId && m.seasonId !== seasonId) continue;
      // map to MatchDto
      list.push({
        id: m.id,
        seasonId: m.seasonId,
        opponentId: 'op-1', // mapped from fixture
        competitionId: 'c1-campionato-csi',
        isOfficial: m.isOfficial,
        scheduledAt: m.scheduledAt,
        status: m.status,
        publishedAt: m.status === 'to_be_scheduled' ? null : '2026-09-01T10:00:00.000Z',
      });
    }
    return list;
  }

  // ==========================================
  // VOTAZIONI PUBBLICHE (Core Platform Voting Slice)
  // Non richiedono token; usano cookie mp_voter
  // ==========================================

  /** Pubblico: elenco sondaggi visibili (open, closed, announced). */
  async getPublicPolls(): Promise<ApiResult<PublicPollsDto>> {
    return this.request<PublicPollsDto>('/api/v1/public/polls');
  }

  /** Pubblico: dettaglio sondaggio con candidati ed eventuali risultati (se announced). */
  async getPublicPoll(id: string): Promise<ApiResult<PublicPollDto>> {
    return this.request<PublicPollDto>(`/api/v1/public/polls/${encodeURIComponent(id)}`);
  }

  /** Pubblico: invio voto singolo. Un voto per browser (cookie mp_voter). */
  async castVote(pollId: string, req: PollVoteRequest): Promise<ApiResult<PollVoteResponse>> {
    return this.request<PollVoteResponse>(`/api/v1/public/polls/${encodeURIComponent(pollId)}/votes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  // ==========================================
  // VOTAZIONI AMMINISTRAZIONE (Core Platform Voting Slice)
  // Richiedono Bearer token Logto
  // ==========================================

  /** Admin: elenco completo di tutti i sondaggi (inclusi draft e cancelled). */
  async getAdminPolls(): Promise<ApiResult<AdminPollsDto>> {
    return this.request<AdminPollsDto>('/api/v1/admin/polls');
  }

  /** Admin: dettaglio completo con conteggi voti e stato congelamento. */
  async getAdminPoll(id: string): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(id)}`);
  }

  /** Admin: crea una nuova votazione in bozza (draft). */
  async createAdminPoll(req: PollCreateRequest): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>('/api/v1/admin/polls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: sostituzione candidati (solo in stato draft). */
  async replaceAdminPollCandidates(
    pollId: string,
    req: PollCandidatesReplaceRequest
  ): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/candidates`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: apre la votazione al pubblico (congela candidati). */
  async openAdminPoll(pollId: string, req: PollOpenRequest): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: chiude la votazione (blocca ulteriori voti). */
  async closeAdminPoll(pollId: string): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/close`, {
      method: 'POST',
    });
  }

  /** Admin: annuncia i vincitori (sblocca risultati pubblici). */
  async announceAdminPoll(
    pollId: string,
    req: PollAnnounceRequest
  ): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: annulla la votazione (da draft, open o closed). */
  async cancelAdminPoll(
    pollId: string,
    req: PollCancelRequest
  ): Promise<ApiResult<AdminPollDto>> {
    return this.request<AdminPollDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  }

  /** Admin: registro audit schede di voto ricevute (con voterName). */
  async getAdminPollVotes(pollId: string): Promise<ApiResult<AdminPollVotesDto>> {
    return this.request<AdminPollVotesDto>(`/api/v1/admin/polls/${encodeURIComponent(pollId)}/votes`);
  }

  getDemoMatchDetails(): typeof DEMO_MATCH_DETAILS {
    return applyMatchPreview(DEMO_MATCH_DETAILS);
  }

  getDemoStandings(): typeof DEMO_STANDINGS {
    return DEMO_STANDINGS;
  }

  getDemoTeamStats(isOfficialOnly: boolean) {
    return isOfficialOnly ? DEMO_TEAM_STATS_OFFICIAL : DEMO_TEAM_STATS_ALL;
  }

  getDemoPlayerStats() {
    return DEMO_PLAYER_STATS;
  }

  getDemoSeasons(): SeasonDto[] {
    return [DEMO_SEASON, DEMO_PAST_SEASON];
  }

  getDemoCompetitions(): CompetitionDto[] {
    return DEMO_COMPETITIONS;
  }

  getDemoOpponents(): OpponentDto[] {
    return DEMO_OPPONENTS;
  }

  getDemoPlayers(): PlayerDto[] {
    return DEMO_PLAYERS;
  }

  getDemoRosterMemberships(seasonId?: string): RosterMembershipDto[] {
    const sid = seasonId || DEMO_SEASON.id;
    return DEMO_ROSTER_MEMBERS.map(m => ({
      id: m.id,
      playerId: m.playerId,
      seasonId: sid,
      jerseyNumber: m.jerseyNumber,
      activeFrom: '2026-09-01',
      activeUntil: m.isActive ? null : '2026-10-01',
    }));
  }
}

export const apiService = new ApiService();
