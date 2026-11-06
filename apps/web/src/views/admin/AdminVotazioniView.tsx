import React, { useState, useEffect, useRef } from 'react';
import {
  Vote,
  Award,
  PlusCircle,
  Play,
  Square,
  Trophy,
  Ban,
  CheckCircle2,
  AlertCircle,
  Clock,
  User,
  Users,
  Shield,
  RefreshCw,
  X,
  Calendar,
  Layers,
  HelpCircle,
} from 'lucide-react';
import { apiService } from '../../services/api';
import type {
  AdminPollDto,
  AdminPollVoteDto,
  PollDto,
  PollKind,
  PollVoteMode,
  PlayerDto,
} from '@myteam/contracts';


function useModalAccessibility(open: boolean, onClose: () => void) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    const node = dialogRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusableSelector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const getFocusable = (): HTMLElement[] =>
      node ? Array.from(node.querySelectorAll<HTMLElement>(focusableSelector)) : [];

    const frame = window.requestAnimationFrame(() => {
      const focusable = getFocusable();
      (focusable[0] ?? node)?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = getFocusable();
      if (focusable.length === 0) {
        event.preventDefault();
        node?.focus();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !node?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !node?.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus?.();
    };
  }, [open]);

  return dialogRef;
}

export const AdminVotazioniView: React.FC = () => {
  const [polls, setPolls] = useState<PollDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Dettaglio poll selezionato
  const [selectedPollId, setSelectedPollId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminPollDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [votes, setVotes] = useState<AdminPollVoteDto[]>([]);
  const [votesLoading, setVotesLoading] = useState(false);
  const [votesError, setVotesError] = useState<string | null>(null);

  // Le risposte arrivate dopo un cambio selezione non devono sovrascrivere lo stato corrente.
  const pollsRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const votesRequestRef = useRef(0);
  const detailPanelRef = useRef<HTMLDivElement>(null);
  const detailErrorRef = useRef<HTMLDivElement>(null);

  // Form Creazione Poll
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createKind, setCreateKind] = useState<PollKind>('generic');
  const [createTitle, setCreateTitle] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createVoteMode, setCreateVoteMode] = useState<PollVoteMode>('anonymous');
  const [creating, setCreating] = useState(false);

  // Modale / Selettore Candidati
  const [showCandidatesModal, setShowCandidatesModal] = useState(false);
  const [availablePlayers, setAvailablePlayers] = useState<PlayerDto[]>([]);
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<string[]>([]);
  const [savingCandidates, setSavingCandidates] = useState(false);

  // Apertura
  const [showOpenModal, setShowOpenModal] = useState(false);
  const [openClosesAt, setOpenClosesAt] = useState('');
  const [actionLoading, setActionLoading] = useState(false);

  // Annuncio
  const [showAnnounceModal, setShowAnnounceModal] = useState(false);
  const [selectedWinnerCandidateIds, setSelectedWinnerCandidateIds] = useState<string[]>([]);

  // Cancellazione
  const [showCancelModal, setShowCancelModal] = useState(false);

  const createModalRef = useModalAccessibility(showCreateModal, () => setShowCreateModal(false));
  const candidatesModalRef = useModalAccessibility(showCandidatesModal, () => setShowCandidatesModal(false));
  const openModalRef = useModalAccessibility(showOpenModal, () => setShowOpenModal(false));
  const announceModalRef = useModalAccessibility(showAnnounceModal, () => setShowAnnounceModal(false));
  const cancelModalRef = useModalAccessibility(showCancelModal, () => setShowCancelModal(false));
  const [cancelReason, setCancelReason] = useState('');

  useEffect(() => {
    loadPolls();
  }, []);

  useEffect(() => {
    if (selectedPollId) {
      void loadDetail(selectedPollId);
    } else {
      detailRequestRef.current += 1;
      votesRequestRef.current += 1;
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      setVotes([]);
      setVotesError(null);
      setVotesLoading(false);
    }
  }, [selectedPollId]);

  useEffect(() => {
    if (detailError) detailErrorRef.current?.focus();
  }, [detailError]);

  const retryDetail = () => {
    if (!selectedPollId) return;
    // Il pannello resta montato durante il retry: spostiamo qui il focus perché
    // il pulsante di errore viene sostituito dallo stato di caricamento.
    detailPanelRef.current?.focus();
    void loadDetail(selectedPollId);
  };

  const loadPolls = async () => {
    const requestId = ++pollsRequestRef.current;
    setLoading(true);
    setListError(null);
    try {
      const res = await apiService.getAdminPolls();
      if (requestId !== pollsRequestRef.current) return;
      if (res.success) {
        setPolls(res.data);
      } else {
        setListError(`Impossibile caricare le votazioni. ${res.message}`);
      }
    } catch {
      if (requestId === pollsRequestRef.current) {
        setListError('Impossibile caricare le votazioni. Controlla la connessione e riprova.');
      }
    } finally {
      if (requestId === pollsRequestRef.current) setLoading(false);
    }
  };

  const loadDetail = async (id: string) => {
    const requestId = ++detailRequestRef.current;
    votesRequestRef.current += 1;
    setDetailLoading(true);
    setDetailError(null);
    setDetail(null);
    setVotes([]);
    setVotesError(null);
    setVotesLoading(false);
    try {
      const res = await apiService.getAdminPoll(id);
      if (requestId !== detailRequestRef.current) return;
      if (res.success) {
        setDetail(res.data);
        void loadVotes(id);
      } else {
        setDetailError(`Impossibile caricare i dettagli della votazione. ${res.message}`);
      }
    } catch {
      if (requestId === detailRequestRef.current) {
        setDetailError('Impossibile caricare i dettagli della votazione. Controlla la connessione e riprova.');
      }
    } finally {
      if (requestId === detailRequestRef.current) setDetailLoading(false);
    }
  };

  const loadVotes = async (id: string) => {
    const requestId = ++votesRequestRef.current;
    setVotesLoading(true);
    setVotesError(null);
    try {
      const res = await apiService.getAdminPollVotes(id);
      if (requestId !== votesRequestRef.current) return;
      if (res.success) {
        setVotes(res.data);
      } else {
        setVotes([]);
        setVotesError(`Impossibile caricare lo storico dei voti. ${res.message}`);
      }
    } catch {
      if (requestId === votesRequestRef.current) {
        setVotes([]);
        setVotesError('Impossibile caricare lo storico dei voti. Controlla la connessione e riprova.');
      }
    } finally {
      if (requestId === votesRequestRef.current) setVotesLoading(false);
    }
  };

  const selectPoll = (id: string | null) => {
    if (id === selectedPollId) return;
    detailRequestRef.current += 1;
    votesRequestRef.current += 1;
    setSelectedPollId(id);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(id !== null);
    setVotes([]);
    setVotesError(null);
    setVotesLoading(false);
  };

  const handleCreatePoll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createTitle.trim()) return;

    if (createKind !== 'generic') {
      setErrorMsg(
        'POTM e Giocatore del Mese non sono ancora disponibili: servono le distinte ufficiali delle partite. Puoi creare un sondaggio generico della squadra.'
      );
      return;
    }

    setCreating(true);
    setErrorMsg(null);
    const res = await apiService.createAdminPoll({
      kind: 'generic',
      title: createTitle.trim(),
      description: createDescription.trim() || undefined,
      voteMode: createVoteMode,
    });

    if (res.success) {
      setSuccessMsg('Sondaggio creato con successo in stato di bozza.');
      setShowCreateModal(false);
      setCreateTitle('');
      setCreateDescription('');
      setCreateVoteMode('anonymous');
      await loadPolls();
      selectPoll(res.data.id);
    } else {
      setErrorMsg(`Errore creazione: ${res.message}`);
    }
    setCreating(false);
  };

  const handleOpenCandidatesModal = async () => {
    if (!detail) return;
    setSavingCandidates(true);
    const res = await apiService.getAdminPlayers();
    if (res.success) {
      setAvailablePlayers(res.data);
      setSelectedPlayerIds(detail.candidates.map((c) => c.playerId));
      setShowCandidatesModal(true);
    } else {
      setErrorMsg('Impossibile caricare l\'anagrafica giocatori.');
    }
    setSavingCandidates(false);
  };

  const handleSaveCandidates = async () => {
    if (!detail) return;
    if (selectedPlayerIds.length < 2) {
      setErrorMsg('Un sondaggio richiede almeno 2 candidati per poter essere aperto.');
      return;
    }

    setSavingCandidates(true);
    setErrorMsg(null);
    const res = await apiService.replaceAdminPollCandidates(detail.id, {
      playerIds: selectedPlayerIds,
    });

    if (res.success) {
      setDetail(res.data);
      setSuccessMsg('Candidati aggiornati con successo.');
      setShowCandidatesModal(false);
    } else {
      setErrorMsg(`Errore salvataggio candidati: ${res.message}`);
    }
    setSavingCandidates(false);
  };

  const handleOpenPoll = async () => {
    if (!detail) return;
    setActionLoading(true);
    setErrorMsg(null);

    const closesAtIso = openClosesAt ? new Date(openClosesAt).toISOString() : undefined;
    const res = await apiService.openAdminPoll(detail.id, { closesAt: closesAtIso });
    if (res.success) {
      setDetail(res.data);
      setSuccessMsg('Votazione aperta al pubblico!');
      setShowOpenModal(false);
      await loadPolls();
    } else {
      setErrorMsg(`Errore apertura votazione: ${res.message}`);
    }
    setActionLoading(false);
  };

  const handleClosePoll = async () => {
    if (!detail) return;
    if (!window.confirm('Confermi la chiusura anticipata della votazione? I visitatori non potranno più votare.')) {
      return;
    }

    setActionLoading(true);
    setErrorMsg(null);
    const res = await apiService.closeAdminPoll(detail.id);
    if (res.success) {
      setDetail(res.data);
      setSuccessMsg('Votazione chiusa con successo.');
      await loadPolls();
      await loadVotes(detail.id);
    } else {
      setErrorMsg(`Errore chiusura votazione: ${res.message}`);
    }
    setActionLoading(false);
  };

  const handleAnnounceWinners = async () => {
    if (!detail) return;
    if (selectedWinnerCandidateIds.length === 0) {
      setErrorMsg('Seleziona almeno un vincitore da annunciare.');
      return;
    }

    setActionLoading(true);
    setErrorMsg(null);
    const res = await apiService.announceAdminPoll(detail.id, {
      winnerCandidateIds: selectedWinnerCandidateIds,
    });

    if (res.success) {
      setDetail(res.data);
      setSuccessMsg('Vincitori annunciati pubblicamente! Le percentuali sono ora visibili sul sito.');
      setShowAnnounceModal(false);
      await loadPolls();
    } else {
      setErrorMsg(`Errore annuncio vincitori: ${res.message}`);
    }
    setActionLoading(false);
  };

  const handleCancelPoll = async () => {
    if (!detail) return;
    setActionLoading(true);
    setErrorMsg(null);
    const res = await apiService.cancelAdminPoll(detail.id, {
      reason: cancelReason.trim() || undefined,
    });

    if (res.success) {
      setDetail(res.data);
      setSuccessMsg('Sondaggio annullato.');
      setShowCancelModal(false);
      await loadPolls();
    } else {
      setErrorMsg(`Errore annullamento: ${res.message}`);
    }
    setActionLoading(false);
  };

  return (
    <div style={{ maxWidth: '1000px', margin: '0 auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
      <style>{`
        .admin-voting-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
        @media (min-width: 900px) {
          .admin-voting-layout.admin-voting-layout--selected { grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr); }
        }
        .admin-voting-dialog { box-sizing: border-box; max-height: 90vh; overflow-y: auto; }
        .admin-voting-dialog:focus { outline: none; }
      `}</style>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h2 style={{ fontSize: '1.5rem', fontWeight: 800, color: '#ffffff', display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Vote size={26} color="var(--brand-primary)" />
            Gestione Votazioni e Sondaggi
          </h2>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
            Ciclo di vita verificato: Bozza &rarr; Candidati &rarr; Apertura &rarr; Chiusura &rarr; Annuncio Vincitori.
          </p>
        </div>

        <button
          onClick={() => setShowCreateModal(true)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            backgroundColor: 'var(--brand-primary)',
            color: '#0f172a',
            border: 'none',
            borderRadius: '10px',
            padding: '10px 18px',
            fontWeight: 700,
            fontSize: '0.9rem',
            cursor: 'pointer',
          }}
        >
          <PlusCircle size={18} />
          Nuova Votazione
        </button>
      </div>

      {/* Messaggi di feedback */}
      {errorMsg && (
        <div role="alert" style={{
          backgroundColor: 'rgba(239, 68, 68, 0.1)',
          border: '1px solid rgba(239, 68, 68, 0.3)',
          borderRadius: '10px',
          padding: '12px 16px',
          color: '#f87171',
          fontSize: '0.85rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={18} />
            <span>{errorMsg}</span>
          </div>
          <button onClick={() => setErrorMsg(null)} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}>
            <X size={16} />
          </button>
        </div>
      )}

      {successMsg && (
        <div role="status" aria-live="polite" style={{
          backgroundColor: 'rgba(16, 185, 129, 0.1)',
          border: '1px solid rgba(16, 185, 129, 0.3)',
          borderRadius: '10px',
          padding: '12px 16px',
          color: '#34d399',
          fontSize: '0.85rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <CheckCircle2 size={18} />
            <span>{successMsg}</span>
          </div>
          <button onClick={() => setSuccessMsg(null)} style={{ background: 'none', border: 'none', color: '#34d399', cursor: 'pointer' }}>
            <X size={16} />
          </button>
        </div>
      )}

      {/* Layout principale a 2 colonne: lista a sinistra, dettaglio a destra */}
      <div className={`admin-voting-layout${selectedPollId ? ' admin-voting-layout--selected' : ''}`}>
        {/* Colonna Elenco */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <h3 style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            Votazioni Registrate ({polls.length})
          </h3>

          {loading ? (
            <div role="status" aria-live="polite" style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)' }}>
              <RefreshCw size={20} style={{ animation: 'spin 1s linear infinite' }} />
              <div style={{ marginTop: '8px', fontSize: '0.85rem' }}>Caricamento sondaggi...</div>
            </div>
          ) : listError ? (
            <div
              role="alert"
              data-testid="admin-poll-list-error"
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.08)',
                borderRadius: '14px',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                padding: '24px 20px',
                color: '#fca5a5',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700 }}>
                <AlertCircle size={18} />
                Votazioni non disponibili
              </div>
              <div style={{ fontSize: '0.85rem' }}>{listError}</div>
              <button
                type="button"
                onClick={() => void loadPolls()}
                style={{
                  alignSelf: 'flex-start',
                  backgroundColor: '#ef4444',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '8px 14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Riprova elenco
              </button>
            </div>
          ) : polls.length === 0 ? (
            <div style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '14px',
              border: '1px dashed var(--border-subtle)',
              padding: '30px 20px',
              textAlign: 'center',
              color: 'var(--text-muted)',
            }}>
              Nessuna votazione creata. Clicca su "Nuova Votazione" per iniziare.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {polls.map((p) => {
                const isSelected = p.id === selectedPollId;
                const statusColor =
                  p.status === 'open' ? '#34d399' :
                  p.status === 'announced' ? '#60a5fa' :
                  p.status === 'closed' ? '#fbbf24' :
                  p.status === 'draft' ? '#94a3b8' : '#f87171';

                const statusLabel =
                  p.status === 'open' ? 'Aperta' :
                  p.status === 'announced' ? 'Annunciata' :
                  p.status === 'closed' ? 'Chiusa' :
                  p.status === 'draft' ? 'Bozza' : 'Annullata';

                return (
                  <div
                    key={p.id}
                    onClick={() => selectPoll(p.id)}
                    style={{
                      backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.1)' : 'var(--bg-card)',
                      border: `1px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                      borderRadius: '12px',
                      padding: '14px 16px',
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{
                        fontSize: '0.7rem',
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        padding: '2px 8px',
                        borderRadius: '6px',
                        backgroundColor: `${statusColor}22`,
                        color: statusColor,
                        border: `1px solid ${statusColor}44`,
                      }}>
                        {statusLabel}
                      </span>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        {p.voteMode === 'named' ? 'Con Nome' : 'Anonimo'}
                      </span>
                    </div>

                    <button data-testid={`poll-item-${p.id}`} onClick={() => selectPoll(p.id)} style={{ background: 'none', border: 'none', textAlign: 'left', fontWeight: 700, fontSize: '0.95rem', color: '#ffffff', cursor: 'pointer', padding: 0 }}>{p.title}</button>

                    {p.description && (
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.description}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Colonna Dettaglio e Controlli Lifecycle */}
        {selectedPollId && (
          <div
            ref={detailPanelRef}
            role="region"
            aria-label="Dettaglio votazione"
            aria-busy={detailLoading}
            tabIndex={-1}
            data-testid="admin-poll-detail-panel"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              padding: '20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '20px',
              minWidth: 0,
            }}
          >
            {detailLoading ? (
              <div role="status" aria-live="polite" style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
                <RefreshCw size={24} style={{ animation: 'spin 1s linear infinite' }} />
                <div style={{ marginTop: '10px' }}>Caricamento dettagli...</div>
              </div>
            ) : detailError ? (
              <div
                ref={detailErrorRef}
                role="alert"
                aria-atomic="true"
                tabIndex={-1}
                data-testid="admin-poll-detail-error"
                style={{
                  padding: '28px 20px',
                  borderRadius: '12px',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  backgroundColor: 'rgba(239, 68, 68, 0.08)',
                  color: '#fca5a5',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 800, color: '#fecaca' }}>
                  <AlertCircle size={20} />
                  Dettaglio non disponibile
                </div>
                <p style={{ fontSize: '0.9rem', lineHeight: 1.5 }}>{detailError}</p>
                <button
                  type="button"
                  onClick={retryDetail}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    backgroundColor: '#ef4444',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '9px 14px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  <RefreshCw size={16} />
                  Riprova dettaglio
                </button>
              </div>
            ) : !detail ? (
              <div style={{ padding: '32px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
                <div style={{ fontWeight: 700, color: '#ffffff', marginBottom: '8px' }}>Dettaglio non selezionato</div>
                <div style={{ fontSize: '0.85rem', marginBottom: '14px' }}>Seleziona una votazione dall'elenco per vederne i dettagli.</div>
                <button
                  type="button"
                  onClick={retryDetail}
                  style={{
                    backgroundColor: 'var(--brand-primary)',
                    color: '#0f172a',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '8px 14px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Riprova dettaglio
                </button>
              </div>
            ) : (
              <>
                {/* Intestazione dettaglio */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '16px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                      <span style={{
                        fontSize: '0.75rem',
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        padding: '3px 8px',
                        borderRadius: '6px',
                        backgroundColor: detail.status === 'open' ? '#10b98122' : '#64748b22',
                        color: detail.status === 'open' ? '#34d399' : '#94a3b8',
                        border: '1px solid currentColor',
                      }}>
                        Stato: {detail.status}
                      </span>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        Modalità: {detail.voteMode === 'named' ? 'Nome obbligatorio' : 'Anonimo'}
                      </span>
                    </div>
                    <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#ffffff' }}>
                      {detail.title}
                    </h3>
                    {detail.description && (
                      <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                        {detail.description}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    aria-label="Chiudi dettaglio"
                    onClick={() => selectPoll(null)}
                    style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
                  >
                    <X size={20} />
                  </button>
                </div>

                {/* Pulsanti Azioni Lifecycle */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  {detail.status === 'draft' && (
                    <>
                      <button
                        onClick={handleOpenCandidatesModal}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          backgroundColor: '#3b82f6',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '8px',
                          padding: '8px 14px',
                          fontSize: '0.85rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        <Users size={16} />
                        Gestisci Candidati ({detail.candidates.length})
                      </button>

                      <button
                        onClick={() => setShowOpenModal(true)}
                        disabled={detail.candidates.length < 2}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          backgroundColor: detail.candidates.length >= 2 ? '#10b981' : '#334155',
                          color: detail.candidates.length >= 2 ? '#ffffff' : '#64748b',
                          border: 'none',
                          borderRadius: '8px',
                          padding: '8px 14px',
                          fontSize: '0.85rem',
                          fontWeight: 600,
                          cursor: detail.candidates.length >= 2 ? 'pointer' : 'not-allowed',
                        }}
                      >
                        <Play size={16} />
                        Apri Votazione
                      </button>
                    </>
                  )}

                  {detail.status === 'open' && (
                    <button
                      onClick={handleClosePoll}
                      disabled={actionLoading}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        backgroundColor: '#eab308',
                        color: '#0f172a',
                        border: 'none',
                        borderRadius: '8px',
                        padding: '8px 14px',
                        fontSize: '0.85rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      <Square size={16} />
                      Chiudi Votazione
                    </button>
                  )}

                  {detail.status === 'closed' && (
                    <button
                      onClick={() => {
                        setSelectedWinnerCandidateIds([]);
                        setShowAnnounceModal(true);
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        backgroundColor: '#6366f1',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '8px',
                        padding: '8px 14px',
                        fontSize: '0.85rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      <Trophy size={16} />
                      Annuncia Vincitori
                    </button>
                  )}

                  {detail.status !== 'cancelled' && (
                    <button
                      onClick={() => {
                        setCancelReason('');
                        setShowCancelModal(true);
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        backgroundColor: 'transparent',
                        color: '#f87171',
                        border: '1px solid rgba(239, 68, 68, 0.4)',
                        borderRadius: '8px',
                        padding: '8px 14px',
                        fontSize: '0.85rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        marginLeft: 'auto',
                      }}
                    >
                      <Ban size={16} />
                      Annulla
                    </button>
                  )}
                </div>

                {/* Candidati e Conteggi Voti (Privati all'admin prima dell'annuncio) */}
                <div>
                  <h4 style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-muted)', marginBottom: '10px', textTransform: 'uppercase' }}>
                    Candidati e Risultati Amministrativi
                  </h4>

                  {detail.candidates.length === 0 ? (
                    <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>
                      Nessun candidato inserito. Inserisci almeno 2 giocatori della rosa.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {detail.candidates.map((c) => {
                        const isAnnouncedWinner = detail.winners.some((w) => w.candidateId === c.id);
                        return (
                          <div
                            key={c.id}
                            style={{
                              backgroundColor: isAnnouncedWinner ? 'rgba(99, 102, 241, 0.15)' : 'rgba(15, 23, 42, 0.4)',
                              border: `1px solid ${isAnnouncedWinner ? '#6366f1' : 'var(--border-subtle)'}`,
                              borderRadius: '10px',
                              padding: '12px 14px',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              {isAnnouncedWinner && <Trophy size={18} color="#818cf8" />}
                              <div>
                                <span style={{ fontWeight: 700, color: '#ffffff', fontSize: '0.9rem' }}>
                                  {c.displayName}
                                </span>
                                {isAnnouncedWinner && (
                                  <span style={{ fontSize: '0.7rem', color: '#818cf8', marginLeft: '8px', fontWeight: 700 }}>
                                    VINCITORE UFFICIALE
                                  </span>
                                )}
                              </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                              <span style={{
                                fontWeight: 700,
                                fontSize: '0.9rem',
                                color: detail.status === 'draft' ? 'var(--text-muted)' : '#38bdf8',
                              }}>
                                {c.voteCount} voti
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Audit dei votanti reali (solo per admin, visibile per trasparenza e verifica) */}
                <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '16px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                    <h4 style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                      Audit Voti Ricevuti ({votes.length})
                    </h4>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      Informativa: solo admin autorizzati
                    </span>
                  </div>

                  {votesLoading ? (
                    <div role="status" aria-live="polite" style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Caricamento schede...</div>
                  ) : votesError ? (
                    <div
                      role="alert"
                      data-testid="admin-poll-votes-error"
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: '10px',
                        padding: '12px',
                        borderRadius: '8px',
                        border: '1px solid rgba(239, 68, 68, 0.35)',
                        backgroundColor: 'rgba(239, 68, 68, 0.08)',
                        color: '#fca5a5',
                        fontSize: '0.8rem',
                      }}
                    >
                      <span>{votesError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (detail) void loadVotes(detail.id);
                        }}
                        style={{
                          backgroundColor: '#ef4444',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '6px',
                          padding: '6px 10px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Riprova voti
                      </button>
                    </div>
                  ) : votes.length === 0 ? (
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontStyle: 'italic' }}>
                      Ancora nessun voto registrato per questa votazione.
                    </div>
                  ) : (
                    <div style={{ maxHeight: '180px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {votes.map((v) => (
                        <div
                          key={v.id}
                          style={{
                            fontSize: '0.75rem',
                            backgroundColor: 'rgba(15, 23, 42, 0.3)',
                            padding: '6px 10px',
                            borderRadius: '6px',
                            display: 'flex',
                            justifyContent: 'space-between',
                            color: 'var(--text-muted)',
                          }}
                        >
                          <span>
                            <strong style={{ color: '#ffffff' }}>{v.voterName || 'Anonimo'}</strong> &rarr; {v.playerDisplayName}
                          </span>
                          <span>{new Date(v.createdAt).toLocaleTimeString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* MODALE: Nuova Votazione */}
      {showCreateModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
        }}>
          <div
            ref={createModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-poll-modal-title"
            tabIndex={-1}
            className="admin-voting-dialog"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              maxWidth: '480px',
              width: '100%',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 id="create-poll-modal-title" style={{ fontSize: '1.2rem', fontWeight: 800, color: '#ffffff' }}>Nuova Votazione</h3>
              <button type="button" aria-label="Chiudi" onClick={() => setShowCreateModal(false)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleCreatePoll} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                  Tipologia Sondaggio
                </label>
                <select
                  value={createKind}
                  onChange={(e) => setCreateKind(e.target.value as PollKind)}
                  style={{
                    width: '100%',
                    backgroundColor: 'rgba(15, 23, 42, 0.8)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '8px 12px',
                    color: '#ffffff',
                    fontSize: '0.9rem',
                  }}
                >
                  <option value="generic">Sondaggio Generico della Squadra</option>
                  <option value="potm" disabled>POTM - Uomo Partita (non disponibile)</option>
                  <option value="player_of_month" disabled>Giocatore del Mese (non disponibile)</option>
                </select>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                  POTM e Giocatore del Mese saranno disponibili quando le distinte ufficiali delle partite saranno registrate. Nel frattempo puoi creare un sondaggio generico.
                </p>
                {createKind !== 'generic' && (
                  <p role="alert" style={{ fontSize: '0.75rem', color: '#f59e0b', marginTop: '4px' }}>
                    Questa tipologia non è ancora disponibile. Scegli un sondaggio generico.
                  </p>
                )}
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                  Titolo *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Es. Miglior prestazione del girone d'andata"
                  value={createTitle}
                  onChange={(e) => setCreateTitle(e.target.value)}
                  style={{
                    width: '100%',
                    backgroundColor: 'rgba(15, 23, 42, 0.8)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '8px 12px',
                    color: '#ffffff',
                    fontSize: '0.9rem',
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                  Descrizione (opzionale)
                </label>
                <textarea
                  rows={2}
                  placeholder="Note o contesto per i tifosi..."
                  value={createDescription}
                  onChange={(e) => setCreateDescription(e.target.value)}
                  style={{
                    width: '100%',
                    backgroundColor: 'rgba(15, 23, 42, 0.8)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '8px 12px',
                    color: '#ffffff',
                    fontSize: '0.85rem',
                    resize: 'none',
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                  Modalità di Voto
                </label>
                <div style={{ display: 'flex', gap: '12px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem', color: '#ffffff', cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name="voteMode"
                      value="anonymous"
                      checked={createVoteMode === 'anonymous'}
                      onChange={() => setCreateVoteMode('anonymous')}
                    />
                    Anonima
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem', color: '#ffffff', cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name="voteMode"
                      value="named"
                      checked={createVoteMode === 'named'}
                      onChange={() => setCreateVoteMode('named')}
                    />
                    Con Nome Obbligatorio
                  </label>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  style={{
                    backgroundColor: 'transparent',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '8px 16px',
                    color: 'var(--text-muted)',
                    fontSize: '0.85rem',
                    cursor: 'pointer',
                  }}
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  disabled={creating || !createTitle.trim()}
                  style={{
                    backgroundColor: 'var(--brand-primary)',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '8px 18px',
                    color: '#0f172a',
                    fontWeight: 700,
                    fontSize: '0.85rem',
                    cursor: creating || !createTitle.trim() ? 'not-allowed' : 'pointer',
                  }}
                >
                  {creating ? 'Salvataggio...' : 'Crea Bozza'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODALE: Selezione Candidati */}
      {showCandidatesModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
        }}>
          <div
            ref={candidatesModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="poll-candidates-modal-title"
            tabIndex={-1}
            className="admin-voting-dialog"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              maxWidth: '540px',
              width: '100%',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              maxHeight: '90vh',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <h3 id="poll-candidates-modal-title" style={{ fontSize: '1.2rem', fontWeight: 800, color: '#ffffff' }}>Seleziona Candidati</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Seleziona almeno 2 giocatori da includere nella votazione (max 60).
                </p>
              </div>
              <button type="button" aria-label="Chiudi" onClick={() => setShowCandidatesModal(false)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>

            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', paddingRight: '4px' }}>
              {availablePlayers.map((player) => {
                const isSelected = selectedPlayerIds.includes(player.id);
                return (
                  <label
                    key={player.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.15)' : 'rgba(15, 23, 42, 0.4)',
                      border: `1px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedPlayerIds([...selectedPlayerIds, player.id]);
                        } else {
                          setSelectedPlayerIds(selectedPlayerIds.filter((id) => id !== player.id));
                        }
                      }}
                    />
                    <span style={{ fontWeight: 600, color: '#ffffff', fontSize: '0.9rem' }}>
                      {player.displayName}
                    </span>
                  </label>
                );
              })}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', paddingTop: '14px' }}>
              <span style={{ fontSize: '0.85rem', color: selectedPlayerIds.length >= 2 ? '#34d399' : '#f87171' }}>
                {selectedPlayerIds.length} selezionati (min 2)
              </span>

              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => setShowCandidatesModal(false)}
                  style={{
                    backgroundColor: 'transparent',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '8px 16px',
                    color: 'var(--text-muted)',
                    fontSize: '0.85rem',
                    cursor: 'pointer',
                  }}
                >
                  Annulla
                </button>
                <button
                  type="button"
                  disabled={savingCandidates || selectedPlayerIds.length < 2}
                  onClick={handleSaveCandidates}
                  style={{
                    backgroundColor: 'var(--brand-primary)',
                    border: 'none',
                    borderRadius: '8px',
                    padding: '8px 18px',
                    color: '#0f172a',
                    fontWeight: 700,
                    fontSize: '0.85rem',
                    cursor: savingCandidates || selectedPlayerIds.length < 2 ? 'not-allowed' : 'pointer',
                  }}
                >
                  {savingCandidates ? 'Salvataggio...' : 'Conferma Candidati'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODALE: Apertura Votazione */}
      {showOpenModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
        }}>
          <div
            ref={openModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="open-poll-modal-title"
            tabIndex={-1}
            className="admin-voting-dialog"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              maxWidth: '440px',
              width: '100%',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
            }}
          >
            <h3 id="open-poll-modal-title" style={{ fontSize: '1.2rem', fontWeight: 800, color: '#ffffff' }}>Apri Votazione al Pubblico</h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              All'apertura i candidati vengono <strong>congelati in modo definitivo</strong>. Puoi impostare una data/ora di chiusura automatica o chiudere manualmente in seguito.
            </p>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                Chiusura Automatica (opzionale)
              </label>
              <input
                type="datetime-local"
                value={openClosesAt}
                onChange={(e) => setOpenClosesAt(e.target.value)}
                style={{
                  width: '100%',
                  backgroundColor: 'rgba(15, 23, 42, 0.8)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px' }}>
              <button
                type="button"
                onClick={() => setShowOpenModal(false)}
                style={{
                  backgroundColor: 'transparent',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '8px 16px',
                  color: 'var(--text-muted)',
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                }}
              >
                Annulla
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={handleOpenPoll}
                style={{
                  backgroundColor: '#10b981',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '8px 18px',
                  color: '#ffffff',
                  fontWeight: 700,
                  fontSize: '0.85rem',
                  cursor: actionLoading ? 'not-allowed' : 'pointer',
                }}
              >
                {actionLoading ? 'Apertura in corso...' : 'Conferma e Apri'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODALE: Annuncio Vincitori */}
      {showAnnounceModal && detail && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
        }}>
          <div
            ref={announceModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="announce-poll-modal-title"
            tabIndex={-1}
            className="admin-voting-dialog"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              maxWidth: '480px',
              width: '100%',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
            }}
          >
            <h3 id="announce-poll-modal-title" style={{ fontSize: '1.2rem', fontWeight: 800, color: '#ffffff' }}>Annuncia Vincitore/i</h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              Seleziona il candidato (o i candidati in caso di vittoria a pari merito) da annunciare. L'annuncio sblocca le percentuali e la classifica sul sito pubblico.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {detail.candidates.map((c) => {
                const isSelected = selectedWinnerCandidateIds.includes(c.id);
                return (
                  <label
                    key={c.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      backgroundColor: isSelected ? 'rgba(99, 102, 241, 0.2)' : 'rgba(15, 23, 42, 0.4)',
                      border: `1px solid ${isSelected ? '#818cf8' : 'var(--border-subtle)'}`,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedWinnerCandidateIds([...selectedWinnerCandidateIds, c.id]);
                          } else {
                            setSelectedWinnerCandidateIds(selectedWinnerCandidateIds.filter((id) => id !== c.id));
                          }
                        }}
                      />
                      <span style={{ fontWeight: 600, color: '#ffffff' }}>{c.displayName}</span>
                    </div>
                    <span style={{ fontSize: '0.85rem', color: '#38bdf8', fontWeight: 700 }}>
                      {c.voteCount} voti
                    </span>
                  </label>
                );
              })}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px' }}>
              <button
                type="button"
                onClick={() => setShowAnnounceModal(false)}
                style={{
                  backgroundColor: 'transparent',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '8px 16px',
                  color: 'var(--text-muted)',
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                }}
              >
                Annulla
              </button>
              <button
                type="button"
                disabled={actionLoading || selectedWinnerCandidateIds.length === 0}
                onClick={handleAnnounceWinners}
                style={{
                  backgroundColor: '#6366f1',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '8px 18px',
                  color: '#ffffff',
                  fontWeight: 700,
                  fontSize: '0.85rem',
                  cursor: actionLoading || selectedWinnerCandidateIds.length === 0 ? 'not-allowed' : 'pointer',
                }}
              >
                {actionLoading ? 'Annuncio in corso...' : 'Pubblica Annuncio'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODALE: Annulla Poll */}
      {showCancelModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '16px',
        }}>
          <div
            ref={cancelModalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-poll-modal-title"
            tabIndex={-1}
            className="admin-voting-dialog"
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              border: '1px solid var(--border-subtle)',
              maxWidth: '440px',
              width: '100%',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
            }}
          >
            <h3 id="cancel-poll-modal-title" style={{ fontSize: '1.2rem', fontWeight: 800, color: '#f87171' }}>Annulla Votazione</h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              L'annullamento è definitivo. Il sondaggio non sarà più visibile al pubblico e nessun voto potrà essere espresso.
            </p>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>
                Motivo (opzionale)
              </label>
              <input
                type="text"
                placeholder="Es. Partita rinviata o errore configurazione"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                style={{
                  width: '100%',
                  backgroundColor: 'rgba(15, 23, 42, 0.8)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px' }}>
              <button
                type="button"
                onClick={() => setShowCancelModal(false)}
                style={{
                  backgroundColor: 'transparent',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '8px 16px',
                  color: 'var(--text-muted)',
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                }}
              >
                Indietro
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={handleCancelPoll}
                style={{
                  backgroundColor: '#ef4444',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '8px 18px',
                  color: '#ffffff',
                  fontWeight: 700,
                  fontSize: '0.85rem',
                  cursor: actionLoading ? 'not-allowed' : 'pointer',
                }}
              >
                {actionLoading ? 'Annullamento...' : 'Conferma Annullamento'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
