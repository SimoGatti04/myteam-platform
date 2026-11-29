# Core API — contratti HTTP implementati e limiti

**Stato al 29/11/2026.** Il Core include la catena PostgreSQL `0001–0049`. I contratti runtime sono definiti dai route registrar Fastify e dagli schemi TypeBox. Il delta `lineupAppearances` separa il conteggio delle presenze in distinta dalla partecipazione effettiva D5; non richiede una migrazione. I flussi di trasferimento LIVE e acquisizione snapshot CSI richiedono ancora integrazione e collaudo.

## W10 — partecipanti e gare di competizione (verificato con gate mirato)

- `POST /api/v1/admin/competitions` richiede `{ seasonId, name, category, isOfficial, participants: [{ ref, displayName }], ourParticipantRef }`. `ref` è locale al payload; la competizione e i partecipanti vengono creati nella stessa transazione e una sola partecipante è designata come squadra interna. Un riferimento mancante/duplicato o un riferimento interno fuori elenco viene rifiutato senza salvare la competizione.
- `GET /api/v1/admin/competitions/{id}/participants` restituisce `competitionId`, `ourParticipantId` e partecipanti con fonte/riferimento esterno.
- `POST /api/v1/admin/matches` mantiene la forma legacy `{ seasonId, opponentId, competitionId?, ... }` per i client non aggiornati. La forma W10 è `{ seasonId, competitionId, homeParticipantId, awayParticipantId, isOfficial, scheduledAt?, status? }`; richiede partecipanti distinti della stessa competizione e stagione. Le gare fra terzi non creano un record `opponents` fittizio.
- `MatchDto` e `PublicMatchDto` espongono partecipanti di casa/trasferta e `isOurTeam`; le righe storiche non vengono associate per somiglianza di nomi. Le righe legacy continuano a usare `opponentId` e restano leggibili.
- `PUT /api/v1/admin/matches/{id}/result` accetta il vecchio `{ teamScore, opponentScore, reason? }` oppure `{ homeScore, awayScore, reason? }`. Per una gara fra terzi i campi team/opponent sono `null`, mentre home/away sono persistiti. Eventi, distinte e acquisizione LIVE sono rifiutati sulle gare senza la squadra interna.
- La nuova migrazione è `0025-competition-participants.sql`; non effettua backfill della partecipante interna o dei lati casa/trasferta per gare storiche ambigue. L'import atomico da snapshot provider e il binding provider-agnostic appartengono a D7 e non sono implementati da queste rotte.

## Letture pubbliche

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/public/team` | Branding pubblicato e stagione corrente |
| `GET /api/v1/public/roster?seasonId={id}` | Giocatori della stagione richiesta, o della stagione corrente se il filtro manca |
| `GET /api/v1/public/matches` | Partite pubblicate, separate tra programmate e senza data; include l’etichetta leggibile della stagione, il lato casa/trasferta della squadra e lo stato live |
| `GET /api/v1/public/matches/{id}` | Dettaglio limitato alla proiezione `PublicMatchDto` già usata nell'elenco, inclusi stagione, lato della squadra e stato live |
| `GET /api/v1/public/stats?seasonId={id}&competitionId={id}&includeFriendlies=true` | Riepilogo squadra e classifiche aggregate; filtri facoltativi combinabili, amichevoli escluse se non richieste |
| `GET /api/v1/public/player-statistics?seasonId={id}&includeFriendlies=true` | Statistiche individuali per stagione; lo scope può essere stagione, competizione o gara, uno per richiesta |
| `GET /api/v1/public/matches/{id}/scoreboard` | Risultato/eventi di una partita pubblicata completata con risultato oppure con sessione LIVE attiva |
| `GET /api/v1/public/players/{id}/photo` | Foto corrente con `ETag`, subordinata a pubblicazione, rosa attiva e visibilità |
| `GET /api/v1/public/polls/{pollId}/candidates/{candidateId}/photo` | Foto corrente con `ETag` per candidato pubblico di un sondaggio aperto, chiuso o annunciato |

Queste rotte non richiedono token. Elenco partite, dettaglio partita e scoreboard impostano `Cache-Control: no-store` perché lo stato LIVE è dinamico; le route foto conservano la semantica `ETag` indicata. Una squadra non ancora pubblicata produce `404 public_team_not_found`. Il dettaglio partita produce `404 public_match_not_found` per una partita inesistente o non pubblicata. La proiezione partita contiene identità legacy dell'opponent quando presente, stagione (`seasonId` e `seasonLabel`), partecipanti casa/trasferta, `isOurTeam`, competizione, ufficialità, data/stato, `ourSide` e `isLive`. `ourSide` è `home`, `away` o `null` quando il Core non può associare un lato alla squadra; `isLive` è vero quando esiste una sessione attiva per la partita. Entrambi i campi sono facoltativi nel contratto per compatibilità dei consumer. Risultato ed eventi sono esposti soltanto dallo scoreboard, disponibile per partite completate con risultato o con sessione LIVE attiva; per le altre risponde `404 public_match_scoreboard_not_found`. `seasonLabel` è nullable e facoltativo per compatibilità dei consumer; il Core lo valorizza per le partite pubblicate. Il riepilogo stats accetta `seasonId`, `competitionId` e `includeFriendlies` in combinazione; le statistiche individuali accettano esattamente uno scope fra `seasonId`, `competitionId` o `matchId`, e gli stessi dati pubblici rispettano le regole D6.

**Riepilogo `/public/stats`:** ogni giocatore espone sia `recordedAppearances` (presenze effettive D5) sia `lineupAppearances` (gare distinte in cui la voce della revisione corrente pubblica ha `present=true`). `leaderboards.topLineupAppearances` ordina la seconda metrica; `topRecordedAppearances` mantiene la semantica D5 storica per compatibilità. Il nuovo conteggio è filtrato da D6 e non modifica il dato sportivo usato da LIVE/minuti.

## Letture amministrative

Tutte le rotte admin, **incluse le letture**, richiedono `Authorization: Bearer <access_token>` e validazione backend di issuer, firma/JWKS, audience, scadenza e permessi. `platform:admin` è uno **scope provvisorio del codice attuale**, non un requisito del provider d'identità; il target è **OIDC/OAuth2 configurabile** per installazione. Non considerare il controllo di accesso della presentazione un'alternativa all'autorizzazione server-side. Gli ID token OIDC non sono credenziali API: un payload verificato che contiene claim di risposta come `nonce` o `at_hash` viene respinto con `401 invalid_access_token`.

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/admin/team` | Configurazione singleton, inclusa la bozza |
| `GET /api/v1/admin/seasons` | Array di `SeasonDto`, stagioni recenti prima |
| `GET /api/v1/admin/players` | Array di `PlayerDto`, ordinato stabilmente per nome |
| `GET /api/v1/admin/roster-memberships` | Array di `RosterMembershipDto` con `archivedAt`; filtri opzionali `seasonId` e `playerId` (UUID) combinabili. `archivedAt: null` = rosa attiva, valore presente = archivio. |
| `GET /api/v1/admin/opponents` | Array di `OpponentDto` |
| `GET /api/v1/admin/competitions` | Array di `CompetitionDto`, con `seasonId` nullable per record legacy |
| `GET /api/v1/admin/competitions/{id}/participants` | Partecipanti della competizione e ID della squadra interna |
| `GET /api/v1/admin/matches` | Array di `MatchDto`, incluse bozze/non pubblicate e tutti gli stati; filtro opzionale `seasonId` (UUID) |
| `GET /api/v1/admin/matches/{id}/result` | `MatchResultDto`; `404 match_result_not_found` se assente |
| `GET /api/v1/admin/matches/{id}/events` | Array di `MatchEventDto`, ordinato per periodo, minuto, creazione e id. Include i gol `score_placeholder` senza giocatore/periodo/minuto quando il risultato supera i gol dettagliati. |

