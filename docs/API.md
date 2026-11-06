# API Core C1.2 — contratti preliminari

**Stato:** API v1 iniziale implementata sul branch `codex/core-persistent-flow`; la slice C2 aggiunge risultati e eventi gara sul branch `core/c2-match-results-events`. Tutti gli schemi TypeBox in `packages/contracts/src/platform.ts` sono **preliminari** e soggetti a coordinamento con Web, QA, iOS e Integrations; non sono ancora contratti di prodotto congelati né il completamento dell'MVP. Le liste restituite dalle rotte admin sono array JSON dei DTO di risorsa già definiti, senza involucro di paginazione.

## Letture pubbliche

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/public/team` | Branding pubblicato e stagione corrente |
| `GET /api/v1/public/roster` | Giocatori attivi nella stagione corrente, con numero di maglia |
| `GET /api/v1/public/matches` | Partite pubblicate, separate tra programmate e senza data |
| `GET /api/v1/public/matches/{id}` | Dettaglio limitato alla proiezione `PublicMatchDto` già usata nell'elenco |
| `GET /api/v1/public/matches/{id}/scoreboard` | Risultato e eventi registrati, solo per partita pubblicata, completata e con risultato |

Queste rotte non richiedono token. Una squadra non ancora pubblicata produce `404 public_team_not_found`. Il dettaglio partita produce `404 public_match_not_found` per una partita inesistente o non pubblicata. La proiezione disponibile contiene ID, stagione, avversaria, competizione, ufficialità, data/stato; non contiene risultato o eventi gara.

## Letture amministrative

Tutte le rotte admin, incluse le letture, richiedono `Authorization: Bearer <access_token>` con issuer, firma/JWKS, audience API, scadenza e scope admin validi. `platform:admin` resta una permission proposta da associare alla configurazione Logto reale.

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/admin/team` | Configurazione singleton, inclusa la bozza |
| `GET /api/v1/admin/seasons` | Array di `SeasonDto`, stagioni recenti prima |
| `GET /api/v1/admin/players` | Array di `PlayerDto`, ordinato stabilmente per nome |
| `GET /api/v1/admin/roster-memberships` | Array di `RosterMembershipDto`; filtri opzionali `seasonId` e `playerId` (UUID) combinabili |
| `GET /api/v1/admin/opponents` | Array di `OpponentDto` |
| `GET /api/v1/admin/competitions` | Array di `CompetitionDto` |
| `GET /api/v1/admin/matches` | Array di `MatchDto`, incluse bozze/non pubblicate e tutti gli stati; filtro opzionale `seasonId` (UUID) |
| `GET /api/v1/admin/matches/{id}/result` | `MatchResultDto`; `404 match_result_not_found` se assente |
| `GET /api/v1/admin/matches/{id}/events` | Array di `MatchEventDto`, ordinato per periodo, minuto, creazione e id |

Le query sconosciute o gli UUID non validi sono rifiutati con `400 request_validation_failed`. Le liste non hanno ancora paginazione: sono previste per il primo pannello e dataset iniziali.

## Scritture amministrative

| Metodo e percorso | Operazione |
| --- | --- |
| `PUT /api/v1/admin/team` | Salva branding e stagione corrente |
| `POST /api/v1/admin/team/publish` | Pubblica il branding (nome e stemma obbligatori) |
| `POST /api/v1/admin/seasons` | Crea una stagione |
| `POST /api/v1/admin/players` | Crea un giocatore |
| `POST /api/v1/admin/roster-memberships` | Aggiunge un periodo di appartenenza stagionale |
| `POST /api/v1/admin/roster-memberships/{id}/end` | Registra la fine di un'appartenenza |
| `POST /api/v1/admin/opponents` | Crea un'avversaria |
| `POST /api/v1/admin/competitions` | Crea una competizione |
| `POST /api/v1/admin/matches` | Crea una partita non pubblicata in stato programmato/da programmare |
| `PATCH /api/v1/admin/matches/{id}/schedule` | Riprogramma o aggiorna lo stato, conservando lo storico; rifiuta le partite già completate |
| `POST /api/v1/admin/matches/{id}/publish` | Rende la partita visibile nella proiezione pubblica |
| `PUT /api/v1/admin/matches/{id}/result` | Inserisce o corregge il punteggio e porta la partita a `completed`; operazione idempotente |
| `POST /api/v1/admin/matches/{id}/events` | Registra un gol o cartellino; `201` alla creazione, `200` su retry idempotente identico |

