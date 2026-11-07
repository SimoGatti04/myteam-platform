import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, RefreshCw, Save, Search } from 'lucide-react';
import type { MatchLineupDto, PlayerDto, RosterMembershipDto } from '@myteam/contracts';
import { apiService } from '../../services/api';
import { adminLineupsApi } from '../../services/adminLineupsApi';

interface Props {
  matchId: string;
  seasonId: string | null;
  historical: boolean;
}

const SOURCE_LABEL: Record<MatchLineupDto['sourceKind'], string> = {
  admin_entry: 'Inserimento admin',
  admin_correction: 'Correzione admin',
  external_official: 'Fonte ufficiale esterna',
  external_unofficial: 'Fonte esterna non ufficiale',
  ios: 'App iOS',
};

function sameSelection(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().every((id, index) => id === [...b].sort()[index]);
}

function currentRevisionMatches(a: MatchLineupDto | null, b: MatchLineupDto | null): boolean {
  if (a === null || b === null) return a === b;
  return a.revision === b.revision && sameSelection(a.players.map((player) => player.id), b.players.map((player) => player.id));
}

export function MatchLineupEditor({ matchId, seasonId, historical }: Props) {
  const [players, setPlayers] = useState<PlayerDto[]>([]);
  const [lineup, setLineup] = useState<MatchLineupDto | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [rosterReady, setRosterReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setRosterReady(false);
    setError(null);
    setFeedback(null);
    try {
      const [playersResult, lineupResult, membershipsResult] = await Promise.all([
        apiService.getAdminPlayers(),
        adminLineupsApi.get(matchId),
        !historical && seasonId ? apiService.getAdminRosterMemberships({ seasonId }) : Promise.resolve(null),
      ]);
      const failed = [playersResult, lineupResult, membershipsResult].find((result) => result && !result.success);
      if (failed && !failed.success) throw Object.assign(new Error(failed.message), { status: failed.status });
      const allPlayers = (playersResult as Extract<typeof playersResult, { success: true }>).data;
      const saved = (lineupResult as Extract<typeof lineupResult, { success: true }>).data;
      const selected = saved?.players.map((player) => player.id) ?? [];
      let selectable = historical ? allPlayers : allPlayers.filter((player) => selected.includes(player.id));
      if (!historical && seasonId && membershipsResult?.success) {
        const today = new Date().toISOString().slice(0, 10);
        const activeIds = new Set(membershipsResult.data
          .filter((membership: RosterMembershipDto) => membership.activeFrom <= today && membership.activeUntil === null)
          .map((membership: RosterMembershipDto) => membership.playerId));
        // Existing selections remain visible even after roster changes.
        selectable = allPlayers.filter((player) => activeIds.has(player.id) || selected.includes(player.id));
      }
      setPlayers(selectable);
      setRosterReady(true);
      setLineup(saved);
      setSelectedIds(selected);
      setReason(saved?.reason ?? '');
      setStale(false);
    } catch (caught) {
      const status = (caught as { status?: number }).status;
      const message = status === 401 ? 'Sessione admin scaduta. Accedi di nuovo e riprova.'
        : status === 403 ? 'Non hai i permessi admin per modificare la distinta.'
          : status === 404 ? 'Partita o stagione non trovata. Verifica i dati e riprova.'
            : (caught as Error).message || 'Errore di rete. Verifica la connessione e riprova.';
      setError(message);
    } finally {
      setLoading(false);
    }
  }, [historical, matchId, seasonId]);

  useEffect(() => { void load(); }, [load]);

  const playerById = useMemo(() => new Map(players.map((player) => [player.id, player])), [players]);

  const togglePlayer = (id: string) => {
    setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
    setFeedback(null);
  };



  const save = async () => {
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      // Client preflight improves UX; expectedRevision is enforced atomically by the API.
      const latest = await adminLineupsApi.get(matchId);
      if (!latest.success) throw Object.assign(new Error(latest.message), { status: latest.status });
      if (!currentRevisionMatches(lineup, latest.data)) {
        setLineup(latest.data);
        setStale(true);
        setError('La distinta è cambiata sul server dall’ultimo caricamento. Il salvataggio è stato bloccato per non sovrascrivere modifiche altrui. Ricarica la versione server e riprova.');
        return;
      }
      if (selectedIds.length === 0) {
        setError('Seleziona almeno un giocatore: il servizio non consente una distinta vuota.');
        return;
      }
      const saved = await adminLineupsApi.replace(matchId, {
        expectedRevision: lineup?.revision ?? 0,
        playerIds: selectedIds,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (!saved.success) throw Object.assign(new Error(saved.message), { status: saved.status });
      setLineup(saved.data);
      setSelectedIds(saved.data.players.map((player) => player.id));
      setReason(saved.data.reason ?? '');
      setStale(false);
      setFeedback(`Distinta salvata · revisione ${saved.data.revision}.`);
    } catch (caught) {
      const status = (caught as { status?: number }).status;
      setError(status === 401 ? 'Sessione admin scaduta. Accedi di nuovo e riprova.'
        : status === 403 ? 'Non hai i permessi admin per salvare la distinta.'
          : status === 404 ? 'Partita o stagione non trovata. Il salvataggio non è stato eseguito.'
            : status === 409 ? 'Conflitto rilevato dal server. Ricarica la distinta prima di riprovare.'
              : (caught as Error).message || 'Salvataggio non riuscito. Riprova.');
      if (status === 409) setStale(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="w4-report-card w5-lineup" aria-labelledby="w5-lineup-heading">
      <div className="w4-report-card__heading">
        <h3 id="w5-lineup-heading">Distinta partita</h3>
        <span className="w4-report-card__hint">Selezione convocati, non presenze in campo</span>
      </div>
      <p className="w5-lineup__notice">
        La distinta è una convocazione: non prova l’ingresso in campo e non crea presenze, eventi o minuti statistici. La selezione non viene precompilata dal roster.
      </p>
      {loading ? <p role="status">Caricamento distinta e roster…</p> : error && !rosterReady ? (
        <div role="alert" className="w4-state w4-state--error">
          <p>{error}</p><button type="button" className="w4-text-button" onClick={() => void load()}><RefreshCw size={14} /> Riprova</button>
        </div>
      ) : (
        <>
          {error && <p className="w5-lineup__error" role="alert"><AlertCircle size={15} /> {error}</p>}
          {!historical && !seasonId && <p role="status">Partita senza stagione associata: non è possibile applicare i suggerimenti del roster.</p>}
          {historical && <p role="status">Partita storica: puoi selezionare qualsiasi giocatore dell’anagrafica, anche tesserato successivamente o non più in rosa.</p>}
          {selectedIds.length > 0 && <fieldset className="w5-lineup__players" disabled={saving || stale}>
            <legend>Giocatori selezionati · {selectedIds.length}</legend>
            {selectedIds.map((id) => {
              const player = players.find((item) => item.id === id);
              const savedPlayer = lineup?.players.find((item) => item.id === id);
              return <label key={id} className="w5-lineup__player">
                <input type="checkbox" checked onChange={() => togglePlayer(id)} />
                <span>{player?.displayName ?? savedPlayer?.displayName ?? id}</span>
              </label>;
            })}
          </fieldset>}
          <label className="w5-lineup__reason">
            <span><Search size={14} /> Cerca giocatori {historical ? 'nell’anagrafica' : 'disponibili'}</span>
            <input className="w4-input" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nome giocatore" />
          </label>
          {(() => {
            const candidates = players.filter((player) => !selectedIds.includes(player.id)
              && player.displayName.toLocaleLowerCase('it').includes(search.trim().toLocaleLowerCase('it')));
            return <fieldset className="w5-lineup__players" disabled={saving || stale}>
              <legend>{historical ? 'Tutti i giocatori' : 'Rosa attiva della stagione'} · {candidates.length} disponibili</legend>
              {candidates.map((player) => <label key={player.id} className="w5-lineup__player">
                <input type="checkbox" checked={false} onChange={() => togglePlayer(player.id)} />
                <span>{player.displayName}</span>
              </label>)}
              {candidates.length === 0 && <p role="status">Nessun giocatore trovato.</p>}
            </fieldset>;
          })()}
          <label className="w5-lineup__reason">
            <span>Motivo (facoltativo)</span>
            <textarea className="w4-input" maxLength={500} rows={2} value={reason} disabled={saving || stale}
              onChange={(event) => { setReason(event.target.value); setFeedback(null); }} />
          </label>
          <div className="w5-lineup__actions">
            {stale && <button type="button" className="w4-text-button" onClick={() => void load()}>Ricarica versione server</button>}
            <button type="button" className="w4-button w4-button--primary" onClick={() => void save()}
              disabled={saving || loading || !rosterReady || (!historical && !seasonId) || selectedIds.length === 0 || stale}>
              {saving ? <RefreshCw size={15} className="w4-spin" /> : <Save size={15} />} Salva distinta
            </button>
          </div>
          {lineup && <div className="w5-lineup__provenance" aria-label="Provenienza distinta">
            <strong>Revisione {lineup.revision}</strong> · {SOURCE_LABEL[lineup.sourceKind]} · {lineup.recordedBy} · {new Date(lineup.createdAt).toLocaleString('it-IT')}
            {lineup.reason && <p>Motivo registrato: {lineup.reason}</p>}
            <p>Giocatori registrati: {lineup.players.map((player) => player.displayName || playerById.get(player.id)?.displayName || player.id).join(', ')}</p>
          </div>}
          {feedback && <p className="w4-inline-ok" role="status"><CheckCircle2 size={14} />{feedback}</p>}
        </>
      )}
    </section>
  );
}