Le query sconosciute o gli UUID non validi sono rifiutati con `400 request_validation_failed`. Le liste non hanno ancora paginazione: è una limitazione dell'implementazione preliminare, non una decisione di prodotto sul contratto definitivo.

## Scritture amministrative

Le tabelle seguenti documentano **solo rotte che risultano registrate nel codice del Core**. Funzionalità LIVE ulteriori (handoff, nuova sessione motivata e recovery end-to-end) sono **pianificate o parziali**; il clock sportivo server-authoritative è disponibile come descritto sotto: [ROADMAP.md](ROADMAP.md) e [STATUS.md](STATUS.md). Lo storico dei requisiti preliminari è in [archive/2026-11-20-current-source-reconciliation/API-pre-current-only-cleanup.md](archive/2026-11-20-current-source-reconciliation/API-pre-current-only-cleanup.md).

| Metodo e percorso | Operazione |
| --- | --- |
| `PUT /api/v1/admin/team` | Salva branding e stagione corrente |
| `PUT /api/v1/admin/competitions/{id}/clock-settings` | Configura numero di periodi e durata indicativa per periodo, entrambi interi positivi |
| `POST /api/v1/admin/team/publish` | Pubblica il branding (nome e stemma obbligatori) |
| `POST /api/v1/admin/seasons` | Crea una stagione |
| `PATCH /api/v1/admin/seasons/{seasonId}` | Rinomina una stagione attiva o archiviata con `{ label, expectedLabel }`; conserva l'ID e tutti i dati associati, registra il prima/dopo nell'audit. `400 invalid_season_label` se il nome è vuoto; `404 season_not_found` se la stagione non esiste; `409 season_label_exists` se il nome è già in uso o `season_label_conflict` se l'etichetta è cambiata dall'ultima lettura. |
| `POST /api/v1/admin/players` | Crea un giocatore con nome e cognome strutturati. Con `seasonId` (e `jerseyNumber` facoltativo) crea anche la membership attiva nella stessa transazione: un errore di roster annulla l'intero inserimento. |
| `PATCH /api/v1/admin/players/{id}` | Corregge nome/cognome conservando l'ID e registrando motivo/audit |
| `GET /api/v1/admin/players/{id}/references` | Restituisce i collegamenti leggibili del giocatore: partite, rose stagionali, votazioni, riconoscimenti e foto, con conteggio, esempi e indicazione di quelli che bloccano l'eliminazione. `404 player_not_found` se assente. |
| `DELETE /api/v1/admin/players/{id}` | Elimina l'anagrafica e rimuove nella stessa transazione le membership stagionali e la foto profilo. `409 player_in_use` se esistono partite/distinte/presenze/eventi, candidati di votazione o riconoscimenti; nessuna cascata su questi dati. `404 player_not_found` se assente. |
| `POST /api/v1/admin/seasons/{seasonId}/roster/initialize` | Inizializza una volta la rosa vuota o copia una selezione dalla stagione precedente |
| `POST /api/v1/admin/roster-memberships` | Attiva un giocatore: crea la membership, ripristina quella archiviata più recente oppure aggiorna quella attiva. Se la stagione non ha ancora membership, registra implicitamente l'inizializzazione `empty`. |
| `DELETE /api/v1/admin/roster-memberships/{id}` | Correzione motivata; rifiutata se la membership è referenziata da dati sportivi |
| `POST /api/v1/admin/roster-memberships/{id}/end` | Archivia la membership (`archivedAt` valorizzato). `activeUntil` è facoltativo; senza data non viene inventato un periodo. Idempotente se già archiviata. |
| `POST /api/v1/admin/roster-memberships/{id}/restore` | Ripristina la membership archiviata nella rosa attiva; `409 roster_membership_already_active` se esiste già un'altra membership attiva per lo stesso giocatore/stagione. |
| `PATCH /api/v1/admin/roster-memberships/{id}/jersey` | Aggiorna il numero di maglia della membership attiva o archiviata, con audit e motivo facoltativo. |
| `POST /api/v1/admin/matches/{matchId}/lineup/initialize` | Inizializza una volta la distinta dalla rosa stagionale |
| `GET /api/v1/admin/matches/{matchId}/lineup` | Legge la revisione corrente con soggetti, presenza, titolare e numeri; include `availablePlayers` dalla rosa attiva, anche se non ancora presenti nella distinta |
| `PATCH /api/v1/admin/matches/{matchId}/lineup` | Registra una revisione con modifiche di distinta, `addPlayers` dalla rosa attiva o nuovi extra gara. Un `playerId` non attivo nella rosa risponde `409 lineup_player_not_in_roster`. |
| `PATCH /api/v1/admin/matches/{matchId}/events/{eventId}/attribution` | Assegna o corregge marcatore, assist, periodo e minuto di un gol di squadra. `subjectId` e `assistSubjectId` devono appartenere alla **distinta corrente con `present=true`**, inclusi gli extra; `409 goal_scorer_not_in_lineup` / `goal_assist_not_in_lineup` altrimenti. |
| `POST /api/v1/admin/opponents` | Crea un'avversaria |
| `PATCH /api/v1/admin/opponents/{id}` | Corregge il nome mantenendo l'identità e registrando l'audit solo se l'anagrafica non è referenziata; `409 opponent_in_use` se usata da partite o classifiche, `404 opponent_not_found` se assente. |
| `DELETE /api/v1/admin/opponents/{id}` | Elimina un'anagrafica non usata; `409 opponent_in_use` se riferita da una partita o altra risorsa, `404 opponent_not_found` se assente. Nessuna cancellazione a cascata. |
| `POST /api/v1/admin/competitions` | Crea competizione e partecipanti con selezione esplicita della squadra interna |
| `POST /api/v1/admin/matches` | Crea una gara legacy team/opponent oppure una gara W10 casa/trasferta, pubblicata alla creazione anche senza data |
| `PATCH /api/v1/admin/matches/{id}/schedule` | Riprogramma o aggiorna lo stato, conservando lo storico; rifiuta le partite già completate |
| `POST /api/v1/admin/matches/{id}/reschedule` | Aggiorna data, ora e campo separatamente con `reason` ed `expectedRevision`. Assegnare una data a una gara da programmare la porta a `scheduled`; senza ora, `scheduledTime` e `scheduledAt` sono null. |
| `POST /api/v1/admin/matches/{id}/publish` | Rende visibile una partita legacy non ancora pubblicata nella proiezione pubblica
| `POST /api/v1/admin/matches/{id}/archive`, `POST /api/v1/admin/matches/{id}/unarchive` | Archivia o ripristina una partita provider, conservando i dati collegati; le gare archiviate sono escluse da viste e statistiche
| `DELETE /api/v1/admin/matches/{id}` | Elimina una partita manuale e i dati posseduti collegati in cascata, conservando l’audit generico; rifiuta gare provider e partite con LIVE attivo |
| `PUT /api/v1/admin/players/{id}/photo`, `DELETE /api/v1/admin/players/{id}/photo` | Sostituisce o rimuove la foto corrente del giocatore |
| `PUT /api/v1/admin/polls/{pollId}/candidates/{candidateId}/photo`, `DELETE /api/v1/admin/polls/{pollId}/candidates/{candidateId}/photo` | Sostituisce o rimuove la foto corrente del candidato |
| `PUT /api/v1/admin/matches/{id}/result` | Inserisce o corregge il punteggio e porta la partita a `completed`; operazione idempotente |
| `POST /api/v1/admin/matches/{id}/events` | Registra un evento della partita; `201` alla creazione, `200` su retry idempotente identico |