Creazione risorsa risponde `201`; validazione `400`; token mancante/non valido `401`; scope insufficiente `403`; risorsa assente `404`; conflitto dominio `409`. Gli errori hanno forma `{ "error": "code" }`; gli errori interni non restituiscono dettagli del database. Il PATCH calendario/stato risponde `400 completed_match_schedule_is_immutable` se la partita è già `completed` o se la richiesta tenta di impostare tale stato. Il risultato si registra esclusivamente tramite `PUT .../result`, che completa la partita nella stessa transazione e conserva storico/audit.

## Semantica preliminare e limiti

- Configurazione squadra singleton identificata internamente da `1`; pubblicazione idempotente. Una volta pubblicata, nome e stemma non possono essere svuotati senza un flusso esplicito di ritiro della pubblicazione.
- Le appartenenze sono intervalli inclusivi e devono ricadere nelle date inclusive della stagione associata. `activeUntil: null` resta aperto fino al termine della stagione. Sono ammesse appartenenze storiche e rientri con periodi non sovrapposti; il giorno di confine è incluso, quindi un nuovo periodo può iniziare il giorno successivo alla fine del precedente.
- La stagione di una partita è un'attribuzione, non un vincolo rigido sulla data programmata: al momento la API non rifiuta date fuori dall'intervallo stagione, così da non impedire rinvii o competizioni prolungate. È una policy tecnica preliminare, non una decisione di prodotto definitiva; una futura policy di avviso/verifica richiede coordinamento.
- Ogni partita nuova resta non pubblicata e inizia `scheduled` con data oppure `to_be_scheduled` senza data. Le modifiche di calendario/stato conservano lo stesso ID e registrano lo storico.
- La modifica esplicita esistente riguarda configurazione squadra, chiusura delle appartenenze e calendario/stato partita. Non sono introdotte in C1.1 modifiche/eliminazioni generiche per identità giocatore, avversaria o competizione, né correzione dei legami stagione/avversaria/competizione della partita; restano fuori finché non sono definiti i requisiti di audit e riconciliazione.
- Dopo la pubblicazione, le proiezioni pubbliche includono solo squadra e partite pubblicate. La pubblicazione è esplicita; aggiornare il calendario di una partita pubblicata aggiorna la proiezione conservandone lo storico.

## C2 — risultati e eventi gara (slice additive)

Contratto versionato in `packages/contracts/src/platform.ts`; specifica e decisioni in `docs/CORE-C2-MATCH-RESULTS-EVENTS-SLICE.md`.

- `PUT /api/v1/admin/matches/{id}/result` accetta `{ teamScore, opponentScore, reason? }` (interi `0..99`) e risponde con `MatchResultDto`. La scrittura è transazionale: risultato, stato `completed`, `match_schedule_history` e `audit_events`. Una partita `cancelled` produce `409 cancelled_match_result_not_allowed`.
- `POST /api/v1/admin/matches/{id}/events` accetta `{ kind, side, period, minute, playerId?, assistPlayerId?, clientEventId? }`. `kind` è `goal|yellow_card|red_card`; `side` è `team|opponent`; `period` è `1|2`; `minute` è il minuto registrato **dentro il periodo** (`1..120`), non un clock assoluto normalizzato.
- Per eventi `team` il `playerId` è obbligatorio; per eventi `opponent` non è ammesso. L'assist è solo su un gol `team` e deve essere un giocatore diverso dal marcatore.
- `clientEventId` opzionale rende la creazione idempotente per partita: stesso payload → `200` con lo stesso evento; stesso identificativo con payload diverso → `409 idempotency_key_conflict`.
- Ordinamento amministrativo e pubblico: `(period, minute, created_at, id)`. Un evento al `1'` del secondo tempo precede un evento al `20'` del primo tempo.
- La proiezione pubblica è separata: `PublicMatchDto` resta invariato. `GET /api/v1/public/matches/{id}/scoreboard` risponde solo se squadra e partita sono pubblicate, la partita è `completed` e il risultato esiste; altrimenti `404 public_match_scoreboard_not_found`. Non espone `recordedBy`, `sourceKind`, `clientEventId`, audit o stato amministrativo.
- Il punteggio è autorevole e non viene derivato dagli eventi. Gli eventi registrati possono essere parziali: non vengono inventati marcatori, minuti, presenze o statistiche.

