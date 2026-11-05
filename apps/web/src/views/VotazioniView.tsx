import React, { useState, useEffect } from 'react';
import { getTeamDisplayName } from '../utils/branding';
import { useApp } from '../context/AppContext';
import { apiService } from '../services/api';
import type {
  PublicPollSummaryDto,
  PublicPollDto,
  PublicMatchDto,
  PublicMatchScoreboardDto,
} from '@myteam/contracts';
import {
  Vote,
  Award,
  Trophy,
  CheckCircle2,
  Calendar,
  Shield,
  Info,
  Clock,
  Sparkles,
  ArrowRight,
  RefreshCw,
  AlertCircle,
  User,
  Check,
  ChevronRight,
} from 'lucide-react';

export const VotazioniView: React.FC = () => {
  const { dataMode, isDemoData, publicTeam } = useApp();

  // Stato Dati Reali
  const [polls, setPolls] = useState<PublicPollSummaryDto[]>([]);
  const [selectedPollId, setSelectedPollId] = useState<string | null>(null);
  const [pollDetail, setPollDetail] = useState<PublicPollDto | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Form Voto
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [voterName, setVoterName] = useState('');
  const [submittingVote, setSubmittingVote] = useState(false);

  // Statistiche Contestuali Partita (per POTM)
  const [matchScoreboard, setMatchScoreboard] = useState<PublicMatchScoreboardDto | null>(null);
  const [loadingScoreboard, setLoadingScoreboard] = useState(false);

  // Stato Demo (preservato per preview demo locale)
  const [demoSelectedCandidate, setDemoSelectedCandidate] = useState<string | null>(null);
  const [demoVoteSuccess, setDemoVoteSuccess] = useState<boolean>(false);

  const demoCandidates = [
    { id: 'c1', name: 'Davide Moretti', number: 9, description: '1 Gol al 14° minuto' },
    { id: 'c2', name: 'Simone Gatti', number: 10, description: '1 Gol al 52° minuto, 2 assist vincenti' },
    { id: 'c3', name: 'Federico De Luca', number: 11, description: 'Gol decisivo al 86° minuto' },
    { id: 'c4', name: 'Marco Villa', number: 1, description: 'Portiere • 3 parate decisive nel secondo tempo' },
  ];

  // Caricamento elenco sondaggi in modalità reale
  useEffect(() => {
    if (!isDemoData) {
      loadPublicPolls();
    }
  }, [isDemoData]);

  // Caricamento dettaglio sondaggio selezionato
  useEffect(() => {
    if (!isDemoData && selectedPollId) {
      loadPollDetail(selectedPollId);
    } else {
      setPollDetail(null);
      setSelectedCandidateId(null);
      setVoterName('');
      setMatchScoreboard(null);
    }
  }, [selectedPollId, isDemoData]);

  const publicErrorMessage = (status: number, message: string): string => {
    if (status === 0) {
      return 'Non riusciamo a contattare il servizio in questo momento. Controlla la connessione e riprova.';
    }
    if (status >= 500) {
      return 'Il servizio non è disponibile in questo momento. Riprova tra poco.';
    }
    return message
      .replace(/\s*\([a-z0-9_]+\)\s*$/gi, '.')
      .replace(/\s*\([a-z0-9_]+\)/gi, '')
      .replace(/Errore HTTP \d+/gi, 'Errore di comunicazione');
  };

  const loadPublicPolls = async () => {
    setLoadingList(true);
    setListError(null);
    const res = await apiService.getPublicPolls();
    if (res.success) {
      setPolls(res.data);
      setSelectedPollId((current) => {
        if (current && res.data.some((poll) => poll.id === current)) return current;
        const openPoll = res.data.find((poll) => poll.status === 'open');
        return openPoll?.id ?? res.data[0]?.id ?? null;
      });
    } else {
      setPolls([]);
      setSelectedPollId(null);
      setListError(publicErrorMessage(res.status, res.message));
    }
    setLoadingList(false);
  };

  const loadPollDetail = async (id: string) => {
    setLoadingDetail(true);
    setDetailError(null);
    setErrorMsg(null);
    setSuccessMsg(null);
    setSelectedCandidateId(null);
    const res = await apiService.getPublicPoll(id);
    if (res.success) {
      setPollDetail(res.data);
      // Se è POTM e ha matchId, carichiamo le statistiche contestuali della gara
      if (res.data.kind === 'potm' && res.data.matchId) {
        loadMatchStats(res.data.matchId);
      } else {
        setMatchScoreboard(null);
      }
    } else {
      setPollDetail(null);
      setDetailError(publicErrorMessage(res.status, res.message));
    }
    setLoadingDetail(false);
  };

  const loadMatchStats = async (matchId: string) => {
    setLoadingScoreboard(true);
    const res = await apiService.getPublicMatchScoreboard(matchId);
    if (res.success) {
      setMatchScoreboard(res.data);
    } else {
      setMatchScoreboard(null);
    }
    setLoadingScoreboard(false);
  };

  const handleCastVote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pollDetail || !selectedCandidateId) return;

    if (pollDetail.voteMode === 'named' && !voterName.trim()) {
      setErrorMsg('Inserisci il tuo nome per confermare il voto.');
      return;
    }

    setSubmittingVote(true);
    setErrorMsg(null);
    const res = await apiService.castVote(pollDetail.id, {
      candidateId: selectedCandidateId,
      voterName: pollDetail.voteMode === 'named' ? voterName.trim() : undefined,
    });

    if (res.success) {
      setSuccessMsg('Il tuo voto è stato registrato con successo! Grazie per aver partecipato.');
      setSelectedCandidateId(null);
    } else {
      setErrorMsg(publicErrorMessage(res.status, res.message));
    }
    setSubmittingVote(false);
  };

  // -----------------------------------------------------------------
  // 1. MODALITÀ DEMO
  // -----------------------------------------------------------------
  if (isDemoData) {
    return (
      <div style={{ maxWidth: '800px', margin: '0 auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <h2 style={{ fontSize: '1.5rem', fontWeight: 800, color: '#ffffff' }}>
              Vota il Migliore in Campo
            </h2>
            <span style={{
              fontSize: '0.7rem',
              fontWeight: 700,
              textTransform: 'uppercase',
              padding: '2px 8px',
              borderRadius: '6px',
              backgroundColor: 'rgba(16, 185, 129, 0.1)',
              color: '#34d399',
              border: '1px solid rgba(16, 185, 129, 0.2)',
            }}>
              Votazione Aperta
            </span>
          </div>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
            Partita: {getTeamDisplayName(publicTeam?.name, isDemoData)} vs ASD Rivali FC • Termina tra 2 ore
          </p>
        </div>

        {demoVoteSuccess ? (
          <div style={{
            backgroundColor: 'rgba(16, 185, 129, 0.1)',
            border: '1px solid rgba(16, 185, 129, 0.2)',
            borderRadius: '16px',
            padding: '32px 24px',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '12px',
          }}>
            <CheckCircle2 size={40} color="#34d399" />
            <h3 style={{ fontSize: '1.2rem', fontWeight: 700, color: '#ffffff' }}>
              Voto Registrato con Successo!
            </h3>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', maxWidth: '400px' }}>
              Grazie per aver votato. I risultati ufficiali saranno annunciati al termine della votazione.
            </p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {demoCandidates.map((c) => {
              const isSelected = demoSelectedCandidate === c.id;
              return (
                <div
                  key={c.id}
                  onClick={() => setDemoSelectedCandidate(c.id)}
                  style={{
                    backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-card)',
                    border: `1px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                    borderRadius: '12px',
                    padding: '16px',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                    <div style={{
                      width: '36px',
                      height: '36px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(15, 23, 42, 0.6)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontWeight: 700,
                      color: 'var(--brand-primary)',
                      border: '1px solid var(--border-subtle)',
                    }}>
                      #{c.number}
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, color: '#ffffff', fontSize: '0.95rem' }}>
                        {c.name}
                      </div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                        {c.description}
                      </div>
                    </div>
                  </div>

                  <div style={{
                    width: '20px',
                    height: '20px',
                    borderRadius: '50%',
                    border: `2px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                    backgroundColor: isSelected ? 'var(--brand-primary)' : 'transparent',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                    {isSelected && <Check size={12} color="#0f172a" strokeWidth={3} />}
                  </div>
                </div>
              );
            })}

            <button
              onClick={() => {
                if (demoSelectedCandidate) setDemoVoteSuccess(true);
              }}
              disabled={!demoSelectedCandidate}
              style={{
                marginTop: '12px',
                backgroundColor: demoSelectedCandidate ? 'var(--brand-primary)' : 'rgba(59, 130, 246, 0.3)',
                color: demoSelectedCandidate ? '#0f172a' : 'rgba(255, 255, 255, 0.4)',
                fontWeight: 700,
                fontSize: '0.95rem',
                padding: '14px',
                borderRadius: '12px',
                border: 'none',
                cursor: demoSelectedCandidate ? 'pointer' : 'not-allowed',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              <Vote size={18} />
              Invia Voto
            </button>
          </div>
        )}
      </div>
    );
  }

  // -----------------------------------------------------------------
  // 2. MODALITÀ REALE (Dati verificati dalle API del Core)
  // -----------------------------------------------------------------



  // Stato di caricamento dell'elenco (distinto dallo stato vuoto)
  if (loadingList) {
    return (
      <div style={{ maxWidth: '800px', margin: '40px auto', padding: '16px' }}>
        <div
          role="status"
          aria-live="polite"
          style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '16px',
            border: '1px solid var(--border-subtle)',
            padding: '40px 24px',
            textAlign: 'center',
            color: 'var(--text-muted)',
          }}
        >
          <RefreshCw size={28} style={{ animation: 'spin 1s linear infinite' }} />
          <div style={{ marginTop: '10px', fontSize: '0.9rem' }}>Caricamento votazioni...</div>
        </div>
      </div>
    );
  }

  // Errore di rete o del servizio: non deve mai sembrare "nessuna votazione"
  if (listError) {
    return (
      <div style={{ maxWidth: '800px', margin: '40px auto', padding: '16px' }}>
        <div
          role="alert"
          style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '16px',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            padding: '32px 24px',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <AlertCircle size={32} color="#f87171" />
          <h2 style={{ fontSize: '1.25rem', fontWeight: 800, color: '#ffffff' }}>
            Impossibile caricare le votazioni
          </h2>
          <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', maxWidth: '520px', lineHeight: 1.5 }}>
            {listError}
          </p>
          <button
            type="button"
            onClick={() => void loadPublicPolls()}
            style={{
              marginTop: '4px',
              backgroundColor: 'var(--brand-primary)',
              color: '#0f172a',
              border: 'none',
              borderRadius: '10px',
              padding: '10px 18px',
              fontWeight: 700,
              fontSize: '0.9rem',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <RefreshCw size={16} /> Riprova
          </button>
        </div>
      </div>
    );
  }

  // Nessuna votazione attiva/annunciata nel database
  if (polls.length === 0) {
    return (
      <div style={{ maxWidth: '800px', margin: '40px auto', padding: '16px' }}>
        <div style={{
          backgroundColor: 'var(--bg-card)',
          borderRadius: '16px',
          border: '1px solid var(--border-subtle)',
          padding: '40px 24px',
          textAlign: 'center',
          boxShadow: '0 8px 30px rgba(0, 0, 0, 0.3)',
        }}>
          <div style={{
            width: '64px',
            height: '64px',
            borderRadius: '20px',
            backgroundColor: 'rgba(59, 130, 246, 0.1)',
            border: '1px solid rgba(59, 130, 246, 0.2)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 16px auto',
            color: 'var(--brand-secondary)',
          }}>
            <Vote size={32} />
          </div>

          <h2 style={{ fontSize: '1.4rem', fontWeight: 800, color: '#ffffff', marginBottom: '8px' }}>
            Nessuna votazione attiva
          </h2>

          <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', maxWidth: '580px', margin: '0 auto', lineHeight: '1.5' }}>
            Le votazioni per il migliore in campo (Player of the Match) e i sondaggi ufficiali saranno aperti al termine delle prossime gare ufficiali.
          </p>
        </div>
      </div>
    );
  }

  // Se ci sono sondaggi reali disponibili
  return (
    <div style={{ maxWidth: '840px', margin: '0 auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* Selettore sondaggi (se ce ne sono più di uno) */}
      {polls.length > 1 && (
        <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
          {polls.map((p) => {
            const isSelected = p.id === selectedPollId;
            return (
              <button
                key={p.id}
                onClick={() => setSelectedPollId(p.id)}
                style={{
                  padding: '8px 14px',
                  borderRadius: '10px',
                  border: `1px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                  backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-card)',
                  color: isSelected ? '#ffffff' : 'var(--text-muted)',
                  fontSize: '0.85rem',
                  fontWeight: isSelected ? 700 : 500,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {p.title}
              </button>
            );
          })}
        </div>
      )}

      {/* Dettaglio sondaggio: caricamento, errore e contenuto sono stati distinti */}
      {loadingDetail ? (
        <div role="status" aria-live="polite" aria-busy="true" style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
          <RefreshCw size={24} style={{ animation: 'spin 1s linear infinite' }} />
          <div style={{ marginTop: '8px', fontSize: '0.85rem' }}>Caricamento sondaggio...</div>
        </div>
      ) : detailError ? (
        <div
          role="alert"
          style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '14px',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            padding: '28px 20px',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <AlertCircle size={28} color="#f87171" />
          <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#ffffff' }}>
            Impossibile caricare questa votazione
          </h3>
          <p style={{ fontSize: '0.88rem', color: 'var(--text-muted)', maxWidth: '460px' }}>{detailError}</p>
          {selectedPollId && (
            <button
              type="button"
              onClick={() => void loadPollDetail(selectedPollId)}
              style={{
                backgroundColor: 'var(--brand-primary)',
                color: '#0f172a',
                border: 'none',
                borderRadius: '10px',
                padding: '10px 18px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <RefreshCw size={16} /> Riprova
            </button>
          )}
        </div>
      ) : !pollDetail ? (
        <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)' }}>
          Seleziona una votazione per vedere i dettagli.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Header Votazione */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '8px' }}>
              <h2 style={{ fontSize: '1.5rem', fontWeight: 800, color: '#ffffff', overflowWrap: 'anywhere' }}>
                {pollDetail.title}
              </h2>

              <span style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                textTransform: 'uppercase',
                padding: '3px 8px',
                borderRadius: '6px',
                backgroundColor:
                  pollDetail.status === 'open' ? 'rgba(16, 185, 129, 0.1)' :
                  pollDetail.status === 'announced' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(234, 179, 8, 0.1)',
                color:
                  pollDetail.status === 'open' ? '#34d399' :
                  pollDetail.status === 'announced' ? '#60a5fa' : '#fbbf24',
                border: '1px solid currentColor',
              }}>
                {pollDetail.status === 'open' ? 'Votazione Aperta' :
                 pollDetail.status === 'announced' ? 'Vincitori Annunciati' : 'Votazione Conclusa'}
              </span>
            </div>

            {pollDetail.description && (
              <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', lineHeight: '1.5' }}>
                {pollDetail.description}
              </p>
            )}

            {pollDetail.closesAt && pollDetail.status === 'open' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '8px' }}>
                <Clock size={14} />
                <span>Chiusura: {new Date(pollDetail.closesAt).toLocaleString()}</span>
              </div>
            )}
          </div>

          {/* Feedback Messaggi */}
          {errorMsg && (
            <div role="alert" style={{
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              borderRadius: '12px',
              padding: '14px 16px',
              color: '#f87171',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
            }}>
              <AlertCircle size={18} />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div role="status" aria-live="polite" style={{
              backgroundColor: 'rgba(16, 185, 129, 0.1)',
              border: '1px solid rgba(16, 185, 129, 0.3)',
              borderRadius: '12px',
              padding: '14px 16px',
              color: '#34d399',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
            }}>
              <CheckCircle2 size={18} />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Sezione Votazione Aperta (Form di Voto) */}
          {pollDetail.status === 'open' && !successMsg && (
            <form noValidate onSubmit={handleCastVote} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <fieldset style={{ border: 0, padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }}>
                <legend style={{ fontSize: '0.9rem', fontWeight: 700, color: '#ffffff', marginBottom: '4px' }}>
                  Scegli il tuo candidato
                </legend>
                {pollDetail.candidates.map((c) => {
                  const isSelected = selectedCandidateId === c.id;

                  // Calcolo statistiche contestuali della partita per il giocatore (se disponibili)
                  let statSummary = '';
                  if (matchScoreboard) {
                    const playerGoals = matchScoreboard.events.filter(
                      (e) => e.kind === 'goal' && e.side === 'team' && e.player?.id === c.playerId
                    ).length;
                    const playerAssists = matchScoreboard.events.filter(
                      (e) => e.assist?.id === c.playerId
                    ).length;
                    const playerYellow = matchScoreboard.events.some(
                      (e) => e.kind === 'yellow_card' && e.side === 'team' && e.player?.id === c.playerId
                    );
                    const playerRed = matchScoreboard.events.some(
                      (e) => e.kind === 'red_card' && e.side === 'team' && e.player?.id === c.playerId
                    );

                    const parts = [];
                    if (playerGoals > 0) parts.push(`${playerGoals} gol`);
                    if (playerAssists > 0) parts.push(`${playerAssists} assist`);
                    if (playerYellow) parts.push('Cartellino giallo');
                    if (playerRed) parts.push('Espulso');

                    if (parts.length > 0) {
                      statSummary = parts.join(' • ');
                    }
                  }

                  return (
                    <label
                      key={c.id}
                      style={{
                        backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-card)',
                        border: `1px solid ${isSelected ? 'var(--brand-primary)' : 'var(--border-subtle)'}`,
                        borderRadius: '12px',
                        padding: '14px 16px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '12px',
                        transition: 'all 0.15s ease',
                        minWidth: 0,
                      }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                        <span style={{
                          width: '36px',
                          height: '36px',
                          borderRadius: '8px',
                          backgroundColor: 'rgba(15, 23, 42, 0.6)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--brand-primary)',
                          border: '1px solid var(--border-subtle)',
                          flexShrink: 0,
                        }}>
                          <User size={18} />
                        </span>

                        <span style={{ minWidth: 0 }}>
                          <span style={{ display: 'block', fontWeight: 700, color: '#ffffff', fontSize: '0.95rem', overflowWrap: 'anywhere' }}>
                            {c.displayName}
                          </span>
                          {statSummary && (
                            <span style={{ display: 'block', fontSize: '0.8rem', color: 'var(--brand-secondary)', marginTop: '2px', overflowWrap: 'anywhere' }}>
                              {statSummary}
                            </span>
                          )}
                        </span>
                      </span>

                      <input
                        type="radio"
                        name={`candidate-${pollDetail.id}`}
                        value={c.id}
                        checked={isSelected}
                        onChange={() => setSelectedCandidateId(c.id)}
                        aria-label={`Vota ${c.displayName}`}
                        style={{
                          width: '20px',
                          height: '20px',
                          flexShrink: 0,
                          accentColor: 'var(--brand-primary)',
                          cursor: 'pointer',
                        }}
                      />
                    </label>
                  );
                })}
              </fieldset>

              {/* Sezione nome votante e privacy (solo se voteMode = named) */}
              {pollDetail.voteMode === 'named' && (
                <div style={{
                  backgroundColor: 'var(--bg-card)',
                  borderRadius: '12px',
                  border: '1px solid var(--border-subtle)',
                  padding: '16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}>
                  <label htmlFor="voter-name" style={{ fontSize: '0.85rem', fontWeight: 600, color: '#ffffff' }}>
                    Nome e Cognome *
                  </label>
                  <input
                    id="voter-name"
                    name="voterName"
                    type="text"
                    required
                    autoComplete="name"
                    aria-required="true"
                    aria-describedby="voter-name-privacy"
                    placeholder="Il tuo nome per la registrazione del voto"
                    value={voterName}
                    onChange={(e) => setVoterName(e.target.value)}
                    style={{
                      width: '100%',
                      backgroundColor: 'rgba(15, 23, 42, 0.8)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: '8px',
                      padding: '10px 14px',
                      color: '#ffffff',
                      fontSize: '0.9rem',
                    }}
                  />
                  <div id="voter-name-privacy" style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>
                      Informativa privacy: il tuo nome e la tua preferenza sono visibili esclusivamente all'amministratore della squadra e non saranno mai pubblicati sul sito.
                    </span>
                  </div>
                </div>
              )}

              {/* Pulsante Invia Voto */}
              <button
                type="submit"
                disabled={submittingVote || !selectedCandidateId}
                style={{
                  marginTop: '8px',
                  backgroundColor: selectedCandidateId ? 'var(--brand-primary)' : 'rgba(59, 130, 246, 0.3)',
                  color: selectedCandidateId ? '#0f172a' : 'rgba(255, 255, 255, 0.4)',
                  fontWeight: 700,
                  fontSize: '0.95rem',
                  padding: '14px',
                  borderRadius: '12px',
                  border: 'none',
                  cursor: selectedCandidateId ? 'pointer' : 'not-allowed',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                {submittingVote ? (
                  <>
                    <RefreshCw size={18} style={{ animation: 'spin 1s linear infinite' }} />
                    Registrazione in corso...
                  </>
                ) : (
                  <>
                    <Vote size={18} />
                    Conferma Voto
                  </>
                )}
              </button>
            </form>
          )}

          {/* Sezione Chiusa ma NON ANCORA ANNUNCIATA (Zero leakage di percentuali o voti) */}
          {pollDetail.status === 'closed' && (
            <div style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '14px',
              border: '1px solid var(--border-subtle)',
              padding: '24px',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '10px',
            }}>
              <Clock size={32} color="#fbbf24" />
              <h3 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#ffffff' }}>
                Votazione Chiusa
              </h3>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', maxWidth: '460px' }}>
                Le schede di voto sono state chiuse. I risultati ufficiali e il vincitore saranno resi noti a breve dalla redazione.
              </p>
            </div>
          )}

          {/* Sezione ANNUNCIATA: visual vincitori e percentuali certificate */}
          {pollDetail.status === 'announced' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              {/* Card Vincitori Ufficiali */}
              {pollDetail.winners.length > 0 && (
                <div style={{
                  backgroundColor: 'rgba(99, 102, 241, 0.1)',
                  borderRadius: '16px',
                  border: '1px solid rgba(99, 102, 241, 0.3)',
                  padding: '24px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  textAlign: 'center',
                  gap: '12px',
                }}>
                  <div style={{
                    width: '56px',
                    height: '56px',
                    borderRadius: '50%',
                    backgroundColor: 'rgba(99, 102, 241, 0.2)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                    <Trophy size={30} color="#818cf8" />
                  </div>

                  <div>
                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#818cf8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      {pollDetail.winners.length > 1 ? 'Vincitori Ufficiali (Pari Merito)' : 'Vincitore Ufficiale'}
                    </div>
                    <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#ffffff', marginTop: '4px' }}>
                      {pollDetail.winners.map((w) => w.displayName).join(' • ')}
                    </div>
                  </div>
                </div>
              )}

              {/* Classifica e Percentuali Ufficiali */}
              <div style={{
                backgroundColor: 'var(--bg-card)',
                borderRadius: '16px',
                border: '1px solid var(--border-subtle)',
                padding: '20px',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                  <h3 style={{ fontSize: '1rem', fontWeight: 700, color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    Risultati Ufficiali
                  </h3>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                    {pollDetail.totalVotes} {pollDetail.totalVotes === 1 ? 'voto complessivo' : 'voti complessivi'}
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {pollDetail.results.map((r, idx) => {
                    const isWinner = pollDetail.winners.some((w) => w.id === r.candidateId);
                    const percentage = Math.round(r.share * 100);

                    return (
                      <div key={r.candidateId} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.9rem' }}>
                          <span style={{ fontWeight: isWinner ? 800 : 600, color: isWinner ? '#ffffff' : 'var(--text-muted)' }}>
                            {idx + 1}. {r.displayName} {isWinner && '👑'}
                          </span>
                          <span style={{ fontWeight: 700, color: isWinner ? '#818cf8' : 'var(--text-muted)' }}>
                            {percentage}% ({r.votes} {r.votes === 1 ? 'voto' : 'voti'})
                          </span>
                        </div>

                        {/* Barra di avanzamento */}
                        <div style={{
                          height: '8px',
                          borderRadius: '4px',
                          backgroundColor: 'rgba(15, 23, 42, 0.6)',
                          overflow: 'hidden',
                          border: '1px solid var(--border-subtle)',
                        }}>
                          <div style={{
                            height: '100%',
                            width: `${percentage}%`,
                            backgroundColor: isWinner ? 'var(--brand-primary)' : 'var(--brand-secondary)',
                            borderRadius: '4px',
                            transition: 'width 0.4s ease',
                          }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