Creazione risorsa risponde `201`; validazione `400`; token mancante/non valido `401`; scope insufficiente `403`; risorsa assente `404`; conflitto dominio `409`. Gli errori hanno forma `{ "error": "code" }`; gli errori interni non restituiscono dettagli del database. Il PATCH calendario/stato risponde `400 completed_match_schedule_is_immutable` se la partita è già `completed` o se la richiesta tenta di impostare tale stato. Il risultato si registra esclusivamente tramite `PUT .../result`, che completa la partita nella stessa transazione e conserva storico/audit.

## Semantica preliminare e limiti

- Configurazione squadra singleton identificata internamente da `1`; pubblicazione idempotente. Una volta pubblicata, nome e stemma non possono essere svuotati senza un flusso esplicito di ritiro della pubblicazione.
- La rosa viene inizializzata una volta per stagione, come vuota o tramite selezione esplicita di giocatori dalla stagione precedente. Le membership non modellano uscite/rientri ordinari; una rimozione è solo una correzione motivata quando nessun dato sportivo dipende dalla membership.
- Le distinte mantengono soggetti stabili fra revisioni. L'inizializzazione copia la rosa stagionale; gli extra restano limitati alla gara. Numero suggerito e numero effettivo sono distinti, e i numeri effettivi duplicati nella stessa revisione vengono rifiutati. La presenza in distinta non prova una partecipazione reale né genera minuti.
- La stagione di una partita è un'attribuzione, non un vincolo rigido sulla data programmata: al momento la API non rifiuta date fuori dall'intervallo stagione, così da non impedire rinvii o competizioni prolungate. È una policy tecnica preliminare, non una decisione di prodotto definitiva; una futura policy di avviso/verifica richiede coordinamento.
- Ogni partita nuova è pubblica alla creazione e inizia `scheduled` con data oppure `to_be_scheduled` senza data. Le modifiche di calendario/stato conservano lo stesso ID e registrano lo storico. Le partite CSI si possono archiviare/ripristinare conservando i dati collegati; quelle manuali si eliminano con i dati posseduti dalla partita in cascata, mentre l’audit generico resta conservato.
- Le correzioni anagrafiche di giocatori e avversarie conservano l'identità e registrano audit. Un'avversaria è eliminabile solo se non è usata da altre risorse; le competizioni e i legami stagione/partecipanti non hanno modifiche/eliminazioni generiche.
- Dopo la pubblicazione, le proiezioni pubbliche includono solo squadra e partite pubblicate. Le nuove partite risultano pubbliche subito; aggiornare il calendario di una partita pubblicata aggiorna la proiezione conservandone lo storico.

Gli upload foto accettano `contentType` e `contentBase64`. Il Core verifica JPEG, PNG o WebP con decodifica completa, fino a 3 MiB, 4096 px per lato e 16 megapixel. Il replace è atomico e l’audit conserva tipo, lunghezza e SHA-256 senza duplicare i byte.

## C2 — risultati e eventi gara (slice additive)

Contratto runtime in `packages/contracts/src/platform.ts`; ricostruzione storica C2 archiviata in [archive/2026-11-20-current-source-reconciliation/CORE-C2-MATCH-RESULTS-EVENTS-SLICE.md](archive/2026-11-20-current-source-reconciliation/CORE-C2-MATCH-RESULTS-EVENTS-SLICE.md), non normativa per le nuove API.

- `PUT /api/v1/admin/matches/{id}/result` accetta `{ teamScore, opponentScore, reason? }` oppure `{ homeScore, awayScore, reason? }` (interi `0..99`) e risponde con `MatchResultDto`. La scrittura è transazionale: risultato, stato `completed`, `match_schedule_history` e `audit_events`. Una partita `cancelled` produce `409 cancelled_match_result_not_allowed`.
- `POST /api/v1/admin/matches/{id}/events` accetta tipo, lato dell'evento (`side`), lato a cui accreditare il gol (`creditedSide`), sottotipo, periodo/minuto e identità opzionali (`playerId`/`subjectId`, scorer, assist, soggetti di sostituzione e `clientEventId`). I tipi sono `goal|yellow_card|red_card|substitution`; il periodo è positivo e limitato dalla configurazione della competizione, mentre il minuto (`0..999`) è riferito al periodo e non a un clock assoluto normalizzato.
- Gli eventi della squadra avversaria (`goal`, `yellow_card`, `red_card`) possono essere registrati senza `playerId` o soggetto: non richiedono una distinta avversaria e non alimentano statistiche individuali. Il periodo e il minuto sono facoltativi; se è indicato il minuto, deve essere indicato anche il periodo. Anche un gol senza marcatore aggiorna atomicamente il punteggio del lato indicato da `creditedSide`. Per gli eventi della squadra interna, un'identità è facoltativa finché non è disponibile; se fornita, deve appartenere alla distinta corrente. L'assist è ammesso solo per un gol della squadra interna e deve essere diverso dal marcatore.
- Le sostituzioni richiedono i soggetti di uscita e ingresso della distinta corrente e sono consentite solo per la squadra interna; non sono registrabili per le avversarie senza le loro distinte.
- `clientEventId` opzionale rende la creazione idempotente per partita: stesso payload → `200` con lo stesso evento; stesso identificativo con payload diverso → `409 idempotency_key_conflict`.
- Ordinamento amministrativo e pubblico: `(period, minute, created_at, id)`. Un evento al `1'` del secondo tempo precede un evento al `20'` del primo tempo.
- La proiezione pubblica espone partecipanti, `isOurTeam`, `ourSide` e il solo booleano `isLive`, senza metadati di audit. Lo scoreboard risponde se la partita è pubblicata e completata con risultato oppure ha una sessione LIVE attiva; altrimenti `404 public_match_scoreboard_not_found`. Una gara fra terzi mostra il punteggio casa/trasferta e non eventi personali. Non espone `recordedBy`, `sourceKind`, `clientEventId`, audit o altri stati amministrativi.
- Il punteggio mantiene la propria baseline autorevole e non viene ricalcolato contando gli eventi. La creazione di ogni gol applica nella stessa transazione un delta di un punto al `creditedSide`; correzioni esplicite del risultato stabiliscono una nuova baseline. Gli eventi registrati possono essere parziali: non vengono inventati marcatori, minuti, presenze o statistiche.

Questo paragrafo C2 è **storico nel perimetro**: i moduli W4, W11, standings e override D6 sono stati successivamente introdotti, con prove mirate separate; **partecipazione D5 e merge provider generico** restano aperti. Per il contesto storico originale (non normativo dopo il refactor), cfr. `archive/pre-refactor-platform/BACKEND-DATA.md` e `archive/pre-refactor-platform/MVP-HANDOFF.md`; per lo snapshot tecnico iOS, `archive/2026-11-20-current-source-reconciliation/ios-adr-reference/ADR-0008-platform-sync-and-source-hierarchy.md` **(superseded storico, non normativo)**. La conformità funzionale delle nuove tranche segue i contratti correnti e i test; i documenti di snapshot C2 non sono una fonte normativa per implementare nuovamente la stessa funzionalità.

## Motore votazioni (slice additiva)

Il contratto runtime è definito in `packages/contracts/src/platform.ts`; la documentazione corrente descrive solo il codice realmente esposto, non le future capacità. Il precedente documento di fondazione è conservato in `archive/reconciliation-2026-11-20/VOTING-ENGINE-FOUNDATION-legacy.md` come riferimento storico non normativo.

### Rotte amministrative (richiedono token admin)