Distinte/partecipazione effettiva, correzioni multi-fonte e override, sincronizzazione iOS, statistiche aggregate, votazioni e contenuti restano fuori da questa slice. Cfr. `docs/platform/BACKEND-DATA.md`, `docs/platform/MVP-HANDOFF.md` e `docs/decisions/ios/ADR-0008-platform-sync-and-source-hierarchy.md`.

## Motore votazioni (slice additiva)

Contratto in `packages/contracts/src/platform.ts`; specifica, limiti e coordinamento con le statistiche in `docs/VOTING-ENGINE-FOUNDATION.md`.

### Rotte amministrative (richiedono token admin)

| Metodo e percorso | Corpo | Risultato |
| --- | --- | --- |
| `GET /api/v1/admin/polls` | — | Array di `PollDto`, dal più recente |
| `POST /api/v1/admin/polls` | `PollCreateRequest` | `201` con `AdminPollDto` (`candidates: []`) |
| `GET /api/v1/admin/polls/{id}` | — | `AdminPollDto` con candidati, vincitori e conteggi |
| `PUT /api/v1/admin/polls/{id}/candidates` | `{ playerIds: string[] }` | `AdminPollDto`; sostituzione completa, solo in `draft` |
| `POST /api/v1/admin/polls/{id}/open` | `{ closesAt?: string \| null }` | `AdminPollDto` in `open` |
| `POST /api/v1/admin/polls/{id}/close` | — | `AdminPollDto` in `closed` |
| `POST /api/v1/admin/polls/{id}/announce` | `{ winnerCandidateIds: string[] }` | `AdminPollDto` in `announced` |
| `POST /api/v1/admin/polls/{id}/cancel` | `{ reason?: string \| null }` | `AdminPollDto` in `cancelled` |
| `GET /api/v1/admin/polls/{id}/votes` | — | Array di `AdminPollVoteDto`, incluso `voterName` |

`PollCreateRequest` = `{ kind: 'potm'|'player_of_month'|'generic', title, description?, voteMode?: 'anonymous'|'named' (default `anonymous`), matchId?, periodStart?, periodEnd?, coverImageUrl? }`.

Codici di errore stabili: `poll_title_required`, `poll_potm_requires_match`, `poll_potm_forbids_period`, `poll_month_requires_period`, `poll_month_forbids_match`, `poll_period_invalid`, `poll_generic_forbids_context` (400); `poll_not_found`, `match_not_found` (404); `poll_status_conflict`, `poll_candidates_frozen`, `poll_candidates_insufficient`, `poll_candidates_count_invalid`, `poll_candidates_duplicated`, `poll_eligibility_unavailable`, `poll_match_not_official`, `poll_match_cancelled`, `poll_no_votes`, `poll_winner_not_top`, `poll_winner_selection_invalid` (409); `poll_winner_required`, `poll_winner_not_candidate`, `poll_winner_duplicated` (400).

**Policy di annuncio.** `announce` accetta solo vincitori dalla testa della classifica: un sondaggio senza voti è `409 poll_no_votes`; un candidato non leader è `409 poll_winner_not_top`; in un pareggio a tre o più è ammesso un solo pari merito oppure tutti, mai un sottoinsieme stretto (`409 poll_winner_selection_invalid`). Nessun flag di forzatura. L'audit `poll_announce` registra anche lo snapshot della classifica.

