# Backend Core — capacità ancora da completare (roadmap portabile)

**Revisione 20/11/2026.** Le funzionalità presenti nel checkout non vanno riprogettate da zero; leggere prima [STATUS](STATUS.md) e [API](API.md). Questo file elenca **solo residui implementativi** e le loro dipendenze tecniche, non crea nuove API né tratta requisiti privati di un'installazione. I consumer Web/iOS e l'infrastruttura sono esterni al repository.

| Modulo | Base nel Core | Lavoro residuo concreto |
|---|---|---|
| Contratti e migrazioni | TypeBox, SQL locali 0001–0029, OIDC Admin, service routes | Uniformare schema/eventi a subject ID, minuti nullable e periodi configurabili; nuove migrazioni sequenziali **dopo 0029** senza alterare upgrade applicati; test schema vergine + popolato |
| Season/match W9 | Calendario, played_on, season/competition, audit | Distinguere scheduled date/time/venue ignoti, archiviazione/riapertura esplicita stagione, correzioni storiche con audit/concorrenza |
| Competition W10 | Partecipanti con propria squadra e home/away; gate PG16 mirato PASS riferito | Import iniziale atomico competizione+partecipanti+calendario+binding; verification consumer su API reali |
| Lineups W11 | Membership stagionale, player name edit, `match_lineup_subjects`/extra, lineup revisioning; PG16 **22/22 PASS** mirato riferito | FK canonica subject dagli eventi e intervalli, nessuna associazione per nome; E2E lineup/restart e audit |
| LIVE timing D4 | Un LIVE globale, proof owner, clock server `0027` total/period ms, score esplicito e receipts | Goal+score in transazione, subtype e own goal, lifecycle/auto-close, nuova sessione motivata same match, handoff e offline reconciliation apply, provare device/server |
| Partecipazione D5 | W11 subject e running sport clock sono prerequisiti reali | `match_participation_intervals.entered_at_total_ms/exited_at_total_ms`, starters solo al primo sport start, sostituzioni atomic, manual facts, real minutes/unknown/excluded |
| Standings/stats/D6 | `0028` rules/derived standings + `0029` visibility persisted, Public scoreboard/stats partial | Rank Public no leak hidden input, partial aggregates e categorie lineup/participation/substitutions/media, real player statistics D5 e proof negativa D6 |
| Voting W4 | Anonymous cookies, mixed options, poll lifecycle, retention, manual awards, targeted PG16 **12/12 PASS** riferito | Eligibility/period advice da D5, E2E con consumer reali, non reintrodurre named o ballot admin |
| Provider D7 | CSI mobile guard, registry/adapter contract, discovery stub | Adapter CSI composto, `provider_bindings`/snapshots/links/runs/conflicts, generic D2 API e cutoff UTC, official-only merge, manual/scheduled dedup, tests **offline soltanto** |
| Media | Lavoro isolato da integrare | Evitare collisione migrazione con 0016; verificare storage/D2 e release compatibility |

**Criterio di chiusura:** contratti/route/persistenza/authorization/fence e tests su DB PostgreSQL16 sono necessari, ma il percorso integrato con client autentici è una verifica separata. `pnpm check` e `pnpm test:integration` non sono pienamente PASS nel più recente report per fixture CSI private mancanti: non disattivare test né simulare accesso live per nascondere il limite. Le evidenze devono riportare revisioni, comandi, risultati/skip e failure esatti.

La storia tecnica è in `archive/`, non nell'indice corrente.