| Metodo e percorso | Corpo | Risultato |
| --- | --- | --- |
| `GET /api/v1/admin/polls` | — | Array di `PollDto`, dal più recente |
| `POST /api/v1/admin/polls` | `PollCreateRequest` | `201` con `AdminPollDto` (`candidates: []`) |
| `GET /api/v1/admin/polls/{id}` | — | `AdminPollDto` con candidati, vincitori e conteggi |
| `PUT /api/v1/admin/polls/{id}/candidates` | `{ options: ({ playerId } \| { text })[] }` oppure `{ playerIds: string[] }` | `AdminPollDto`; sostituzione completa della bozza |
| `PATCH /api/v1/admin/polls/{id}/candidates/{candidateId}` | `{ text, formalCorrection: true }` | Rettifica formale dopo apertura con audit del prima/dopo |
| `POST /api/v1/admin/polls/{id}/open` | `{ closesAt?: string \| null }` | `AdminPollDto` in `open` |
| `PUT /api/v1/admin/polls/{id}/schedule` | `{ opensAt, closesAt }` date ISO o null | Programma o rimuove l'apertura della bozza |
| `PUT /api/v1/admin/polls/{id}/close-schedule` | `{ closesAt }` data ISO o null | Modifica la chiusura del sondaggio aperto |
| `POST /api/v1/admin/polls/{id}/reopen` | `{ closesAt? }` | Riapre un sondaggio chiuso senza esiti pubblicati |
| `POST /api/v1/admin/polls/{id}/close` | — | `AdminPollDto` in `closed` |
| `POST /api/v1/admin/polls/{id}/announce` | `{ winnerCandidateIds: string[] }` | `AdminPollDto` in `announced` |
| `PUT /api/v1/admin/polls/{id}/visibility` | `{ visibility: "hidden" | "full" | "winners" }` | Visibilità dei risultati dopo la chiusura |
| `PUT /api/v1/admin/polls/{id}/winners` | `{ winnerCandidateIds, reason }` | Designa o rettifica i vincitori secondo la graduatoria |
| `POST /api/v1/admin/polls/{id}/cancel` | `{ reason?: string \| null }` | `AdminPollDto` in `cancelled` |

Il dettaglio amministrativo espone i risultati aggregati. I candidati restano nell’ordine delle opzioni e riportano la posizione di classifica. I risultati completi pubblicati sono ordinati per conteggio, con posizioni condivise per i pari merito (1, 2, 2, 4). La precedente rotta v1 `GET /api/v1/admin/polls/{id}/votes` è stata rimossa per tutelare la riservatezza delle singole schede.

`PollCreateRequest` = `{ kind: 'player_of_month'|'generic', title, description?, voteMode?: 'anonymous', periodStart?, periodEnd?, coverImageUrl? }`. `player_of_month` è il tipo tecnico compatibile del riconoscimento con ambito a periodo; il titolo è scelto liberamente dall'Admin. Un periodo con una sola partita resta un riconoscimento a periodo. I record storici `potm` restano leggibili, ma una nuova creazione con `kind: 'potm'` riceve `400 poll_single_match_scope_not_supported`. Il valore predefinito del voto è `anonymous`; una creazione con `named` riceve `400 poll_named_voting_not_supported`.

La bozza ammette 0–60 opzioni complessive di testo e giocatori. L'apertura manuale richiede 2–60 opzioni distinte e congela l'elenco, l'ordine e le etichette visualizzate nella stessa transazione. Le opzioni testuali hanno `playerId: null` nelle proiezioni e usano lo stesso ID di opzione per voti, conteggi e graduatoria. Nel sondaggio ordinario un'opzione testuale può risultare vincitrice. Nei riconoscimenti sportivi il testo partecipa alla graduatoria e solo i giocatori a pari merito al massimo effettivo sono designabili.

Codici di errore stabili: `poll_title_required`, `poll_potm_requires_match`, `poll_potm_forbids_period`, `poll_single_match_scope_not_supported`, `poll_month_requires_period`, `poll_month_forbids_match`, `poll_period_invalid`, `poll_generic_forbids_context` (400); `poll_not_found`, `match_not_found` (404); `poll_status_conflict`, `poll_candidates_frozen`, `poll_candidates_insufficient`, `poll_candidates_count_invalid`, `poll_candidates_duplicated`, `poll_eligibility_unavailable`, `poll_match_not_official`, `poll_match_cancelled`, `poll_no_votes`, `poll_winner_not_top`, `poll_winner_selection_invalid` (409); `poll_winner_required`, `poll_winner_not_candidate`, `poll_winner_duplicated` (400).

**Policy di annuncio.** `announce` accetta solo vincitori dalla testa della classifica: un sondaggio senza voti è `409 poll_no_votes`; un candidato non leader è `409 poll_winner_not_top`; in un pareggio a tre o più è ammesso un solo pari merito oppure tutti, mai un sottoinsieme stretto (`409 poll_winner_selection_invalid`). Nessun flag di forzatura. L'audit `poll_announce` registra anche lo snapshot della classifica.

Un sondaggio `open` la cui finestra `closes_at` è trascorsa viene presentato con `status: "closed"` e senza conteggi; il voto è `409 poll_not_open`. Alla prima mutazione (`announce`) viene chiuso con evento di audit `poll_auto_close`, in una transazione autonoma committata **prima** della validazione dei vincitori: un annuncio rifiutato con `409` lascia comunque il sondaggio `closed` con un solo audit, e un nuovo tentativo non lo duplica. Resta `closed` e non annunciato, quindi senza risultati esposti. I `GET` non scrivono mai. Il processo API verifica le scadenze ogni secondo, con lock transazionale e controllo dello stato corrente. Alla riaccensione recupera le scadenze ancora pendenti. Se l'apertura programmata è già oltre la chiusura o non ha 2–60 opzioni, la programmazione viene annullata e il motivo è registrato nell'audit.

