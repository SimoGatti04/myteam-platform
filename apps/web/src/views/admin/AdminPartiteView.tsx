import React, { useState, useEffect, useRef } from 'react';
import { useApp } from '../../context/AppContext';
import { apiService } from '../../services/api';
import type { MatchDto, OpponentDto, CompetitionDto, CompetitionCreateRequest, MatchSchedulePatchRequest, MatchStatus } from '@myteam/contracts';
import type { MatchDetail } from '../../types/domain';
import { AdminMatchReportPanel, type ReportRosterPlayer } from './AdminMatchReportPanel';
import { RealMatchReportPanel } from './RealMatchReportPanel';
import { hasLocalPreviewEdits, resetMatchPreview, savePreviewMatch } from '../../services/matchPreviewStore';
import {
  Calendar,
  PlusCircle,
  Trophy,
  Users,
  Shield,
  CheckCircle2,
  Clock,
  Edit3,
  X,
  AlertCircle,
  Info,
  Globe,
  FileText,
  UploadCloud,
  RefreshCw,
  ClipboardList
} from 'lucide-react';

export const AdminPartiteView: React.FC<{
  openModalWithMatchId?: string | null;
  onCloseModal?: () => void;
  initialReportMatchId?: string | null;
}> = ({ openModalWithMatchId, onCloseModal, initialReportMatchId }) => {
  const { adminTeam, isDemoData, setAdminMode, setActiveTab, setSelectedMatchId } = useApp();

  const [activeSubTab, setActiveSubTab] = useState<'calendario' | 'avversari' | 'competizioni' | 'importazioni'>('calendario');

  // Modalita aggiunta competizione da subtab
  const [newCompName, setNewCompName] = useState<string>('');
  const [newCompCategory, setNewCompCategory] = useState<'league' | 'cup' | 'tournament' | 'friendly' | 'other'>('league');
  const [newCompIsOfficial, setNewCompIsOfficial] = useState<boolean>(true);
  const [creatingCompetition, setCreatingCompetition] = useState<boolean>(false);

  // Modal modifica programmazione (Schedule)
  const [editingScheduleMatch, setEditingScheduleMatch] = useState<MatchDto | null>(null);
  const [editScheduledAtInput, setEditScheduledAtInput] = useState<string>('');
  const [editStatusInput, setEditStatusInput] = useState<MatchStatus>('scheduled');
  const [editReasonInput, setEditReasonInput] = useState<string>('');
  const [savingSchedule, setSavingSchedule] = useState<boolean>(false);
  const [matches, setMatches] = useState<MatchDto[]>([]);
  const [opponents, setOpponents] = useState<OpponentDto[]>([]);
  const [competitions, setCompetitions] = useState<CompetitionDto[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [matchesLoadError, setMatchesLoadError] = useState<string | null>(null);

  // Modal creazione partita
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [selectedOpponentMode, setSelectedOpponentMode] = useState<'existing' | 'new'>('existing');
  const [selectedOpponentId, setSelectedOpponentId] = useState<string>('');
  const [newOpponentNameInput, setNewOpponentNameInput] = useState<string>('');
  const [selectedCompetitionId, setSelectedCompetitionId] = useState<string>('');
  const [scheduledDateInput, setScheduledDateInput] = useState<string>('');
  const [isOfficialInput, setIsOfficialInput] = useState<boolean>(true);
  const [submittingAction, setSubmittingAction] = useState<'draft' | 'publish' | null>(null);

  // Stato pubblicazione riga singola
  const [publishingMatchId, setPublishingMatchId] = useState<string | null>(null);

  // W4 preview: referto locale (sessionStorage only)
  const [reportMatch, setReportMatch] = useState<MatchDetail | null>(null);
  const [localReportEdits, setLocalReportEdits] = useState<boolean>(() => hasLocalPreviewEdits());
  const initialReportOpenedRef = useRef(false);
  const [realReportMatch, setRealReportMatch] = useState<{ id: string; opponentName: string; seasonId: string | null; historical: boolean } | null>(null);

  // Modalità aggiunta avversario rapida da subtab
  const [newOpponentInlineName, setNewOpponentInlineName] = useState<string>('');
  const [creatingOpponent, setCreatingOpponent] = useState<boolean>(false);

  useEffect(() => {
    loadData();
  }, [isDemoData, adminTeam?.currentSeasonId]);

  useEffect(() => {
    if (!isDemoData || loading || !initialReportMatchId || reportMatch || initialReportOpenedRef.current) return;
    const detail = apiService.getDemoMatchDetails().find((match) => match.id === initialReportMatchId);
    if (detail) {
      initialReportOpenedRef.current = true;
      setReportMatch(detail);
    }
  }, [isDemoData, loading, initialReportMatchId, reportMatch]);

  const loadData = async (preserveStatus = false) => {
    setLoading(true);
    if (!preserveStatus) {
      setStatusMsg(null);
    }

    if (isDemoData) {
      setMatchesLoadError(null);
      const demoMatches = apiService.getDemoAdminMatches(adminTeam?.currentSeasonId || undefined);
      const demoOpponents = apiService.getDemoOpponents();
      const demoCompetitions = apiService.getDemoCompetitions();
      setMatches(demoMatches);
      setOpponents(demoOpponents);
      setCompetitions(demoCompetitions);
      if (demoOpponents.length > 0 && demoOpponents[0]) {
        setSelectedOpponentId(demoOpponents[0].id);
      }
    } else {
      // Caricamento gare admin (incluse bozze non pubblicate)
      const matchesRes = await apiService.getAdminMatches(adminTeam?.currentSeasonId ? { seasonId: adminTeam.currentSeasonId } : undefined);
      if (matchesRes.success) {
        setMatches(matchesRes.data);
        setMatchesLoadError(null);
      } else {
        setMatches([]);
        setMatchesLoadError(`Impossibile caricare l'elenco delle partite (${matchesRes.status}): ${matchesRes.message}`);
      }

      // Caricamento avversari registrati
      const opponentsRes = await apiService.getAdminOpponents();
      if (opponentsRes.success) {
        setOpponents(opponentsRes.data);
        if (opponentsRes.data.length > 0 && opponentsRes.data[0]) {
          setSelectedOpponentId(opponentsRes.data[0].id);
          setSelectedOpponentMode('existing');
        } else {
          setSelectedOpponentMode('new');
        }
      } else {
        setOpponents([]);
        setSelectedOpponentMode('new');
      }

      // Caricamento competizioni
      const compsRes = await apiService.getAdminCompetitions();
      if (compsRes.success) {
        setCompetitions(compsRes.data);
      } else {
        setCompetitions([]);
      }
    }
    setLoading(false);
  };

  const openLocalReport = (matchId: string) => {
    if (!isDemoData) return;
    const detail = apiService.getDemoMatchDetails().find((match) => match.id === matchId);
    if (detail) {
      setReportMatch(detail);
      setLocalReportEdits(hasLocalPreviewEdits());
    }
  };

  const demoReportRoster: ReportRosterPlayer[] = isDemoData
    ? apiService.getDemoRoster().players.map((player) => ({
        id: player.id,
        displayName: player.displayName,
        jerseyNumber: player.jerseyNumber,
      }))
    : [];

  const opponentsMap = new Map<string, string>();
  for (const op of opponents) {
    opponentsMap.set(op.id, op.name);
  }

  const competitionsMap = new Map<string, string>();
  for (const cp of competitions) {
    competitionsMap.set(cp.id, cp.name);
  }

  // Creazione Partita: Salva Bozza OPPURE Salva e Pubblica
  const handleSaveMatch = async (e: React.FormEvent, shouldPublish: boolean) => {
    e.preventDefault();

    let targetOpponentId = selectedOpponentId;

    if (selectedOpponentMode === 'new') {
      if (!newOpponentNameInput.trim()) {
        setStatusMsg({ type: 'error', text: 'Inserisci il nome della squadra avversaria.' });
        return;
      }
    } else {
      if (!targetOpponentId) {
        setStatusMsg({ type: 'error', text: 'Seleziona una squadra avversaria esistente o creane una nuova.' });
        return;
      }
    }

    setSubmittingAction(shouldPublish ? 'publish' : 'draft');
    setStatusMsg(null);

    if (isDemoData) {
      // In modalità Demo locale
      const opponentName = selectedOpponentMode === 'new'
        ? newOpponentNameInput.trim()
        : (opponentsMap.get(targetOpponentId) || 'Squadra Avversaria');

      const mockMatchId = `demo-match-${Date.now()}`;
      const newMatch: MatchDto = {
        id: mockMatchId,
        seasonId: adminTeam?.currentSeasonId || '3fa85f64-5717-4562-b3fc-2c963f66afa6',
        opponentId: targetOpponentId || 'op-demo',
        competitionId: selectedCompetitionId || null,
        isOfficial: isOfficialInput,
        scheduledAt: scheduledDateInput ? new Date(scheduledDateInput).toISOString() : null,
        status: scheduledDateInput ? 'scheduled' : 'to_be_scheduled',
        publishedAt: shouldPublish ? new Date().toISOString() : null,
      };

      setMatches(prev => [newMatch, ...prev]);
      setSubmittingAction(null);
      setIsModalOpen(false);
      if (onCloseModal) onCloseModal();
      setStatusMsg({
        type: 'success',
        text: shouldPublish
          ? `Partita vs ${opponentName} creata e contrassegnata come pubblicata (DEMO).`
          : `Partita vs ${opponentName} salvata come bozza non pubblicata (DEMO).`,
      });
      return;
    }

    if (!adminTeam?.currentSeasonId) {
      setSubmittingAction(null);
      setStatusMsg({
        type: 'error',
        text: 'Nessuna stagione attiva configurata. Imposta la stagione corrente in Impostazioni squadra prima di creare partite.',
      });
      return;
    }

    // Modalità REALE: crea avversario se richiesto 'new'
    if (selectedOpponentMode === 'new') {
      const oppRes = await apiService.createOpponent({
        name: newOpponentNameInput.trim(),
      });

      if (!oppRes.success) {
        setSubmittingAction(null);
        setStatusMsg({
          type: 'error',
          text: `Errore creazione squadra avversaria (${oppRes.status}): ${oppRes.message}`,
        });
        return;
      }

      targetOpponentId = oppRes.data.id;
      // Aggiorna anagrafica locale
      setOpponents(prev => [...prev, oppRes.data]);
    }

    // Crea la partita con POST /api/v1/admin/matches (sempre non pubblicata inizialmente)
    const matchRes = await apiService.createMatch({
      seasonId: adminTeam.currentSeasonId,
      opponentId: targetOpponentId,
      competitionId: selectedCompetitionId.trim() ? selectedCompetitionId : null,
      isOfficial: isOfficialInput,
      scheduledAt: scheduledDateInput ? new Date(scheduledDateInput).toISOString() : null,
      status: scheduledDateInput ? 'scheduled' : 'to_be_scheduled',
    });

    if (!matchRes.success) {
      setSubmittingAction(null);
      setStatusMsg({
        type: 'error',
        text: `Errore creazione partita (${matchRes.status}): ${matchRes.message}`,
      });
      return;
    }

    const createdMatchId = matchRes.data.id;
    const oppName = opponentsMap.get(targetOpponentId) || newOpponentNameInput.trim() || 'Avversaria';

    if (shouldPublish) {
      // Pubblicazione esplicita richiesta
      const pubRes = await apiService.publishMatch(createdMatchId);

      setSubmittingAction(null);
      setIsModalOpen(false);
      if (onCloseModal) onCloseModal();

      if (pubRes.success) {
        const isTeamPublished = Boolean(adminTeam?.publishedAt);
        setStatusMsg({
          type: 'success',
          text: isTeamPublished
            ? `Partita vs ${oppName} creata e PUBBLICATA con successo! Visibile sul sito pubblico.`
            : `Partita vs ${oppName} creata e contrassegnata come PUBBLICATA. ATTENZIONE: la squadra è in bozza privata (non pubblicata), quindi la partita non sarà visibile al pubblico finché la squadra non verrà pubblicata in Impostazioni.`,
        });
      } else {
        // NON comunicare pubblicata in caso di fallimento! Preserva il messaggio di errore!
        setStatusMsg({
          type: 'error',
          text: `Partita vs ${oppName} salvata come bozza, ma la PUBBLICAZIONE è fallita (${pubRes.status}): ${pubRes.message}`,
        });
      }
    } else {
      // Salvataggio come Bozza (non pubblicata)
      setSubmittingAction(null);
      setIsModalOpen(false);
      if (onCloseModal) onCloseModal();
      setStatusMsg({
        type: 'success',
        text: `Partita vs ${oppName} salvata come BOZZA (non pubblicata sul sito pubblico).`,
      });
    }

    await loadData(true);
  };

  // Pubblicazione di una bozza esistente
  const handlePublishExistingMatch = async (matchId: string) => {
    setPublishingMatchId(matchId);
    setStatusMsg(null);

    if (isDemoData) {
      setMatches(prev => prev.map(m => m.id === matchId ? { ...m, publishedAt: new Date().toISOString() } : m));
      setPublishingMatchId(null);
      setStatusMsg({ type: 'success', text: 'Partita pubblicata nell\'anteprima dimostrativa (DEMO).' });
      return;
    }

    const res = await apiService.publishMatch(matchId);
    setPublishingMatchId(null);

    if (res.success) {
      const isTeamPublished = Boolean(adminTeam?.publishedAt);
      setStatusMsg({
        type: 'success',
        text: isTeamPublished
          ? 'Partita pubblicata con successo! Ora è visibile nella sezione pubblica del sito.'
          : 'Partita pubblicata con successo. ATTENZIONE: non è visibile al pubblico perché la squadra è in bozza privata (non ancora pubblicata in Impostazioni).',
      });
      await loadData(true);
    } else {
      // Fallimento esplicito: preserva feedback di errore e non comunicare successo
      setStatusMsg({
        type: 'error',
        text: `Impossibile pubblicare la partita (${res.status}): ${res.message}`,
      });
      await loadData(true);
    }
  };

  // Creazione inline competizione da sub-tab
  const handleCreateCompetitionInline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCompName.trim()) {
      setStatusMsg({ type: "error", text: "Inserisci il nome della competizione." });
      return;
    }

    setCreatingCompetition(true);
    setStatusMsg(null);

    if (isDemoData) {
      const mockComp: CompetitionDto = {
        id: `demo-comp-${Date.now()}`,
        name: newCompName.trim(),
        category: newCompCategory,
        isOfficial: newCompIsOfficial,
      };
      setCompetitions(prev => [...prev, mockComp]);
      setNewCompName("");
      setCreatingCompetition(false);
      setStatusMsg({
        type: "success",
        text: `Competizione "${mockComp.name}" creata con successo (DEMO).`,
      });
      return;
    }

    const res = await apiService.createCompetition({
      name: newCompName.trim(),
      category: newCompCategory,
      isOfficial: newCompIsOfficial,
    });
    setCreatingCompetition(false);

    if (res.success) {
      setNewCompName("");
      setStatusMsg({
        type: "success",
        text: `Competizione "${res.data.name}" registrata con successo su Core!`,
      });
      await loadData(true);
    } else {
      setStatusMsg({
        type: "error",
        text: `Errore creazione competizione (${res.status}): ${res.message}`,
      });
    }
  };

  // Apertura modal modifica programmazione
  const handleOpenScheduleModal = (match: MatchDto) => {
    setEditingScheduleMatch(match);
    setEditScheduledAtInput(match.scheduledAt ? match.scheduledAt.slice(0, 16) : "");
    setEditStatusInput(match.status);
    setEditReasonInput("");
  };

  // Salvataggio aggiornamento programmazione
  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingScheduleMatch) return;

    setSavingSchedule(true);
    setStatusMsg(null);

    const scheduledAtVal = editScheduledAtInput ? new Date(editScheduledAtInput).toISOString() : null;
    const req: MatchSchedulePatchRequest = {
      scheduledAt: scheduledAtVal,
      status: editStatusInput,
      reason: editReasonInput.trim() || undefined,
    };

    if (isDemoData) {
      setMatches(prev => prev.map(m => m.id === editingScheduleMatch.id ? {
        ...m,
        scheduledAt: scheduledAtVal,
        status: editStatusInput,
      } : m));
      setSavingSchedule(false);
      setEditingScheduleMatch(null);
      setStatusMsg({ type: "success", text: "Programmazione partita aggiornata (DEMO)." });
      return;
    }

    const res = await apiService.updateMatchSchedule(editingScheduleMatch.id, req);
    setSavingSchedule(false);

    if (res.success) {
      setEditingScheduleMatch(null);
      setStatusMsg({
        type: "success",
        text: "Programmazione partita aggiornata con successo su Core!",
      });
      await loadData(true);
    } else {
      setStatusMsg({
        type: "error",
        text: `Errore aggiornamento programmazione (${res.status}): ${res.message}`,
      });
    }
  };

  // Creazione rapida avversario da subtab Avversari
  const handleCreateOpponentInline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newOpponentInlineName.trim()) return;

    setCreatingOpponent(true);
    setStatusMsg(null);

    if (isDemoData) {
      const demoOp: OpponentDto = {
        id: `op-${Date.now()}`,
        name: newOpponentInlineName.trim(),
      };
      setOpponents(prev => [demoOp, ...prev]);
      setNewOpponentInlineName('');
      setCreatingOpponent(false);
      setStatusMsg({ type: 'success', text: 'Squadra avversaria aggiunta (DEMO).' });
      return;
    }

    const res = await apiService.createOpponent({ name: newOpponentInlineName.trim() });
    setCreatingOpponent(false);

    if (res.success) {
      setNewOpponentInlineName('');
      setStatusMsg({
        type: 'success',
        text: `Squadra avversaria "${res.data.name}" registrata con successo in anagrafica Core!`,
      });
      await loadData(true);
    } else {
      setStatusMsg({
        type: 'error',
        text: `Errore creazione avversario (${res.status}): ${res.message}`,
      });
    }
  };

  return (
    <div style={{ width: '100%', minWidth: 0, maxWidth: '1000px', margin: '0 auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '20px' }}>

      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <h2 style={{ fontSize: '1.5rem', fontWeight: 800, color: '#ffffff' }}>
              Gestione Partite (Sezione Unica)
            </h2>
            {isDemoData && (
              <span style={{ fontSize: '0.65rem', backgroundColor: 'rgba(245, 158, 11, 0.15)', color: '#f59e0b', padding: '2px 8px', borderRadius: '4px', fontWeight: 700 }}>
                DEMO MOCK
              </span>
            )}
          </div>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
            Calendario, bozze non pubblicate e anagrafica avversari riutilizzabile (Opzione A approvata)
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            onClick={() => loadData()}
            disabled={loading}
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              backgroundColor: 'rgba(255, 255, 255, 0.05)',
              color: 'var(--text-muted)',
              border: '1px solid var(--border-subtle)',
              fontSize: '0.82rem',
              fontWeight: 600,
              cursor: loading ? 'not-allowed' : 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Aggiorna
          </button>
          <button
            onClick={() => {
              setIsModalOpen(true);
              setNewOpponentNameInput('');
              setScheduledDateInput('');
              setIsOfficialInput(true);
              if (opponents.length > 0 && opponents[0]) {
                setSelectedOpponentMode('existing');
                setSelectedOpponentId(opponents[0].id);
              } else {
                setSelectedOpponentMode('new');
              }
            }}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              backgroundColor: 'var(--brand-secondary)',
              color: '#0f172a',
              border: 'none',
              fontWeight: 700,
              fontSize: '0.82rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <PlusCircle size={16} /> Nuova Partita
          </button>
        </div>
      </div>

      {!isDemoData && (
        <div style={{
          backgroundColor: 'rgba(59, 130, 246, 0.08)',
          border: '1px solid rgba(59, 130, 246, 0.25)',
          borderRadius: '10px',
          padding: '12px 16px',
          fontSize: '0.8rem',
          color: 'var(--text-dim)',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
        }}>
          <Info size={16} color="var(--brand-secondary)" style={{ flexShrink: 0 }} />
          <span>
            <strong>Integrazione Core C1.1 Attiva:</strong> Lettura amministrativa <code>GET /api/v1/admin/matches</code> e anagrafica avversari <code>GET /api/v1/admin/opponents</code>. Separazione rigorosa tra salvataggio bozza e pubblicazione.
          </span>
        </div>
      )}

      {statusMsg && (
        <div style={{
          padding: '12px 16px',
          borderRadius: '10px',
          backgroundColor: statusMsg.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
          border: `1px solid ${statusMsg.type === 'success' ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
          color: statusMsg.type === 'success' ? '#34d399' : '#fca5a5',
          fontSize: '0.85rem',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
        }}>
          {statusMsg.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {!isDemoData && !Boolean(adminTeam?.publishedAt) && (
        <div style={{
          backgroundColor: 'rgba(245, 158, 11, 0.08)',
          border: '1px solid rgba(245, 158, 11, 0.25)',
          borderRadius: '10px',
          padding: '12px 16px',
          fontSize: '0.8rem',
          color: '#fbbf24',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
        }}>
          <AlertCircle size={16} style={{ flexShrink: 0 }} />
          <span>
            <strong>Squadra in bozza privata:</strong> L'identità della squadra non è ancora stata pubblicata in <em>Impostazioni Squadra</em>. Le partite contrassegnate come pubblicate non saranno visibili al pubblico finché la squadra non verrà pubblicata.
          </span>
        </div>
      )}

      {/* Sottosezioni Gestione Partite (Opzione A approvata) */}
      <div style={{
        display: 'flex',
        gap: '8px',
        borderBottom: '1px solid var(--border-subtle)',
        paddingBottom: '8px',
        flexWrap: 'wrap',
      }}>
        <button
          onClick={() => setActiveSubTab('calendario')}
          style={{
            padding: '6px 14px',
            borderRadius: '6px',
            fontSize: '0.82rem',
            fontWeight: activeSubTab === 'calendario' ? 700 : 500,
            backgroundColor: activeSubTab === 'calendario' ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
            color: activeSubTab === 'calendario' ? '#ffffff' : 'var(--text-muted)',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Calendario & Bozze ({matches.length})
        </button>
        <button
          onClick={() => setActiveSubTab('competizioni')}
          style={{
            padding: '6px 14px',
            borderRadius: '6px',
            fontSize: '0.82rem',
            fontWeight: activeSubTab === 'competizioni' ? 700 : 500,
            backgroundColor: activeSubTab === 'competizioni' ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
            color: activeSubTab === 'competizioni' ? '#ffffff' : 'var(--text-muted)',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Competizioni ({competitions.length})
        </button>
        <button
          onClick={() => setActiveSubTab('avversari')}
          style={{
            padding: '6px 14px',
            borderRadius: '6px',
            fontSize: '0.82rem',
            fontWeight: activeSubTab === 'avversari' ? 700 : 500,
            backgroundColor: activeSubTab === 'avversari' ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
            color: activeSubTab === 'avversari' ? '#ffffff' : 'var(--text-muted)',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Squadre Avversarie ({opponents.length})
        </button>
        <button
          onClick={() => setActiveSubTab('importazioni')}
          style={{
            padding: '6px 14px',
            borderRadius: '6px',
            fontSize: '0.82rem',
            fontWeight: activeSubTab === 'importazioni' ? 700 : 500,
            backgroundColor: activeSubTab === 'importazioni' ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
            color: activeSubTab === 'importazioni' ? '#ffffff' : 'var(--text-muted)',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          Importazioni & CSI
        </button>
      </div>

      {activeSubTab === 'calendario' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {loading ? (
            <div style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '14px',
              border: '1px solid var(--border-subtle)',
              padding: '40px',
              textAlign: 'center',
              color: 'var(--text-muted)',
              fontSize: '0.9rem',
            }}>
              Caricamento elenco partite e bozze in corso...
            </div>
          ) : matchesLoadError ? (
            <div style={{
              backgroundColor: 'rgba(239, 68, 68, 0.08)',
              borderRadius: '14px',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              padding: '30px 20px',
              textAlign: 'center',
              color: '#fca5a5',
            }}>
              <AlertCircle size={32} style={{ margin: '0 auto 10px auto', display: 'block', color: '#f87171' }} />
              <div style={{ fontWeight: 700, fontSize: '0.95rem', marginBottom: '6px', color: '#ffffff' }}>
                Errore di caricamento partite
              </div>
              <div style={{ fontSize: '0.82rem', color: '#fca5a5', marginBottom: '16px' }}>
                {matchesLoadError}
              </div>
              <button
                type="button"
                onClick={() => loadData()}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(239, 68, 68, 0.2)',
                  border: '1px solid rgba(239, 68, 68, 0.4)',
                  color: '#ffffff',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <RefreshCw size={14} /> Riprova caricamento
              </button>
            </div>
          ) : matches.length > 0 ? (
            matches.map((match) => {
              const oppName = opponentsMap.get(match.opponentId) || 'Squadra Avversaria';
              const compName = match.competitionId ? competitionsMap.get(match.competitionId) : (match.isOfficial ? 'Gara Ufficiale' : 'Amichevole');
              const isPublished = Boolean(match.publishedAt);
              const isTeamPublished = Boolean(adminTeam?.publishedAt);

              return (
                <div
                  key={match.id}
                  style={{
                    backgroundColor: 'var(--bg-card)',
                    borderRadius: '12px',
                    border: '1px solid var(--border-subtle)',
                    padding: '16px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '12px',
                  }}
                >
                  <div style={{ minWidth: 0, maxWidth: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '4px' }}>
                      <span style={{ fontSize: '0.72rem', backgroundColor: 'rgba(59, 130, 246, 0.15)', color: 'var(--brand-secondary)', padding: '2px 8px', borderRadius: '4px', fontWeight: 700 }}>
                        {compName}
                      </span>
                      <span style={{
                        fontSize: '0.7rem',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '4px',
                        backgroundColor: isPublished ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                        color: isPublished ? '#34d399' : '#f59e0b',
                      }}>
                        {isPublished ? 'PUBBLICATA' : 'BOZZA (NON PUBBLICATA)'}
                      </span>
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                        {match.status}
                      </span>
                    </div>
                    <div style={{ fontWeight: 700, fontSize: '1rem', color: '#ffffff' }}>
                      vs {oppName}
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-dim)' }}>
                      {match.scheduledAt ? new Date(match.scheduledAt).toLocaleString('it-IT') : 'Data da programmare'}
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    {!isDemoData && (
                      <button
                        onClick={() => setRealReportMatch({ id: match.id, opponentName: oppName, seasonId: match.seasonId, historical: match.status === 'completed' })}
                        style={{
                          padding: '6px 10px',
                          borderRadius: '6px',
                          backgroundColor: 'rgba(14, 165, 233, 0.14)',
                          border: '1px solid rgba(14, 165, 233, 0.45)',
                          color: 'var(--brand-secondary-light)',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                        title="Risultato ed eventi salvati sul server (Core C2)"
                      >
                        <ClipboardList size={13} />
                        Referto
                      </button>
                    )}
                    {isDemoData && apiService.getDemoMatchDetails().some((detail) => detail.id === match.id) && (
                      <button
                        onClick={() => openLocalReport(match.id)}
                        style={{
                          padding: '6px 10px',
                          borderRadius: '6px',
                          backgroundColor: 'rgba(14, 165, 233, 0.14)',
                          border: '1px solid rgba(14, 165, 233, 0.45)',
                          color: 'var(--brand-secondary-light)',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                        title="Anteprima locale del referto: nessun salvataggio backend"
                      >
                        <ClipboardList size={13} />
                        Referto
                        <span style={{ fontSize: '0.62rem', opacity: 0.8 }}>DEMO</span>
                      </button>
                    )}
                    <button
                      onClick={() => handleOpenScheduleModal(match)}
                      style={{
                        padding: '6px 10px',
                        borderRadius: '6px',
                        backgroundColor: 'rgba(255, 255, 255, 0.06)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-main)',
                        fontWeight: 600,
                        fontSize: '0.78rem',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                      title="Modifica programmazione data/ora e status"
                    >
                      <Edit3 size={13} />
                      Programmazione
                    </button>
                    {!isPublished ? (
                      <button
                        onClick={() => handlePublishExistingMatch(match.id)}
                        disabled={publishingMatchId === match.id}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          backgroundColor: 'rgba(16, 185, 129, 0.2)',
                          border: '1px solid rgba(16, 185, 129, 0.4)',
                          color: '#34d399',
                          fontWeight: 700,
                          fontSize: '0.78rem',
                          cursor: publishingMatchId === match.id ? 'not-allowed' : 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        <Globe size={14} />
                        {publishingMatchId === match.id ? 'Pubblicazione...' : 'Pubblica Partita'}
                      </button>
                    ) : isTeamPublished ? (
                      <div style={{ fontSize: '0.78rem', color: '#34d399', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <CheckCircle2 size={14} /> Visibile sul sito
                      </div>
                    ) : (
                      <div style={{
                        fontSize: '0.75rem',
                        color: '#f59e0b',
                        fontWeight: 600,
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        backgroundColor: 'rgba(245, 158, 11, 0.1)',
                        padding: '4px 8px',
                        borderRadius: '6px',
                        border: '1px solid rgba(245, 158, 11, 0.25)',
                      }}>
                        <AlertCircle size={13} /> Pubblicata (invisibile: squadra in bozza)
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          ) : (
            <div style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '14px',
              border: '1px dashed var(--border-subtle)',
              padding: '40px',
              textAlign: 'center',
              color: 'var(--text-muted)',
              fontSize: '0.9rem',
            }}>
              Nessuna partita registrata. Clicca su "Nuova Partita" per creare una bozza o programmare una gara.
            </div>
          )}
        </div>
      )}

      {activeSubTab === 'avversari' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Form rapido aggiunta avversario */}
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '14px',
            border: '1px solid var(--border-subtle)',
            padding: '18px',
          }}>
            <h3 style={{ fontSize: '0.95rem', fontWeight: 700, color: '#ffffff', marginBottom: '8px' }}>
              Registra Nuova Squadra Avversaria
            </h3>
            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '14px' }}>
              Le squadre avversarie sono entità permanenti riutilizzabili per tutte le partite e stagioni (<code>POST /api/v1/admin/opponents</code>).
            </p>
            <form onSubmit={handleCreateOpponentInline} style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              <input
                type="text"
                placeholder="es. Atletico Bovisa"
                value={newOpponentInlineName}
                onChange={(e) => setNewOpponentInlineName(e.target.value)}
                required
                style={{
                  flex: '1',
                  minWidth: '220px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(15, 23, 42, 0.8)',
                  border: '1px solid var(--border-subtle)',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                  outline: 'none',
                }}
              />
              <button
                type="submit"
                disabled={creatingOpponent || !newOpponentInlineName.trim()}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--brand-secondary)',
                  color: '#0f172a',
                  border: 'none',
                  fontWeight: 700,
                  fontSize: '0.82rem',
                  cursor: creatingOpponent || !newOpponentInlineName.trim() ? 'not-allowed' : 'pointer',
                }}
              >
                {creatingOpponent ? 'Creazione...' : 'Salva Avversario'}
              </button>
            </form>
          </div>

          {/* Elenco avversari censiti */}
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '14px',
            border: '1px solid var(--border-subtle)',
            overflow: 'hidden',
          }}>
            <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-subtle)', fontWeight: 700, fontSize: '0.9rem', color: '#ffffff' }}>
              Anagrafica Squadre Avversarie Registrate ({opponents.length})
            </div>
            {loading ? (
              <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                Caricamento squadre avversarie in corso...
              </div>
            ) : opponents.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {opponents.map((op) => (
                  <div
                    key={op.id}
                    style={{
                      padding: '12px 18px',
                      borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div style={{ fontWeight: 600, color: '#ffffff', fontSize: '0.88rem' }}>
                      {op.name}
                    </div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-dim)', fontFamily: 'monospace' }}>
                      ID: {op.id}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                Nessuna squadra avversaria registrata.
              </div>
            )}
          </div>
        </div>
      )}

      {activeSubTab === 'competizioni' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Form rapido aggiunta competizione */}
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '14px',
            border: '1px solid var(--border-subtle)',
            padding: '18px',
          }}>
            <h3 style={{ fontSize: '0.95rem', fontWeight: 700, color: '#ffffff', marginBottom: '8px' }}>
              Registra Nuova Competizione
            </h3>
            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '14px' }}>
              Le competizioni categorizzano le gare (Campionato, Coppe, Tornei, Amichevoli) via <code>POST /api/v1/admin/competitions</code>.
            </p>
            <form onSubmit={handleCreateCompetitionInline} style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="text"
                placeholder="es. Campionato Serie B CSI"
                value={newCompName}
                onChange={e => setNewCompName(e.target.value)}
                style={{
                  flex: '1 1 200px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(255, 255, 255, 0.05)',
                  border: '1px solid var(--border-subtle)',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                  outline: 'none',
                }}
              />
              <select
                value={newCompCategory}
                onChange={e => setNewCompCategory(e.target.value as any)}
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-subtle)',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                }}
              >
                <option value="league">Campionato (League)</option>
                <option value="cup">Coppa (Cup)</option>
                <option value="tournament">Torneo (Tournament)</option>
                <option value="friendly">Amichevole (Friendly)</option>
                <option value="other">Altro (Other)</option>
              </select>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.82rem', color: 'var(--text-dim)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={newCompIsOfficial}
                  onChange={e => setNewCompIsOfficial(e.target.checked)}
                />
                Ufficiale
              </label>
              <button
                type="submit"
                disabled={creatingCompetition || !newCompName.trim()}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--brand-secondary)',
                  color: '#0f172a',
                  border: 'none',
                  fontWeight: 700,
                  fontSize: '0.82rem',
                  cursor: creatingCompetition || !newCompName.trim() ? 'not-allowed' : 'pointer',
                }}
              >
                {creatingCompetition ? 'Creazione...' : 'Salva Competizione'}
              </button>
            </form>
          </div>

          {/* Elenco competizioni censite */}
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '14px',
            border: '1px solid var(--border-subtle)',
            overflow: 'hidden',
          }}>
            <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-subtle)', fontWeight: 700, fontSize: '0.9rem', color: '#ffffff' }}>
              Competizioni Registrate (${competitions.length})
            </div>
            {loading ? (
              <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                Caricamento competizioni in corso...
              </div>
            ) : competitions.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {competitions.map((cp) => (
                  <div
                    key={cp.id}
                    style={{
                      padding: '12px 18px',
                      borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '8px',
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, color: '#ffffff', fontSize: '0.88rem' }}>
                        {cp.name}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        Categoria: <code>{cp.category}</code> • {cp.isOfficial ? 'Gara Ufficiale' : 'Non ufficiale'}
                      </div>
                    </div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-dim)', fontFamily: 'monospace' }}>
                      ID: {cp.id}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                Nessuna competizione registrata.
              </div>
            )}
          </div>
        </div>
      )}

      {activeSubTab === 'importazioni' && (
        <div style={{
          backgroundColor: 'var(--bg-card)',
          borderRadius: '14px',
          border: '1px solid var(--border-subtle)',
          padding: '24px',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}>
          <h3 style={{ fontSize: '1rem', fontWeight: 700, color: '#ffffff' }}>
            Integrazione Calendario CSI & Import CSV
          </h3>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: 0 }}>
            La funzione di importazione automatizzata da calendario CSI e file CSV è collocata nelle specifiche come modulo di automazione di Fase 2. Nessun falso successo o sincronizzazione fittizia viene simulata in questo checkpoint.
          </p>
        </div>
      )}

{/* Modal Modifica Programmazione Partita */}
      {editingScheduleMatch && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          padding: '16px',
          zIndex: 1000,
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '16px',
            border: '1px solid var(--border-subtle)',
            padding: '24px',
            maxWidth: '480px',
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: '18px',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Clock size={20} color="var(--brand-secondary)" />
                <h3 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#ffffff', margin: 0 }}>
                  Aggiorna Programmazione
                </h3>
              </div>
              <button
                onClick={() => setEditingScheduleMatch(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div style={{ fontSize: '0.82rem', color: 'var(--text-dim)' }}>
              Gara vs <strong>{opponentsMap.get(editingScheduleMatch.opponentId) || 'Squadra Avversaria'}</strong> (<code>PATCH /api/v1/admin/matches/:id/schedule</code>)
            </div>

            <form onSubmit={handleSaveSchedule} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                  Data e Ora Calcio d'Inizio
                </label>
                <input
                  type="datetime-local"
                  value={editScheduledAtInput}
                  onChange={e => setEditScheduledAtInput(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '10px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--border-subtle)',
                    color: '#ffffff',
                    fontSize: '0.88rem',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                  Lascia vuoto se la gara è "to_be_scheduled" (data da definire).
                </span>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                  Stato Gara
                </label>
                <select
                  value={editStatusInput}
                  onChange={e => setEditStatusInput(e.target.value as MatchStatus)}
                  style={{
                    width: '100%',
                    padding: '10px',
                    borderRadius: '8px',
                    backgroundColor: 'var(--bg-card)',
                    border: '1px solid var(--border-subtle)',
                    color: '#ffffff',
                    fontSize: '0.88rem',
                    boxSizing: 'border-box',
                  }}
                >
                  <option value="scheduled">Programmata (scheduled)</option>
                  <option value="to_be_scheduled">Da programmare (to_be_scheduled)</option>
                  <option value="postponed">Rinviata (postponed)</option>
                  <option value="cancelled">Annullata (cancelled)</option>
                  <option value="completed">Completata (completed)</option>
                </select>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                  Motivazione / Note di rinvio o variazione
                </label>
                <input
                  type="text"
                  placeholder="es. Rinviata per impraticabilità di campo"
                  value={editReasonInput}
                  onChange={e => setEditReasonInput(e.target.value)}
                  maxLength={500}
                  style={{
                    width: '100%',
                    padding: '10px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--border-subtle)',
                    color: '#ffffff',
                    fontSize: '0.85rem',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => setEditingScheduleMatch(null)}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '8px',
                    backgroundColor: 'transparent',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-muted)',
                    fontSize: '0.85rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  disabled={savingSchedule}
                  style={{
                    padding: '8px 18px',
                    borderRadius: '8px',
                    backgroundColor: 'var(--brand-secondary)',
                    color: '#0f172a',
                    border: 'none',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                    cursor: savingSchedule ? 'not-allowed' : 'pointer',
                  }}
                >
                  {savingSchedule ? 'Salvataggio...' : 'Salva Programmazione'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

            {/* Modal Nuova Partita */}
      {isModalOpen && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          backdropFilter: 'blur(6px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px',
          zIndex: 100,
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '16px',
            border: '1px solid var(--border-subtle)',
            width: '100%',
            maxWidth: '520px',
            padding: '24px',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            boxShadow: '0 10px 40px rgba(0, 0, 0, 0.5)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1.2rem', fontWeight: 800, color: '#ffffff' }}>
                Programma Nuova Partita
              </h3>
              <button
                onClick={() => {
                  setIsModalOpen(false);
                  if (onCloseModal) onCloseModal();
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Selezione Squadra Avversaria */}
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                  Squadra Avversaria *
                </label>

                <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
                  <button
                    type="button"
                    onClick={() => setSelectedOpponentMode('existing')}
                    disabled={opponents.length === 0}
                    style={{
                      flex: 1,
                      padding: '6px 10px',
                      borderRadius: '6px',
                      fontSize: '0.78rem',
                      fontWeight: selectedOpponentMode === 'existing' ? 700 : 500,
                      backgroundColor: selectedOpponentMode === 'existing' ? 'rgba(59, 130, 246, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                      color: selectedOpponentMode === 'existing' ? 'var(--brand-secondary)' : 'var(--text-muted)',
                      border: selectedOpponentMode === 'existing' ? '1px solid var(--brand-secondary)' : '1px solid var(--border-subtle)',
                      cursor: opponents.length === 0 ? 'not-allowed' : 'pointer',
                    }}
                  >
                    Scegli Esistente ({opponents.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedOpponentMode('new')}
                    style={{
                      flex: 1,
                      padding: '6px 10px',
                      borderRadius: '6px',
                      fontSize: '0.78rem',
                      fontWeight: selectedOpponentMode === 'new' ? 700 : 500,
                      backgroundColor: selectedOpponentMode === 'new' ? 'rgba(59, 130, 246, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                      color: selectedOpponentMode === 'new' ? 'var(--brand-secondary)' : 'var(--text-muted)',
                      border: selectedOpponentMode === 'new' ? '1px solid var(--brand-secondary)' : '1px solid var(--border-subtle)',
                      cursor: 'pointer',
                    }}
                  >
                    + Crea Nuovo Avversario
                  </button>
                </div>

                {selectedOpponentMode === 'existing' && opponents.length > 0 ? (
                  <select
                    value={selectedOpponentId}
                    onChange={(e) => setSelectedOpponentId(e.target.value)}
                    required
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(15, 23, 42, 0.8)',
                      border: '1px solid var(--border-subtle)',
                      color: '#ffffff',
                      fontSize: '0.9rem',
                      outline: 'none',
                    }}
                  >
                    {opponents.map((op) => (
                      <option key={op.id} value={op.id} style={{ backgroundColor: '#0f172a', color: '#ffffff' }}>
                        {op.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    placeholder="es. Polisportiva Aurora"
                    value={newOpponentNameInput}
                    onChange={(e) => setNewOpponentNameInput(e.target.value)}
                    required
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(15, 23, 42, 0.8)',
                      border: '1px solid var(--border-subtle)',
                      color: '#ffffff',
                      fontSize: '0.9rem',
                      outline: 'none',
                    }}
                  />
                )}
              </div>

              {/* Competizione */}
              {competitions.length > 0 && (
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                    Competizione (Opzionale)
                  </label>
                  <select
                    value={selectedCompetitionId}
                    onChange={(e) => setSelectedCompetitionId(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(15, 23, 42, 0.8)',
                      border: '1px solid var(--border-subtle)',
                      color: '#ffffff',
                      fontSize: '0.9rem',
                      outline: 'none',
                    }}
                  >
                    <option value="" style={{ backgroundColor: '#0f172a', color: '#ffffff' }}>
                      -- Nessuna competizione specificata --
                    </option>
                    {competitions.map((c) => (
                      <option key={c.id} value={c.id} style={{ backgroundColor: '#0f172a', color: '#ffffff' }}>
                        {c.name} ({c.category})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Data e Ora */}
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-dim)', marginBottom: '6px' }}>
                  Data e Ora di Inizio (Opzionale — lasciare vuoto per "Data da definire")
                </label>
                <input
                  type="datetime-local"
                  value={scheduledDateInput}
                  onChange={(e) => setScheduledDateInput(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '10px 14px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(15, 23, 42, 0.8)',
                    border: '1px solid var(--border-subtle)',
                    color: '#ffffff',
                    fontSize: '0.9rem',
                    outline: 'none',
                  }}
                />
              </div>

              {/* Ufficialità */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <input
                  type="checkbox"
                  id="isOfficial"
                  checked={isOfficialInput}
                  onChange={(e) => setIsOfficialInput(e.target.checked)}
                  style={{ cursor: 'pointer' }}
                />
                <label htmlFor="isOfficial" style={{ fontSize: '0.82rem', color: '#ffffff', cursor: 'pointer' }}>
                  Gara Ufficiale (valida ai fini di classifica e statistiche)
                </label>
              </div>

              {/* Azioni separate: Salva Bozza vs Salva e Pubblica */}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setIsModalOpen(false);
                    if (onCloseModal) onCloseModal();
                  }}
                  style={{
                    padding: '8px 14px',
                    borderRadius: '8px',
                    backgroundColor: 'transparent',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-muted)',
                    fontSize: '0.82rem',
                    cursor: 'pointer',
                  }}
                >
                  Annulla
                </button>

                <button
                  type="button"
                  disabled={Boolean(submittingAction)}
                  onClick={(e) => handleSaveMatch(e, false)}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(255, 255, 255, 0.08)',
                    border: '1px solid var(--border-subtle)',
                    color: '#ffffff',
                    fontWeight: 600,
                    fontSize: '0.82rem',
                    cursor: submittingAction ? 'not-allowed' : 'pointer',
                  }}
                >
                  {submittingAction === 'draft' ? 'Salvataggio bozza...' : 'Salva come Bozza'}
                </button>

                <button
                  type="button"
                  disabled={Boolean(submittingAction)}
                  onClick={(e) => handleSaveMatch(e, true)}
                  style={{
                    padding: '8px 18px',
                    borderRadius: '8px',
                    backgroundColor: 'var(--brand-secondary)',
                    color: '#0f172a',
                    border: 'none',
                    fontWeight: 700,
                    fontSize: '0.82rem',
                    cursor: submittingAction ? 'not-allowed' : 'pointer',
                  }}
                >
                  {submittingAction === 'publish' ? 'Pubblicazione...' : 'Salva e Pubblica'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {reportMatch && (
        <AdminMatchReportPanel
          match={reportMatch}
          roster={demoReportRoster}
          hasLocalEdits={localReportEdits}
          onClose={() => setReportMatch(null)}
          onSaved={(updated) => {
            savePreviewMatch(updated);
            setLocalReportEdits(true);
            void loadData(true);
          }}
          onViewPublic={(matchId) => {
            window.location.assign(`?demo=true&preview=match-detail&match=${encodeURIComponent(matchId)}`);
          }}
          onResetFixture={() => {
            resetMatchPreview();
            setLocalReportEdits(false);
            const fixture = apiService.getDemoMatchDetails().find((match) => match.id === reportMatch.id);
            if (fixture) setReportMatch(fixture);
            void loadData(true);
          }}
        />
      )}
      {realReportMatch && (
        <RealMatchReportPanel
          matchId={realReportMatch.id}
          opponentName={realReportMatch.opponentName}
          seasonId={realReportMatch.seasonId}
          historical={realReportMatch.historical}
          onClose={() => setRealReportMatch(null)}
          onViewPublic={(matchId) => {
            setRealReportMatch(null);
            setAdminMode(false);
            setActiveTab('partite');
            setSelectedMatchId(matchId);
          }}
        />
      )}
    </div>
  );
};
