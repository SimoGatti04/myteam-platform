import React, { useEffect, useState } from 'react';
import { useApp } from '../context/AppContext';
import { apiService } from '../services/api';
import { getPublicStats, PublicStatsApiError, type PublicStatsResponse, type PublicPlayerStats } from '../services/publicStatsApi';
import type { PlayerStats } from '../types/domain';
import { Award, BarChart2, ChevronLeft, RefreshCw, Trophy } from 'lucide-react';
import '../styles/statistiche.css';

const cardStyle: React.CSSProperties = { background: 'var(--bg-card)', border: '1px solid var(--border-subtle)', borderRadius: 14, padding: 20 };
const formatNumber = (value: number) => new Intl.NumberFormat('it-IT').format(value);

export const StatisticheView: React.FC = () => {
  const { selectedPlayerId, setSelectedPlayerId, isDemoData } = useApp();
  const [includeFriendlies, setIncludeFriendlies] = useState(false);
  const [stats, setStats] = useState<PublicStatsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [error, setError] = useState<PublicStatsApiError | null>(null);
  const [demoPlayers, setDemoPlayers] = useState<PlayerStats[]>([]);
  const [demoTeam, setDemoTeam] = useState<ReturnType<typeof apiService.getDemoTeamStats> | null>(null);

  useEffect(() => {
    let active = true;
    if (isDemoData) {
      setStats(null);
      setError(null);
      setDemoTeam(apiService.getDemoTeamStats(!includeFriendlies));
      setDemoPlayers(apiService.getDemoPlayerStats());
      return () => { active = false; };
    }
    // Clear demo and stale real data immediately when entering real mode or changing filters.
    setStats(null);
    setDemoTeam(null);
    setDemoPlayers([]);
    setLoading(true);
    setError(null);
    getPublicStats({ includeFriendlies }).then((data) => {
      if (active) setStats(data);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof PublicStatsApiError ? reason : new PublicStatsApiError(0));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [includeFriendlies, isDemoData, retryKey]);

  if (isDemoData) {
    const player = selectedPlayerId ? demoPlayers.find((item) => item.id === selectedPlayerId) : null;
    if (player) return <main className="stats-page"><button className="stats-back" onClick={() => setSelectedPlayerId(null)}><ChevronLeft size={18} /> Torna alle statistiche demo</button><section style={cardStyle}><h1>{player.displayName}</h1><p>Statistiche dimostrative</p><StatsGrid items={[["Presenze registrate", player.appearances], ["Gol", player.goals], ["Premi Uomo partita", player.potmCount]]} /></section></main>;
    if (!demoTeam) return <main className="stats-page" aria-busy="true">Caricamento demo…</main>;
    return <main className="stats-page"><header><div><p className="stats-eyebrow">Modalità demo</p><h1>Statistiche</h1><p>Dati dimostrativi, separati dai dati pubblici reali.</p></div><label className="stats-toggle"><input type="checkbox" checked={includeFriendlies} onChange={(event) => setIncludeFriendlies(event.target.checked)} /> Includi amichevoli</label></header><section style={cardStyle}><h2>Squadra</h2><StatsGrid items={[["Partite", demoTeam.played], ["Vittorie", demoTeam.won], ["Pareggi", demoTeam.drawn], ["Sconfitte", demoTeam.lost], ["Gol fatti", demoTeam.goalsFor], ["Gol subiti", demoTeam.goalsAgainst]]} /></section><h2>Giocatori</h2><PlayerList players={demoPlayers.map((player) => ({ playerId: player.id, playerName: player.displayName, recordedAppearances: player.appearances, goals: player.goals, yellowCards: 0, redCards: 0, awards: { potm: player.potmCount, playerOfMonth: 0, total: player.potmCount } }))} onSelect={setSelectedPlayerId} /></main>;
  }

  const allPublicPlayers = stats ? [...stats.players, ...stats.leaderboards.topScorers, ...stats.leaderboards.topRecordedAppearances, ...stats.leaderboards.topAwards] : [];
  const selectedPlayer = selectedPlayerId ? allPublicPlayers.find((player) => player.playerId === selectedPlayerId) : undefined;
  if (selectedPlayer) return <main className="stats-page"><button className="stats-back" onClick={() => setSelectedPlayerId(null)}><ChevronLeft size={18} /> Torna alle statistiche</button><section style={cardStyle}><p className="stats-eyebrow">Statistiche pubbliche</p><h1>{selectedPlayer.playerName || 'Giocatore'}</h1><p>Presenze registrate, non necessariamente presenze complete della stagione.</p><StatsGrid items={[["Presenze registrate", selectedPlayer.recordedAppearances], ["Gol", selectedPlayer.goals], ["Ammonizioni", selectedPlayer.yellowCards], ["Espulsioni", selectedPlayer.redCards], ["Premi", selectedPlayer.awards.total]]} /></section></main>;

  return <main className="stats-page">
    <header className="stats-header"><div><p className="stats-eyebrow">Dati pubblicati della squadra</p><h1>Statistiche</h1><p>Numeri basati su partite completate e risultati pubblicati.</p></div><label className="stats-toggle"><input type="checkbox" checked={includeFriendlies} onChange={(event) => setIncludeFriendlies(event.target.checked)} /> Includi amichevoli</label></header>
    {loading && <p className="stats-state" role="status" aria-live="polite">Caricamento statistiche…</p>}
    {error && <section className="stats-state" role="alert"><strong>{error.status === 404 ? 'Statistiche non disponibili' : 'Si è verificato un problema'}</strong><p>{error.message}</p><button className="stats-retry" onClick={() => setRetryKey((value) => value + 1)}><RefreshCw size={16} /> Riprova</button></section>}
    {stats && stats.team.recordedMatches === 0 && <section className="stats-state" role="status"><BarChart2 size={28} /><h2>Nessuna statistica pubblicata</h2><p>Non ci sono ancora partite completate con risultati pubblicati per questo filtro.</p></section>}
    {stats && stats.team.recordedMatches > 0 && <>
      <p className="stats-scope">{stats.scope.officialOnly ? 'Solo partite ufficiali' : 'Partite ufficiali e amichevoli'} · Partite completate</p>
      <section style={cardStyle} aria-labelledby="team-stats-title"><h2 id="team-stats-title">Riepilogo squadra</h2><StatsGrid items={[["Partite registrate", stats.team.recordedMatches], ["Vittorie", stats.team.wins], ["Pareggi", stats.team.draws], ["Sconfitte", stats.team.losses], ["Gol fatti", stats.team.goalsFor], ["Gol subiti", stats.team.goalsAgainst], ["Differenza reti", stats.team.goalDifference], ["Percentuale vittorie", `${formatNumber(stats.team.winRatePercentage)}%`]]} />{stats.team.streak.length > 0 && <p className="stats-streak">Forma recente: <strong>{stats.team.streak.join(' · ')}</strong> <span>(V / P / S)</span></p>}</section>
      <section className="stats-section"><h2>Classifiche giocatori</h2><div className="stats-leaderboards"><Leaderboard title="Marcatori" icon={<Trophy size={18} />} players={stats.leaderboards.topScorers} metric="goals" metricLabel="gol" onSelect={setSelectedPlayerId} /><Leaderboard title="Presenze registrate" icon={<BarChart2 size={18} />} players={stats.leaderboards.topRecordedAppearances} metric="recordedAppearances" metricLabel="presenze" onSelect={setSelectedPlayerId} /><Leaderboard title="Premi" icon={<Award size={18} />} players={stats.leaderboards.topAwards} metric="awards.total" metricLabel="premi" onSelect={setSelectedPlayerId} /></div></section>
      <section className="stats-section"><h2>Giocatori</h2><p className="stats-note">Le presenze mostrate sono quelle registrate nel sistema; potrebbero non coprire l’intera stagione.</p><PlayerList players={stats.players} onSelect={setSelectedPlayerId} /></section>
    </>}
  </main>;
};

function StatsGrid({ items }: { items: [string, string | number][] }) {
  return <div className="stats-grid">{items.map(([label, value]) => <div className="stats-metric" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>;
}

function PlayerList({ players, onSelect }: { players: PublicPlayerStats[]; onSelect: (id: string) => void }) {
  if (!players.length) return <p className="stats-empty">Nessun dato giocatore disponibile.</p>;
  return <div className="stats-player-list">{players.map((player) => <button key={player.playerId} className="stats-player" onClick={() => onSelect(player.playerId)}><span>{player.playerName || 'Giocatore'}</span><span>{formatNumber(player.recordedAppearances)} presenze registrate · {formatNumber(player.goals)} gol</span></button>)}</div>;
}

function Leaderboard({ title, icon, players, metric, metricLabel, onSelect }: { title: string; icon: React.ReactNode; players: PublicPlayerStats[]; metric: 'goals' | 'recordedAppearances' | 'awards.total'; metricLabel: string; onSelect: (id: string) => void }) {
  return <section className="stats-board" style={cardStyle}><h3>{icon}{title}</h3>{players.length ? <ol>{players.map((player) => <li key={player.playerId}><button onClick={() => onSelect(player.playerId)}>{player.playerName || 'Giocatore'}</button><strong>{metric === 'awards.total' ? player.awards.total : player[metric]} <small>{metricLabel}</small></strong></li>)}</ol> : <p className="stats-empty">Nessun dato.</p>}</section>;
}