### Rotte pubbliche (senza token)

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/public/polls` | `PublicPollSummaryDto[]` con soli stati `open`, `closed`, `announced` |
| `GET /api/v1/public/polls/{id}` | `PublicPollDto`; `404 public_poll_not_found` se `draft`/`cancelled` o inesistente |
| `POST /api/v1/public/polls/{id}/votes` | `{ candidateId }` → `{ status: "recorded" }` |

- L'intera superficie pubblica delle votazioni richiede `team_profile.published_at`: con squadra in bozza elenco, dettaglio e voto rispondono `404 public_team_not_found`.
- Il voto richiede che il sondaggio sia `open` e nella finestra: altrimenti `409 poll_not_open`. Candidato non appartenente al sondaggio → `404 poll_candidate_not_found`.
- Il dettaglio di un sondaggio aperto inizializza il cookie firmato `mp_voter_<pollId>`. È limitato al percorso del sondaggio, `HttpOnly`, `SameSite=Lax` e `Secure` su HTTPS. Il dettaglio usa `Cache-Control: private, no-store`. La scadenza viene aggiornata al contatto con il dettaglio in base alla chiusura effettiva o programmata + 15 giorni. In assenza di data di chiusura, o se la scadenza è oltre il limite del browser, la risposta rinnova il cookie entro il limite tecnico di 400 giorni.
- Il `POST` richiede il cookie già restituito dal browser. Cookie assente o invalido → `400 poll_voter_cookie_required`. Corpo con campi estranei o privo della singola scelta → `400 poll_vote_invalid`. Secondo voto con lo stesso identificativo → `409 poll_already_voted` anche in concorrenza. Limite applicativo separato: `429 poll_rate_limited` (20 tentativi/minuto per chiave di rete). Dietro un proxy TLS configurare `TRUST_PROXY` (cfr. `docs/OPERATIONS.md`).
- La proiezione pubblica segue `resultVisibility`: durante `open` e prima della prima pubblicazione non espone conteggi/risultati; dopo la chiusura l'Admin può scegliere `hidden`, `full` oppure `winners` se un vincitore è designato. `full` può pubblicare anche un sondaggio con zero voti e nessun vincitore. Il passaggio a `hidden` successivo non cancella l'istante storico della prima pubblicazione e non autorizza riapertura/annullamento.

I riconoscimenti a votazione usano suggerimenti amministrativi di idoneità **non bloccanti** da `poll-eligibility.ts`, basati sulle gare concluse con `played_on` effettivo nel periodo selezionato; il periodo può comprendere una sola partita. I record storici POTM restano leggibili. Il Core NON deve inventare presenze e NON può impedire la scelta espressa dall'Admin sulla sola assenza dei dati; l'eligibility definitiva richiede D5 actual participation. La copertura effettiva delle presenze dipende dal dominio delle distinte e dagli eventi di partecipazione; vedere `archive/2026-11-20-current-source-reconciliation/CORE-LINEUPS-ELIGIBILITY-L1.md` come storia tecnica, non come vincolo di idoneità.

## Provider snapshot acquisition

`POST /api/v1/admin/integrations/providers/{providerId}/snapshots` requires D2 and accepts `{ scopeRef, requestId }`. Its summary includes the snapshot ID, acquisition validity, participant candidates and metadata requirements, officiality, status, optional `acquiredAt`, `expiresAt` and safe diagnostics. The browser never contacts the provider directly. The summary also includes `matchPreview`, a safe list of participant names, date, time, venue and any reported score with its provider officiality. The generic import request requires `confirmedSchedule: true`; the Admin reviews competition metadata and the calendar before final creation. Scores marked `confirmed` by the provider are applied as `external_official` by the provider-neutral sync when acquisition, identity and score checks pass; `unconfirmed` scores remain candidates until explicit Admin confirmation in that match’s detail.

CSI event conflict resolutions cannot write or retire match events. CSI reports remain snapshot candidates; the Admin records or corrects events through the match detail actions. A request that tries to apply provider event assignments or retire local events returns `409 provider_csi_events_require_admin_action`.

The compatibility endpoint `POST /api/v1/admin/integrations/csi/apply` does not write CSI scores to `match_results`; result counters in its legacy response remain zero. Its score data remains only in the private legacy preview. The supported provider-neutral flow writes provider `confirmed` scores as `external_official`, including matches between third parties. It treats `unconfirmed` scores as candidates and saves those only after Admin confirmation from the individual match detail.

For an authorized CSI mobile campaign, the Core may reuse the latest unbound `provider_snapshots` row only when it is valid and available, its scope and campaign match, its normalization version is current and its campaign expiry is still in the future. A reused summary keeps the same snapshot ID and original acquisition timestamp and includes the `snapshot_cached` diagnostic; the normalized data is already stored in PostgreSQL, with no raw response cache. Expired, incomplete, other-scope or other-version rows are not reused. A request without a valid reusable row performs an explicit guarded acquisition. Binding `sync-now` remains a fresh acquisition through the same guard. In scoped campaign mode, only an explicit Admin `sync-now` starts that run in the background; no periodic provider worker is enabled.

## Competition standings — derived current table with legacy snapshots

The authoritative current standings are derived by Core from every valid competition match result, including matches between third-party participants and a persisted active LIVE score. Cancelled matches and matches without a valid score do not contribute; postponed/unplayed fixtures are excluded. Unknown scores are never converted to 0–0. The derived table is the single current table; the rules and point adjustments are persisted and audited. The older immutable manually entered snapshots remain available as historical/import records for compatibility, but are not the source for the current standings view.

Admin routes require a verified D2 bearer token. New routes are available under both the compatibility `/admin/v1` and `/api/v1/admin` namespaces; public routes are available under both `/public/v1` and `/api/v1/public`.

- `GET /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/current` — current derived table.
- `GET /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/rules` — persisted rules for the competition.
- `PUT /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/rules` — update `{ "pointsWin": n, "pointsDraw": n, "pointsLoss": n, "tiebreakPriority": ["goal_difference", "goals_for", "wins", "head_to_head"] }`; priority entries must be supported and unique.
- `POST /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/adjustments` — create an audited `{ "participantId": "…", "pointsDelta": n, "reason": "…" }` adjustment. Adjustments change points only, never a match result.
- `GET /public/v1/seasons/{seasonId}/competitions/{competitionId}/standings/current` — the same current table, filtered to published matches and gated by the published team profile.

The current response is `{ standing: { competitionId, asOf, basis, rankingAvailable, hasMissingResults, isIncomplete, incompleteCategories, rows } }`; each row includes participant identity, `played/wins/draws/losses`, goals for/against/difference, base points, adjustment, total points and sporting rank. Ties share a rank. Head-to-head resolves a tied group only when a valid result exists for every pair in that group; otherwise that criterion leaves the group tied. `basis` is one of `current_core_results` (Admin view), `published_core_results` (public view with all published inputs usable) or `public_visible_subset` (public view with some ranking input excluded). When a ranking input has been concealed, `rankingAvailable=false`, every `rank` is `null` and the public rows use a neutral order. A hidden standings category exposes no rows. The observed projection can still treat `missing` like `hidden`; aligning it to the intended visibility contract below is implementation work. `404 standing_not_found` is reserved for a non-existent or non-publishable public scope. Rule changes, score corrections and adjustments affect the next read; there is no separately cached or manually published current table.

The legacy routes below are retained for reading/correcting historical or imported snapshots and compatibility. They are not the source used by the current standings view:

- `GET /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — latest immutable manual snapshot, including unpublished state.
- `PUT /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — authenticated full-snapshot revision with `expectedRevision`, source and complete rows; a correction creates a revision and audit event.
- `POST /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/publish` — publishes the selected legacy snapshot revision.
- `GET /public/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — compatibility read of a published legacy snapshot; new clients should use `/standings/current`.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=home&opponentId=…` — legacy subset: our row and the selected opponent row.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=stats` — legacy subset: our row.

All standings reads are bound to explicit season and competition IDs. Public legacy responses omit revision actors and audit state; missing or ambiguous snapshots return 404 rather than synthesized values.

## LIVE ownership — prima slice HTTP (19/11/2026)

Stato: **implementato il ciclo di vita LIVE e il fence transazionale con percorso di scrittura titolare** sulle mutazioni match coperte. Le richieste admin esistenti accettano la prova solo negli header `X-Live-Session-Id`, `X-Live-Client-Id`, `X-Live-Possession-Proof`; l'identità owner è sempre quella verificata dal token, il match è ricavato dal path, la prova grezza viene hashata in memoria. Header parziali/malformati sono rifiutati; proof stale o tuple non corrispondenti ottengono `409 live_session_owner_required`. Gli header LIVE sono redatti dai log Fastify. Senza header LIVE resta il comportamento legacy: nessun LIVE o match differente consentono la scrittura; sul match attivo la scrittura è bloccata. Persistenza su `live_sessions` (migrazione `0011`), adapter PostgreSQL con lock transazionale globale e indice univoco parziale; l'acquisizione rilegge in transazione lo stato reale della partita (`matches.status`) e non accetta alcun flag di stato dal client. Tutte le rotte richiedono `Authorization: Bearer <access_token>` verificato dal backend; senza verifier configurato rispondono `503 admin_auth_not_configured`.

| Metodo e percorso | Operazione |
| --- | --- |
| `GET /api/v1/admin/live` | Stato del LIVE attivo: `{ session: { sessionId, matchId, clientId, startedAt } \| null }` |
| `POST /api/v1/admin/live/acquire` | Body `{ matchId, clientId }`; `201` con `{ sessionId, matchId, clientId, startedAt, possessionProof }`; `503 live_acquire_disabled` salvo `LIVE_ACQUIRE_ENABLED=true` |
| `POST /api/v1/admin/live/close` | Body `{ matchId, sessionId, clientId, possessionProof }`; chiusura proprietaria |
| `POST /api/v1/admin/live/resume` | Body `{ matchId, sessionId, clientId, possessionProof }`; verifica di diritto alla ripresa e restituisce lo stato canonico senza prova né hash |
| `POST /api/v1/admin/live/offline-commands` | Body `{ sessionId, matchId, clientId, possessionProof, commandId, kind, payload, enqueuedAt? }`; custodia durevole per riconciliazione, ricevuta `201` con `status: "acceptedForReconciliation"` |
| `POST /api/v1/admin/live/commands/match-score` | Body `{ commandId, matchId, teamScore, opponentScore }`; imposta il punteggio persistito della partita **senza concluderla**; `201`/`200` con ricevuta stabile |
| `POST /api/v1/admin/live/commands/match-clock` | Body `{ commandId, matchId, expectedPreviousCommandId, period, elapsedSeconds, running: false }`; salva un checkpoint esplicitamente in pausa con confronto-and-set; `201`/`200` con ricevuta stabile |
| `POST /api/v1/admin/live/commands/sport-clock` | Applica start/pause/resume/next_period/adjust con proof LIVE, revision attesa e commandId idempotente |
| `GET /api/v1/admin/live/state` | Snapshot coerente: sessione attiva o ultima terminata, partita, risultato persistito, `score` con provenienza/finalità, timeline eventi e clock sportivo server-authoritative (o checkpoint legacy) |
| `POST /api/v1/admin/live/emergency-terminate` | Body `{ reason }`; terminazione forzata da admin D2 con motivo obbligatorio |