Un sondaggio `open` la cui finestra `closes_at` è trascorsa viene presentato con `status: "closed"` e senza conteggi; il voto è `409 poll_not_open`. Alla prima mutazione (`announce`) viene chiuso con evento di audit `poll_auto_close`, in una transazione autonoma committata **prima** della validazione dei vincitori: un annuncio rifiutato con `409` lascia comunque il sondaggio `closed` con un solo audit, e un nuovo tentativo non lo duplica. Resta `closed` e non annunciato, quindi senza risultati esposti. I `GET` non scrivono mai.

### Rotte pubbliche (senza token)

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/public/polls` | `PublicPollSummaryDto[]` con soli stati `open`, `closed`, `announced` |
| `GET /api/v1/public/polls/{id}` | `PublicPollDto`; `404 public_poll_not_found` se `draft`/`cancelled` o inesistente |
| `POST /api/v1/public/polls/{id}/votes` | `{ candidateId, voterName? }` → `{ status: "recorded" }` |

- L'intera superficie pubblica delle votazioni richiede `team_profile.published_at`: con squadra in bozza elenco, dettaglio e voto rispondono `404 public_team_not_found`.
- Il voto richiede che il sondaggio sia `open` e nella finestra: altrimenti `409 poll_not_open`. Candidato non appartenente al sondaggio → `404 poll_candidate_not_found`.
- `voterName` è obbligatorio per `voteMode = named` (`400 poll_voter_name_required`), vietato per `anonymous` (`400 poll_voter_name_not_allowed`).
- Il server emette il cookie `mp_voter` solo quando il voto è registrato (UUID opaco, `HttpOnly`, `SameSite=Lax`, `Path=/`, 1 anno, `Secure` su HTTPS). Secondo voto con lo stesso identificativo → `409 poll_already_voted` anche in concorrenza. Limite applicativo: `429 poll_rate_limited` (20 tentativi/minuto per chiave di rete). Dietro reverse proxy la chiave di rete dipende da `TRUST_PROXY`: senza il CIDR del proxy configurato tutti i client condividono un bucket e il cookie non è `Secure` (cfr. `docs/OPERATIONS.md`).
- `results`, `winners` e `totalVotes` sono esposti **solo** dopo `announce`; in `open`/`closed` valgono `[]`, `[]`, `0`.

POTM e Player of the Month richiedono candidature provenienti dalla distinta. La slice L1 introduce il modello persistente e gli helper di idoneità, ma il service API non è ancora collegato: la selezione candidati continua a fallire chiusa con `409 poll_eligibility_unavailable`. Nessuna candidatura viene dedotta o inventata. Cfr. `docs/CORE-LINEUPS-ELIGIBILITY-L1.md` e `docs/VOTING-ENGINE-FOUNDATION.md`.

## Competition standings (I7 first slice)

Manual standings are stored as immutable revisions scoped by `(seasonId, competitionId)`. Saving a revision never publishes it; publication is a separate admin action. The public projection returns only the published snapshot and is also gated by the published team profile. Rows always contain the full manually supplied table, with one `isOurTeam: true` row whose `opponentId` is null; every other row must reference a stable existing `opponents.id`. Ranks, points, played, wins, draws, losses, goals for/against, classification, source reference and observation time are retained. No standings are inferred from match results and no provider polling or overwrite path is installed.

- `GET /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — latest revision, including unpublished state.
- `PUT /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — authenticated full-snapshot revision. Body: `expectedRevision`, `sourceReference`, `observedAt`, `classification` (`official|provisional`), and complete `rows`. `expectedRevision` is `0` for the first entry and prevents stale writes. A correction creates a new immutable revision and audit event.
- `POST /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/publish` — authenticated `{ "revision": n }`; only the latest revision can be published.
- `GET /public/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — complete table, only when a published snapshot and published team profile exist.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=home&opponentId=…` — only our row and the selected opponent row; returns 404 if either is unavailable.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=stats` — only our row.

All public results are bound to explicit season and competition IDs. Public responses omit revisions' actor, audit and unpublished-management state. Missing or ambiguous standings return 404 rather than synthesized values.