Vincoli implementati:

- Il server genera `sessionId` e la prova di possesso (`possessionProof`) al primo acquisto; al client è restituita **una sola volta** nella risposta `201`. Il database conserva solo lo SHA-256 lowercase; stato, chiusura, audit ed errori non contengono né la prova grezza né il suo hash.
- `ownerSubject` e l'attore audit derivano esclusivamente dal token verificato; sono rifiutati con `400 request_validation_failed` campi aggiuntivi nel body (es. `ownerSubject`, `authorizedAdmin`, `possessionProofHash`).
- Un solo LIVE globale: secondo acquisto → `409 live_already_active`; partita inesistente → `404 match_not_found`; partita sportivamente conclusa → `409 match_sportingly_concluded`.
- La chiusura proprietaria richiede sessione, partita, client, admin e prova tutti corrispondenti: altrimenti `403 session_owner_mismatch`. Nessun LIVE attivo o stato già cambiato → `409 no_active_live` / `409 live_session_changed`.
- `resume` è una verifica di **diritto**, non un'acquisizione: confronta admin verificato, partita, sessione, client e SHA-256 della prova con il LIVE attivo e risponde `{ sessionId, matchId, clientId, startedAt }`. Non crea sessioni, non rilascia né trasferisce il controllo, non riavvia il cronometro e non applica comandi pendenti. Live assente o già terminato → `409 no_active_live`; partita diversa → `409 wrong_match`; client, sessione o prova non corrispondenti → `403 session_owner_mismatch`. La prova grezza viaggia solo nel body della richiesta, non è mai restituita né registrata nei log (headers e body redatti); il client iOS/PWA deve conservarla nel Keychain/storage sicuro e riprovare dopo un riavvio senza creare un secondo LIVE.
- La terminazione d'emergenza richiede un motivo non vuoto (`400 emergency_reason_required`), registra `endedBy` e il motivo in `live_sessions` e in `audit_events` nella stessa transazione della chiusura. Nessun dato sportivo (risultato, eventi, distinta, storico) viene modificato o cancellato.
- Timestamp di inizio/fine generati dal server.

### Punteggio LIVE autorevole (migrazione `0013`)

Il punteggio della partita resta **un unico dato persistito** (`match_results`): non esiste una seconda tabella o un motore separato per il LIVE. La rotta `POST /api/v1/admin/live/commands/match-score` è una **impostazione esplicita di punteggio** eseguita dalla sessione LIVE proprietaria, coerente con la decisione approvata «il punteggio resta un dato di partita autonomo, inseribile e correggibile senza richiedere la completezza degli eventi gol».

- Richiede lo stesso bearer admin D2 e la stessa tupla di prova delle altre scritture (`X-Live-Session-Id`, `X-Live-Client-Id`, `X-Live-Possession-Proof`), verificata dal `PlatformService` **dentro la stessa transazione** della scrittura, sotto l'advisory lock globale: admin diverso, altra sessione, altro client, prova scaduta o partita diversa → `409 live_session_owner_required` senza alcuna scrittura parziale.
- `teamScore`/`opponentScore` sono interi `0..99`. La rotta **non modifica `matches.status`**: la partita resta in corso finché un'azione separata non la dichiara conclusa; nessun evento o comando LIVE può concluderla implicitamente.
- `commandId` è la chiave di idempotenza durevole (`live_match_score_commands`). Primo invio `201`; identico retry `200` con la stessa `receiptId`/`receivedAt`; stesso `commandId` con punteggio diverso → `409 idempotency_key_conflict` senza toccare il punteggio. Due richieste concorrenti con lo stesso `commandId` producono una sola ricevuta: la perdente rilegge quella committata.
- Audit `match_result` (`create`/`update`) con prima/dopo, nella stessa transazione. Le ricevute non contengono mai prova o hash.
- `GET /api/v1/admin/live/state` espone `score: { teamScore, opponentScore, updatedAt, isFinal, provenance, commandId }`. `provenance` vale `live_command` se l'ultima scrittura è un comando LIVE, `admin_entry` per una correzione amministrativa esplicita, `external_official`/`external_unofficial` per un'importazione provider. `isFinal` è `true` solo quando `matches.status = 'completed'`.
- `POST /api/v1/admin/live/commands/match-clock` è il formato legacy checkpoint in pausa (`running:false`) della migrazione `0014`; non misura né avanza il tempo lato server. Per il nuovo clock sportivo usare `POST /api/v1/admin/live/commands/sport-clock`.
- La competizione configura il clock con `PUT /api/v1/admin/competitions/{id}/clock-settings`, body `{ numberOfPeriods, periodDurationSeconds }`; entrambi sono interi positivi. La durata è indicativa: il Core non avanza periodo automaticamente e non applica limiti temporali al clock.
- Il clock sportivo si avvia con body `{ commandId, matchId, sessionId, clientId, expectedClockRevision, kind: "start", periodIndex: 1 }`. `kind` supporta `start`, `pause`, `resume`, `next_period` e `adjust`; adjust richiede `periodIndex`, `elapsedPeriodMs`, `elapsedTotalMs` e `reason`. Ogni mutazione richiede gli header di proof LIVE (`X-Live-Session-Id`, `X-Live-Client-Id`, `X-Live-Possession-Proof`) corrispondenti a sessione/cliente del body. Risposta post-commit `201` (prima applicazione) o `200` (retry identico), con ricevuta, periodo, elapsed, running e revisione. Una revisione obsoleta restituisce `409 command_revision_conflict`; il riuso incompatibile del commandId restituisce `409 idempotency_key_conflict`; superare i periodi configurati restituisce `409 live_clock_period_limit_reached`.
- La migrazione additiva `0027-live-sport-clock.sql` persiste clock, comandi e periodi. Il server proietta elapsed da timestamp DB senza scrittura per tick. Chiusura della sessione congela il clock al timestamp server della chiusura ma non conclude la gara; una sessione successiva non conteggia il tempo intermedio.
- La rotta legacy `PUT /api/v1/admin/matches/{id}/result` conserva il comportamento documentato: registra il punteggio finale **e** conclude la partita, e azzera la provenienza `live_command` (la correzione esplicita ha precedenza sulle variazioni derivate dal LIVE).
- **Evoluzione successiva già presente:** gli eventi gol aggiornano atomicamente lo score dal Core 0032, tabellino e sostituzioni sono nel dominio 0030/0031; handoff e nuova sessione Core sono in 0037. Le API legacy di score/clock qui descritte non provano il flusso reale Web/iOS; il nuovo auto-close e l'E2E preview restano da fare.

### Custodia dei comandi offline per riconciliazione (migrazione `0012`)

`POST /api/v1/admin/live/offline-commands` riceve un comando prodotto dalla coda offline iOS per una sessione **non più attiva** (chiusa dal proprietario o revocata d'emergenza) e lo conserva in `live_offline_commands` per la riconciliazione amministrativa. Semantica e limiti:

- La prova è quella originale della sessione: l'hash SHA-256 è confrontato in tempo costante con il record storico di `live_sessions`; `ownerSubject` arriva solo dal verifier, match e client devono coincidere. Non esiste alcun campo client per ruolo, attore o provenienza server.
- `commandId` (UUID stabile scelto dal client), `kind` (slug `[A-Za-z0-9._-]{1,80}`) e `payload` opaco (JSON canonico, massimo 8192 byte) sono gli unici dati del comando; `enqueuedAt` è metadato non attendibile.
- Ricevuta `201` = custodia durevole: `{ receiptId, commandId, sessionId, matchId, clientId, kind, status: "acceptedForReconciliation", receivedAt }`. **Non** significa applicazione sportiva: nessuna riga di `matches`, risultati, eventi o distinta viene toccata e nessun LIVE viene creato, rilasciato o trasferito.
- Idempotenza per `(sessionId, commandId)`: stesso contenuto → stessa ricevuta; stesso ID con contenuto diverso → `409 command_conflict`. Comando, audit e ricevuta sono committati insieme sotto lo stesso advisory lock globale; la ricevuta è restituita solo dopo `COMMIT`.
- Sessione ancora attiva → `409 live_session_active`: mentre il LIVE è ancora attivo, la coda dell'owner può ritentare gli **ordinari comandi idempotenti di sport** col medesimo `commandId` e ricevere `applied` dopo COMMIT; il percorso custody è riservato ai comandi non applicati di una sessione ormai terminata. Il **successivo** apply/archivio della custody da parte di Admin è implementato in 0037 con audit/fence, non è replay automatico del client. Sessione inesistente → `404 session_not_found`; admin/client/partita/prova errati → `403 session_owner_mismatch`; body non valido o payload oltre limite → `400`.
- Solo dopo una ricevuta ricevuta con successo il client può spostare la copia locale in quarantena di 48 ore; un tentativo HTTP fallito non attiva la scadenza e non elimina nulla.

### Fence transazionale delle scritture sportive

`assertLiveSportWriteAllowed` (`apps/api/src/persistence/live-session-fence.ts`) è chiamato **dentro la stessa transazione** della scrittura, prima di ogni mutazione, e prende lo stesso advisory lock globale (`myteam-platform:live-session:global`, `hashtextextended`) usato da acquisizione e chiusura. Se esiste un LIVE attivo:

- scrittura sulla **partita del LIVE** senza prova di possesso valida → `409 live_session_owner_required`, rollback, nessuna scrittura;
- scritture su **altre partite** → consentite (D4).

Percorsi coperti (verificati nel codice):

| Percorso | File |
| --- | --- |
| `PATCH` schedule partita (`updateMatchSchedule`) | `apps/api/src/platform/service.ts` |
| `POST` pubblicazione partita (`publishMatch`) | `apps/api/src/platform/service.ts` |
| `PUT` risultato partita (`upsertMatchResult`) | `apps/api/src/platform/service.ts` |
| `POST` evento partita (`createMatchEvent`) | `apps/api/src/platform/service.ts` |
| `PUT` distinta (`replaceMatchLineup`) | `apps/api/src/platform/lineups.ts` |
| apply import provider (`reconcileTrustedCsiPreview`) | `apps/api/src/platform/csi-reconcile.ts` — rifiuto dell'intero import (nessun commit parziale) se un match selezionato è quello del LIVE |

Non coperto / non modificato (esplicitamente fuori dal fence, perché non muta dati di partita): scritture roster/squadra/stagioni/competizioni, creazione di nuove partite (`createMatch`, UUID nuovo che non può essere il match del LIVE), metadati `csi_field_authority` di override (non cambiano schedule/risultato), letture pubbliche e admin.

## LIVE avanzato — A2.5 e migrazioni 0030–0039

Il Core include eventi con subject e minuto nullable, intervalli D5 e sostituzioni, gol→score atomico (0030–0032), retirement (0036), nuova sessione motivata, custody e transfer (0037), policy auto-close (0038) e inviti dispositivo A3 (0039). Le API amministrative richiedono D2; il transfer mantiene un solo LIVE globale e non espone proof nei read model.

Nel checkout corrente sono presenti create/resolve/revoke invito, inbox/status device-scoped, request con consumo atomico e idempotenza, accept A1 idempotente con proof del destinatario e retention opportunistica; accept verifica anche comandi score applicati dopo la request. Test mirati PG16 del 23/11: request/accept **2/2 PASS**, retention **1/1 PASS**; API typecheck PASS. `0039` e le relative API sono integrate nel codice Core. Il trasferimento richiede ancora verifica completa Web/iOS. I consumer Web/iOS, il journal client watermark `applied`, recovery/race end-to-end e gate G3/G9 restano da completare. La ricevuta `acceptedForReconciliation` non applica eventi sportivi automaticamente. Per la configurazione del boot vedere [OPERATIONS](OPERATIONS.md).

## LIVE offline reconciliation e gestione amministrativa (Core 0037)

`POST /api/v1/admin/live/offline-commands` archivia un comando perduto/stale con receipt `acceptedForReconciliation`; non modifica partita/score. Il Core espone letture Admin con paginazione, dettaglio redatto e **risoluzione amministrativa applica/archivia motivata** sotto fence e audit nel modulo `platform/offline-command-routes.ts`, con stato finale idempotente. Il collaudo dei consumer contro un ambiente persistente resta separato dalla prova API locale. Nessuna ricevuta di custodia equivale a `applied` prima del commit sportivo validato.

| API registrate (riferimento sorgente; validare la signature corrente) | Comportamento |
|---|---|
| `GET /api/v1/admin/live/offline-commands` | Lista limitata/filtro per match, senza payload sensibile nella pagina |
| `GET /api/v1/admin/live/offline-commands/{receiptId}` | Dettaglio per amministratore D2 con redaction |
| `POST /api/v1/admin/live/offline-commands/{receiptId}/resolution` | Applicazione o archivio motivato, controllo del LIVE attuale/revision e audit |
| `POST /api/v1/admin/live/new-session` | Nuova sessione motivata sulla stessa gara non conclusa, diversa da resume |
| `POST /api/v1/admin/live/transfer/request`, `/transfer/accept` | Request consuma atomicamente l'invito ed è idempotente per request/fingerprint; accept A1 richiede proof destinatario pre-generata e custodita dal client, ed è idempotente solo con retry dello stesso device/proof; locale e coperto da PG16 mirato |
| `POST /api/v1/admin/live/transfer/invitations`, `/resolve`, `/revoke`, `/inbox`, `/status` | Invito breve HMAC, binding a device e letture scoped; codice mai restituito in GET/inbox; disponibile quando A3 è abilitata; locale e coperto da PG16 mirato |
| `POST /api/v1/admin/live/transfer/cancel` | Annulla motivatamente un transfer pending con proof corrente della sorgente; idempotente dopo commit, senza TTL o mutazione della sessione; coperto da test PG16 mirato |
| Retention A3 | Purge opportunistico a piccoli batch: inviti terminali oltre le finestre approvate e soli contatori scaduti; transfer e audit sono preservati; test PG16 mirato PASS |

## LIVE partita — snapshot amministrativo di stato (19/11/2026)

`GET /api/v1/admin/live/state` richiede lo stesso bearer admin D2 verificato dalle altre rotte amministrative. Restituisce lo snapshot coerente della sessione attiva; in assenza di una sessione attiva, restituisce la più recente sessione terminata. Il payload include `session` (`sessionId`, `matchId`, `clientId`, stato e timestamp server), il DTO admin della partita, `recordedResult` e la timeline persistita `events` (ricevuta/command ID e timestamp della riga evento). Con nessuna sessione mai creata, sessione, partita e risultato sono `null`, gli eventi sono `[]`.

`recordedResult` è esclusivamente la riga corrente di `match_results`; **non** è calcolato dagli eventi goal. La sola lettura della timeline non modifica il punteggio; la **scrittura del gol LIVE** è stata successivamente resa atomica col risultato in 0032. `clock` è `null` se non è mai stato persistito un clock; altrimenti contiene il clock sportivo (con elapsed proiettato dal server quando running e sessione valida) oppure il checkpoint legacy in pausa. Lo snapshot è read-only e non contiene possession proof né hash; può essere ricaricato dopo refresh/crash per recuperare sessione, dati partita persistiti, eventi e clock. Le letture sono raccolte in una transazione `REPEATABLE READ READ ONLY`.

Il clock sportivo e le impostazioni di competizione sono ora esposte dalle route descritte sopra. **Presenti nel Core:** goal-score atomico, distinta/cambi, nuova sessione motivata e transfer consensuale. **Da verificare:** consumo Web/iOS reale, handoff UX/edge cases, auto-close e preview persistente. Lo snapshot è un read model, non prova OIDC E2E.


Le API riconoscimenti manuali si trovano su `/admin/v1/recognitions`, con lettura pubblica dei soli riconoscimenti pubblicati su `/public/v1/recognitions`. Sono supportate creazione, pubblicazione, rettifica, revoca e consultazione audit. Per i periodi la pubblicazione registra uno snapshot delle gare concluse con data effettiva nel periodo. `matchScopeStatus: incomplete_dates` segnala che esistono gare concluse senza data effettiva. Le API admin `GET/PUT /api/v1/admin/matches/{id}/played-date` leggono o rettificano la data `playedOn`, con motivazione e audit.

## Visibility D6 — API implementate e proiezioni ancora parziali (0029)

**Persistenza osservata:** `visibility_overrides` (scope team/season/competition/match, category, subject_id, field_name, mode hidden/missing; unique `NULLS NOT DISTINCT`). La registrazione Fastify in `apps/api/src/platform/visibility-routes.ts` espone `GET /api/v1/admin/visibility?scopeType=...&scopeId=...`, `PUT /api/v1/admin/visibility` e `DELETE /api/v1/admin/visibility`. Tutte le operazioni amministrative richiedono token D2, verificano scope e soggetto e conservano audit; il client pubblico non può invocarle.

**Osservato:** override e proiezioni Public per standings, scoreboard, stats e dettagli partita sono presenti; alcuni percorsi trattano `missing` come soppressione. **Contratto D6 da allineare:** `hidden` vince; `missing` conserva un valore altrimenti pubblicabile con avviso e copertura incompleta, senza inventare il valore se ignoto né azzerarlo. Non inibisce da solo il rank; un input di ranking occultato continua a inibirlo. Filtrare lato API prima degli aggregati, non via CSS; non cambiare il legacy `/api/v1/public/stats` (niente `matchId`, minuti o assist).

### Public player-statistics A5.6 — route e consumer IMPLEMENTED_LOCAL, gate residui

**Implementazione integrata al 25/11/2026:** `GET /api/v1/public/player-statistics` è registrato in `platform/stats-routes.ts`; schema TypeBox, read model D6 e test PG16 sono in `packages/contracts/src/public-player-statistics.ts`, `platform/public-player-statistics.ts` e `apps/api/test/integration/public-player-statistics.test.ts`. I consumer usano lo stesso schema per le statistiche stagione/competizione e per il dettaglio gara. Il contratto legacy resta invariato. Il codice è in HEAD e coperto da test mirati; la preview e il readback owner restano gate separati.

**DTO corrente (schema TypeBox):** `{scope:{kind:"match"|"competition"|"season",id:UUID,matchState:"live"|"completed"|null,publishedOnly:true,officialOnly:boolean,includeFriendlies:boolean},isIncomplete:boolean,incompleteCategories:Array<"lineup"|"participation"|"goals"|"cards">,players:[{playerId:UUID,displayName:string|null,appearanceStatus:"confirmed"|"excluded"|"unknown"|null,recordedAppearances:integer|null,lineupAppearances:integer,minutesPlayedMs:integer|null,minutesPrecision:"known"|"partial"|"provisional"|"unknown",goals:integer|null,assists:integer|null,yellowCards:integer|null,redCards:integer|null,coverage:{appearance,minutes,goals,assists,cards}}],matchExtras:[{subjectId:UUID,displayName:string|null,appearanceStatus:"confirmed"|"excluded"|"unknown",minutesPlayedMs:integer|null,minutesPrecision:"known"|"partial"|"provisional"|"unknown"}]}`. Ogni valore in `coverage` è **`"complete"|"partial"|"unknown"`**. `appearanceStatus=null` soltanto negli aggregati, `recordedAppearances` conta gli `confirmed` con copertura; per match `1` confermato, `0` solo escluso con prova, `null` ignoto. `lineupAppearances` conta separatamente le voci `present=true` delle distinte pubbliche correnti e non dimostra partecipazione D5. `minutesPlayedMs` usa **ms sportivi da intervalli D5**, `known` se interamente attendibili, `partial` per quota nota incompleta, `provisional` per interval open LIVE **solo nello scope match**, `unknown` e `null` senza prova; in aggregato sommare solo i contributi pubblici attendibili. `assists` usa **eventi di assist attivi con soggetti stabili** e ritorna `null` senza evidenza attendibile: **0 solo con copertura completa verificata**, altrimenti quantità parziale e `coverage="partial"`. Il medesimo principio si applica a gol/cartellini senza alterare il vecchio `/stats`. `matchExtras=[]` per stagione/competizione; nessun extra entra nel profilo aggregato, nessuna persona singola avversaria o ID nascosto è inviato. Il contratto e i test sono autonomi rispetto ai consumer.

**Semantica e risposte:** scope assente/multiplo/ignoto → 400 `request_validation_failed`; team/match/scope non pubblici o non ammissibili → 404 sanificato. Aggregati solo gare concluse/pubblicate e ufficiali salvo `includeFriendlies`; lo scope gara ammette anche LIVE attivo. `unknown` ≠ 0; `minutesPlayedMs:null` non finge durata zero. L’evidenza PG16 disponibile (vedi [STATUS](STATUS.md)) non certifica il nuovo comportamento del valore marcato `missing`; servono casi positivi/negativi di D6, no-leak e verifica con i consumer sulla revisione integrata.

## Capability parziali e TARGET ancora da integrare (non confondere stato locale, API registrate e preview)

- **A2.5a auto-close:** policy D2, deadline per sessione e dispatcher/guard presenti localmente con `0038`. Per lo stato delle prove e il residuo vedere [STATUS](STATUS.md).
- **A4 mobile:** import provider atomico e binding esplicita; `POST /api/v1/admin/competitions/import` accetta `timeZone?` IANA D2 facoltativo, validato e auditato (nessun default). Snapshot mobile E02 calendario + E06 partecipanti è collegato sotto lease PostgreSQL distinte e applica STOP su incongruenze. Percorso offline browser import→sync/apply/Public e test PG16 route-level passano localmente; preflight guard e acquisizione controllata reale restano non certificati. Nessun fallback HTML.
- **Live transfer consumer e prove reali**: richiesta e accept Core presenti, mentre **A1–A3 sono decisioni già approvate e i relativi contratti da implementare** (accept con proof pre-generata/retry idempotente, cancel manuale pending senza TTL, codice invito temporaneo); collaudi Web/iPhone reali manuali dell'owner e preview ancora non certificati. Il traffico Web/HTML resta HOLD; i micro-test API mobile restano autorizzati solo nei limiti B1/A4-M e non sono dichiarati eseguiti da questo documento.

Il contratto effettivo dei percorsi implementati resta in TypeBox e nei route registrar. Per lo stato delle prove [STATUS](STATUS.md), residuo [ROADMAP](ROADMAP.md). Non pubblicare credenziali, URL privati o dati grezzi dei provider in questo catalogo.
