# API Core C1.2 — contratti preliminari

**Stato:** fotografia dei contratti HTTP nel codice locale; non rappresenta da sola la conformità funzionale completa né l'esito dei test. Le schede A0–A9 e `SPECIFICA-FUNZIONALE.md`/`DECISIONS.md` restano i riferimenti normativi. Il Core W10 è stato appena esteso localmente con partecipanti espliciti e risultati casa/trasferta; migrazione e nuovi flussi sono **da verificare con typecheck e PostgreSQL**, e il Web non è ancora allineato. Le liste admin sono array JSON senza involucro di paginazione.

## W10 — partecipanti e gare di competizione (implementazione locale, test non eseguiti)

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
| `GET /api/v1/public/roster` | Giocatori attivi nella stagione corrente, con numero di maglia |
| `GET /api/v1/public/matches` | Partite pubblicate, separate tra programmate e senza data |
| `GET /api/v1/public/matches/{id}` | Dettaglio limitato alla proiezione `PublicMatchDto` già usata nell'elenco |
| `GET /api/v1/public/matches/{id}/scoreboard` | Risultato e eventi registrati, solo per partita pubblicata, completata e con risultato |

Queste rotte non richiedono token. Una squadra non ancora pubblicata produce `404 public_team_not_found`. Il dettaglio partita produce `404 public_match_not_found` per una partita inesistente o non pubblicata. La proiezione disponibile contiene ID, stagione, avversaria, competizione, ufficialità, data/stato; non contiene risultato o eventi gara.

## Letture amministrative

Tutte le rotte admin, **incluse le letture**, richiedono `Authorization: Bearer <access_token>` e validazione backend di issuer, firma/JWKS, audience, scadenza e permessi. `platform:admin` è uno **scope provvisorio del codice attuale**, non un requisito del provider d'identità; il target è **OIDC/OAuth2 configurabile** per installazione. Non considerare il controllo di accesso della presentazione un'alternativa all'autorizzazione server-side. Gli ID token OIDC non sono credenziali API: un payload verificato che contiene claim di risposta come `nonce` o `at_hash` viene respinto con `401 invalid_access_token`.

| Metodo e percorso | Risultato |
| --- | --- |
| `GET /api/v1/admin/team` | Configurazione singleton, inclusa la bozza |
| `GET /api/v1/admin/seasons` | Array di `SeasonDto`, stagioni recenti prima |
| `GET /api/v1/admin/players` | Array di `PlayerDto`, ordinato stabilmente per nome |
| `GET /api/v1/admin/roster-memberships` | Array di `RosterMembershipDto`; filtri opzionali `seasonId` e `playerId` (UUID) combinabili |
| `GET /api/v1/admin/opponents` | Array di `OpponentDto` |
| `GET /api/v1/admin/competitions` | Array di `CompetitionDto`, con `seasonId` nullable per record legacy |
| `GET /api/v1/admin/competitions/{id}/participants` | Partecipanti della competizione e ID della squadra interna |
| `GET /api/v1/admin/matches` | Array di `MatchDto`, incluse bozze/non pubblicate e tutti gli stati; filtro opzionale `seasonId` (UUID) |
| `GET /api/v1/admin/matches/{id}/result` | `MatchResultDto`; `404 match_result_not_found` se assente |
| `GET /api/v1/admin/matches/{id}/events` | Array di `MatchEventDto`, ordinato per periodo, minuto, creazione e id |

Le query sconosciute o gli UUID non validi sono rifiutati con `400 request_validation_failed`. Le liste non hanno ancora paginazione: è una limitazione dell'implementazione preliminare, non una decisione di prodotto sul contratto definitivo.

## Scritture amministrative

**D4/W9 — Ripresa della stessa gara non conclusa con nuova sessione LIVE (18/11/2026; API NON implementata):** con precedente sessione conclusa, gara non sportivamente conclusa e nessun altro LIVE attivo, l'admin D2 può chiedere **esplicitamente e con motivazione** un nuovo LIVE sulla **stessa partita**. Acquisizione atomica di una **nuova sessione/prova di possesso**, senza riattivare la precedente. La chiusura LIVE manuale/automatica/forzata non implica automaticamente conclusione sportiva; la fine automatica da durata chiude soltanto la sessione. Stato, risultato, eventi, distinta, presenze e audit rimangono conservati. Il cronometro non avanza fra le sessioni e riprende dal tempo sportivo congelato alla precedente chiusura; le azioni offline vecchie sono soltanto materiale per riconciliazione. Gara conclusa: negare nuovo LIVE ordinario, consentendo normali correzioni admin. DTO, stati separati, idempotenza, audit, lock e gestione temporale sono contratti tecnici da implementare/testare; gli endpoint legacy non ne attestano la conformità.



**D4/W9 — Trasferimento volontario LIVE (APPROVATO 18/11/2026; API NON implementate):** prevedere richiesta **dal proprietario**, accettazione del destinatario autenticato D2 e verifica che **ogni comando locale sorgente pendente o in volo sia già sincronizzato, applicato e confermato dal backend**. In difetto nessuna modifica di proprietà. Commit **atomico** sulla medesima sessione senza pausa/riavvio e senza alterare dati. Fino al commit solo il vecchio client scrive; dopo solo il nuovo e le vecchie prove/retry sono respinte. Audit di richiesta/accettazione/esito. Sorgente indisponibile: stop d'emergenza, non takeover. DTO, endpoint, binding e fencing da definire e testare.



**D4/W9 — Ripristino del medesimo LIVE/client dopo riapertura (REQUISITO 18/11/2026, NON IMPLEMENTATO):** le API dovranno consentire al client iOS/PWA originario di recuperare **la sessione LIVE attiva già esistente** mediante prova di possesso della sessione/client **oltre al ruolo amministrativo D2**. Stesso account OIDC su dispositivo diverso non basta. Nessuna nuova sessione o reset di cronometro/dati: si legge stato autorevole e si sincronizzano eventuali operazioni offline iOS solo con ownership ancora valida. Se LIVE chiuso o revocato, rifiutare riacquisizione e replay sportivo; restano le API per caricamento a riconciliazione. La semplice disconnessione non rilascia ownership, ferma la fine LIVE automatica già configurata. Formato credenziale, protezione, endpoint/DTO, errori e test da progettare.

**D4/W9 — Contratto offline iOS (custodia parziale implementata; applicazione sportiva/ACK end-to-end NON implementati):** ogni riscontro correlabile a un ID di comando idempotente deve distinguere (a) **azione applicata e persistita** alla partita, (b) azione **accettata in modo durevole solo per riconciliazione amministrativa** perché LIVE cessato, (c) **nessuna conferma/azione rifiutata**. La custodia durevole (b) e la sua inbox admin read-only sono implementate; il suo ACK significa soltanto `acceptedForReconciliation`, non applicazione sportiva. (a) è implementata solo per gli eventi partita tramite la rotta dedicata descritta sotto; altre mutazioni restano escluse. Solo (a) e (b) autorizzano **quarantena della copia locale per 48 ore dalla conferma** e successiva eliminazione automatica; con (c) non avviare alcun TTL. (b) **non modifica la partita**. Il codice iOS può richiedere **automaticamente** il recupero dalla quarantena prima della pulizia, sospendendola, senza bypassare il blocco LIVE. Retry/recovery, copertura delle altre mutazioni e quarantena end-to-end restano da progettare e testare.

**D4/W9 — Primo ACK applicativo correlato (implementato: solo eventi partita):** `POST /api/v1/admin/live/commands/match-events` accetta `{commandId, matchId, kind: "match.event", payload: {kind, side, period, minute, playerId?, assistPlayerId?}}` con gli header `X-Live-Session-Id`, `X-Live-Client-Id`, `X-Live-Possession-Proof`. L'attore è esclusivamente l'admin D2 derivato dal token verificato; il `commandId` stabile viene persistito come `match_events.client_event_id` e la scrittura passa dallo stesso fence transazionale del lock globale. La risposta `{receiptId, commandId, sessionId, matchId, clientId, kind, status: "applied", receivedAt}` è restituita **solo dopo il commit**: `receiptId` è l'id della riga evento e `receivedAt` il suo `created_at` persistito, stabili sui retry. Primo invio `201`, retry identico `200`, stesso `commandId` con payload diverso `409 idempotency_key_conflict`, tuple session/client/proof o stato LIVE non validi `409 live_session_owner_required`. La rotta **non** aggiorna punteggio, cronometro, distinta né la coda di riconciliazione (`acceptedForReconciliation` resta un esito distinto). Punteggi, cronometro e distinte restano fuori da questa slice; il dispatcher iOS e la gestione della ricevuta sono ancora da collegare.

**D4/W9 — Requisito nuovo non implementato (18/11/2026):** operazione admin D2 per **terminazione forzata del LIVE anche da parte di un non proprietario**, con motivo obbligatorio, audit, chiusura e rilascio del lock atomici/idempotenti. **Nessuna cancellazione o reset dei dati già confermati dal backend** (tempi, punteggi, eventi, presenze, distinta, storico); le normali scritture amministrative si sbloccano solo dopo la terminazione. Le vecchie richieste della sessione revocata devono essere respinte; operazioni soltanto offline non sono presumibili registrate. Una disconnessione semplice non libera il lock. Nome rotta, DTO, codici errore, modello di recovery e **nuova sessione sulla gara non conclusa approvata funzionalmente (LIVE 3/3)**, contratto tecnico della ripartenza ancora da progettare; le rotte legacy sotto non ne attestano l'esistenza.

**REQUISITO FUTURO APPROVATO D4/W9 — LIVE esclusivo, 18/11/2026:** nelle stesse API protette un solo LIVE può essere attivo per installazione; durante il LIVE **soltanto la sessione titolare** può scrivere sulla partita (stato, cronometro, eventi, risultati, distinte, presenze, sostituzioni, correzioni). Ogni endpoint di modifica deve verificare **admin D2 + ownership LIVE** prima di scrivere, e non bastano le sole credenziali admin. Anche i merge provider sulla gara sono differiti fino al rilascio; letture admin/pubbliche consentite secondo D2/D6. Dopo il termine del LIVE tutti gli admin D2 possono correggere di nuovo. Ripristino automatico della stessa sessione/client **ora approvato**, ma identificatori/prove di possesso, eventuali lease e codici errore ancora da progettare; **trasferimento volontario APPROVATO**, protocollo non implementato; nessun takeover implicito. **Le rotte descritte sotto sono legacy e non provano l'esistenza del controllo esclusivo.**

| Metodo e percorso | Operazione |
| --- | --- |
| `PUT /api/v1/admin/team` | Salva branding e stagione corrente |
| `POST /api/v1/admin/team/publish` | Pubblica il branding (nome e stemma obbligatori) |
| `POST /api/v1/admin/seasons` | Crea una stagione |
| `POST /api/v1/admin/players` | Crea un giocatore |
| `POST /api/v1/admin/roster-memberships` | Aggiunge un periodo di appartenenza stagionale |
| `POST /api/v1/admin/roster-memberships/{id}/end` | Registra la fine di un'appartenenza |
| `POST /api/v1/admin/opponents` | Crea un'avversaria |
| `POST /api/v1/admin/competitions` | Crea competizione e partecipanti con selezione esplicita della squadra interna |
| `POST /api/v1/admin/matches` | Crea una gara legacy team/opponent oppure una gara W10 casa/trasferta non pubblicata |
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

- `PUT /api/v1/admin/matches/{id}/result` accetta `{ teamScore, opponentScore, reason? }` oppure `{ homeScore, awayScore, reason? }` (interi `0..99`) e risponde con `MatchResultDto`. La scrittura è transazionale: risultato, stato `completed`, `match_schedule_history` e `audit_events`. Una partita `cancelled` produce `409 cancelled_match_result_not_allowed`.
- `POST /api/v1/admin/matches/{id}/events` accetta `{ kind, side, period, minute, playerId?, assistPlayerId?, clientEventId? }`. `kind` è `goal|yellow_card|red_card`; `side` è `team|opponent`; `period` è `1|2`; `minute` è il minuto registrato **dentro il periodo** (`1..120`), non un clock assoluto normalizzato.
- Per eventi `team` il `playerId` è obbligatorio; per eventi `opponent` non è ammesso. L'assist è solo su un gol `team` e deve essere un giocatore diverso dal marcatore.
- `clientEventId` opzionale rende la creazione idempotente per partita: stesso payload → `200` con lo stesso evento; stesso identificativo con payload diverso → `409 idempotency_key_conflict`.
- Ordinamento amministrativo e pubblico: `(period, minute, created_at, id)`. Un evento al `1'` del secondo tempo precede un evento al `20'` del primo tempo.
- La proiezione pubblica espone partecipanti e `isOurTeam`, senza metadati di audit. `GET /api/v1/public/matches/{id}/scoreboard` risponde solo se squadra e partita sono pubblicate, la partita è `completed` e il risultato esiste; altrimenti `404 public_match_scoreboard_not_found`. Una gara fra terzi mostra il punteggio casa/trasferta e non eventi personali. Non espone `recordedBy`, `sourceKind`, `clientEventId`, audit o stato amministrativo.
- Il punteggio è autorevole e non viene derivato dagli eventi. Gli eventi registrati possono essere parziali: non vengono inventati marcatori, minuti, presenze o statistiche.

Distinte/partecipazione effettiva, correzioni multi-fonte e override, sincronizzazione iOS, statistiche aggregate, votazioni e contenuti restano fuori da questa slice. Per il contesto storico originale (non normativo dopo il refactor), cfr. `docs/archive/pre-refactor-platform/BACKEND-DATA.md` e `docs/archive/pre-refactor-platform/MVP-HANDOFF.md`; per lo snapshot tecnico iOS, `docs/decisions/ios/ADR-0008-platform-sync-and-source-hierarchy.md`. I requisiti attuali devono essere riconfermati dall'owner.

## Motore votazioni (slice additiva)

Il contratto runtime è definito in `packages/contracts/src/platform.ts`; la documentazione corrente descrive solo il codice realmente esposto, non le future capacità. Il precedente documento di fondazione è conservato in `docs/archive/reconciliation-2026-11-20/VOTING-ENGINE-FOUNDATION-legacy.md` come riferimento storico non normativo.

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

`PollCreateRequest` = `{ kind: 'potm'|'player_of_month'|'generic', title, description?, voteMode?: 'anonymous', matchId?, periodStart?, periodEnd?, coverImageUrl? }`. Il valore predefinito è `anonymous`. Una creazione con `named` riceve `400 poll_named_voting_not_supported`.

La bozza ammette 0–60 opzioni complessive di testo e giocatori. L'apertura manuale richiede 2–60 opzioni distinte e congela l'elenco, l'ordine e le etichette visualizzate nella stessa transazione. Le opzioni testuali hanno `playerId: null` nelle proiezioni e usano lo stesso ID di opzione per voti, conteggi e graduatoria. Nel sondaggio ordinario un'opzione testuale può risultare vincitrice. Nei riconoscimenti sportivi il testo partecipa alla graduatoria e solo i giocatori a pari merito al massimo effettivo sono designabili.

Codici di errore stabili: `poll_title_required`, `poll_potm_requires_match`, `poll_potm_forbids_period`, `poll_month_requires_period`, `poll_month_forbids_match`, `poll_period_invalid`, `poll_generic_forbids_context` (400); `poll_not_found`, `match_not_found` (404); `poll_status_conflict`, `poll_candidates_frozen`, `poll_candidates_insufficient`, `poll_candidates_count_invalid`, `poll_candidates_duplicated`, `poll_eligibility_unavailable`, `poll_match_not_official`, `poll_match_cancelled`, `poll_no_votes`, `poll_winner_not_top`, `poll_winner_selection_invalid` (409); `poll_winner_required`, `poll_winner_not_candidate`, `poll_winner_duplicated` (400).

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

POTM e Player of the Month usano ora suggerimenti amministrativi di idoneità **non bloccanti** da `poll-eligibility.ts`: per partita da dati di gioco disponibili, per periodo da gare con `played_on` effettivo, con avviso di informazioni incomplete. Il Core NON deve inventare presenze e NON può impedire la scelta espressa dall'Admin sulla sola assenza dei dati; l'eligibility definitiva richiede D5 actual participation. La copertura effettiva delle presenze dipende dal dominio delle distinte e dagli eventi di partecipazione; vedere `docs/CORE-LINEUPS-ELIGIBILITY-L1.md` come storia tecnica, non come vincolo di idoneità.

## Competition standings (I7 first slice)

Manual standings are stored as immutable revisions scoped by `(seasonId, competitionId)`. Saving a revision never publishes it; publication is a separate admin action. The public projection returns only the published snapshot and is also gated by the published team profile. Rows always contain the full manually supplied table, with one `isOurTeam: true` row whose `opponentId` is null; every other row must reference a stable existing `opponents.id`. Ranks, points, played, wins, draws, losses, goals for/against, classification, source reference and observation time are retained. No standings are inferred from match results and no provider polling or overwrite path is installed.

- `GET /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — latest revision, including unpublished state.
- `PUT /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — authenticated full-snapshot revision. Body: `expectedRevision`, `sourceReference`, `observedAt`, `classification` (`official|provisional`), and complete `rows`. `expectedRevision` is `0` for the first entry and prevents stale writes. A correction creates a new immutable revision and audit event.
- `POST /admin/v1/seasons/{seasonId}/competitions/{competitionId}/standings/publish` — authenticated `{ "revision": n }`; only the latest revision can be published.
- `GET /public/v1/seasons/{seasonId}/competitions/{competitionId}/standings` — complete table, only when a published snapshot and published team profile exist.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=home&opponentId=…` — only our row and the selected opponent row; returns 404 if either is unavailable.
- `GET /public/v1/standings/positions?seasonId=…&competitionId=…&scope=stats` — only our row.

All public results are bound to explicit season and competition IDs. Public responses omit revisions' actor, audit and unpublished-management state. Missing or ambiguous standings return 404 rather than synthesized values.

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
| `GET /api/v1/admin/live/state` | Snapshot coerente: sessione attiva o ultima terminata, partita, risultato persistito, `score` con provenienza/finalità, timeline eventi e ultimo checkpoint `clock` (null se mai registrato) |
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
- `POST /api/v1/admin/live/commands/match-clock` scrive in `live_match_clock_commands` e aggiorna `live_match_clock_state` (migrazione additiva `0014`) sotto la stessa verifica owner/advisory lock. Accetta **solo checkpoint in pausa** (`running:false`) con `period:1|2`, `elapsedSeconds:0..86400` e `expectedPreviousCommandId` uguale all'ultimo comando persistito (o `null` al primo checkpoint); un head obsoleto restituisce `409 live_clock_checkpoint_stale`. Il client misura il tempo trascorso con il proprio monotonic clock e invia il valore esplicito: `recordedAt` è l'ora server di ricezione e non viene usata per incrementare il tempo. Primo commit `201`; retry identico `200` con la stessa ricevuta; riuso del command ID con payload diverso `409 idempotency_key_conflict`. Il checkpoint resta consultabile dopo chiusura/terminazione della sessione e non viene azzerato da una nuova sessione sulla stessa partita.
- La rotta legacy `PUT /api/v1/admin/matches/{id}/result` conserva il comportamento documentato: registra il punteggio finale **e** conclude la partita, e azzera la provenienza `live_command` (la correzione esplicita ha precedenza sulle variazioni derivate dal LIVE).
- Non implementato: incremento automatico del punteggio a partire dagli eventi gol (il percorso esplicito è quello supportato), cronometro server in esecuzione o ripresa automatica (`running:true` non è supportato; non si estrapola il tempo da timestamp), tabellino/sostituzioni, handoff fra sessioni. Il punteggio LIVE non viene ancora esposto da una rotta pubblica dedicata: `GET /api/v1/public/matches/{id}/scoreboard` continua a richiedere una partita `completed`.

### Custodia dei comandi offline per riconciliazione (migrazione `0012`)

`POST /api/v1/admin/live/offline-commands` riceve un comando prodotto dalla coda offline iOS per una sessione **non più attiva** (chiusa dal proprietario o revocata d'emergenza) e lo conserva in `live_offline_commands` per la riconciliazione amministrativa. Semantica e limiti:

- La prova è quella originale della sessione: l'hash SHA-256 è confrontato in tempo costante con il record storico di `live_sessions`; `ownerSubject` arriva solo dal verifier, match e client devono coincidere. Non esiste alcun campo client per ruolo, attore o provenienza server.
- `commandId` (UUID stabile scelto dal client), `kind` (slug `[A-Za-z0-9._-]{1,80}`) e `payload` opaco (JSON canonico, massimo 8192 byte) sono gli unici dati del comando; `enqueuedAt` è metadato non attendibile.
- Ricevuta `201` = custodia durevole: `{ receiptId, commandId, sessionId, matchId, clientId, kind, status: "acceptedForReconciliation", receivedAt }`. **Non** significa applicazione sportiva: nessuna riga di `matches`, risultati, eventi o distinta viene toccata e nessun LIVE viene creato, rilasciato o trasferito.
- Idempotenza per `(sessionId, commandId)`: stesso contenuto → stessa ricevuta; stesso ID con contenuto diverso → `409 command_conflict`. Comando, audit e ricevuta sono committati insieme sotto lo stesso advisory lock globale; la ricevuta è restituita solo dopo `COMMIT`.
- Sessione ancora attiva → `409 live_session_active`: la riproduzione offline su un LIVE in corso richiederebbe il percorso apply-and-ack, **non implementato**, quindi il client mantiene la copia locale. Sessione inesistente → `404 session_not_found`; admin/client/partita/prova errati → `403 session_owner_mismatch`; body non valido o payload oltre limite → `400`.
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

Gap residui (nessuna dichiarazione di conformità D4/W9 completa):

- `resume` copre solo la verifica di titolarità e `offline-commands` solo la custodia durevole: applicazione dei comandi in coda (con esito `applied`), consultazione/risoluzione amministrativa della coda, ricarica di tempo/dati autorevoli, trasferimento volontario, ack offline iOS, lease/scadenze automatiche restano da implementare. Trasporto client e wiring UI della coda offline non sono implementati in questo backend. `/acquire` resta disabilitato di default (`LIVE_ACQUIRE_ENABLED=false`, `503 live_acquire_disabled`) fino a verifica end-to-end dei flussi client e dei gate PG16.
- Nessuna esposizione pubblica del LIVE e nessun aggiornamento live delle viste pubbliche.
- Test PostgreSQL 16 del fence e dell'ownership presenti come test d'integrazione ma **non eseguiti** nel sandbox dell'agente (socket loopback negato): restano gate owner.

## LIVE offline reconciliation custody (implemented; read-only admin inbox)

`POST /api/v1/admin/live/offline-commands` stores commands durably for later reconciliation and returns only `acceptedForReconciliation`; it does not apply a sporting change. The same custody ledger is exposed to authenticated D2 administrators through:

| Method and path | Behavior |
| --- | --- |
| `GET /api/v1/admin/live/offline-commands?matchId=<uuid>&limit=<1..100>&offset=<0..100000>` | Bounded, deterministic page ordered by server `receivedAt` then receipt ID. `matchId` is optional; default limit is 50 and offset 0. The response omits payload and credential/audit fields. `nextOffset` is null when the page has no further row or the bounded offset ceiling is reached. |
| `GET /api/v1/admin/live/offline-commands/{receiptId}` | On-demand detail for one receipt, including its opaque payload. Sensitive-named payload properties and bearer/JWT-shaped strings are redacted. |

Both reads require the configured admin token verifier and return only rows already in `live_offline_commands`. The displayed `acceptedForReconciliation` status is the durable custody receipt, not an `applied` state; an interface may present it as pending reconciliation. This is not a second queue or status authority. There is no resolution, edit, delete, transfer, auto-apply, or sporting mutation endpoint in this slice. Admin UI integration and end-to-end client acknowledgement remain unverified.

## LIVE partita — snapshot amministrativo di stato (19/11/2026)

`GET /api/v1/admin/live/state` richiede lo stesso bearer admin D2 verificato dalle altre rotte amministrative. Restituisce lo snapshot coerente della sessione attiva; in assenza di una sessione attiva, restituisce la più recente sessione terminata. Il payload include `session` (`sessionId`, `matchId`, `clientId`, stato e timestamp server), il DTO admin della partita, `recordedResult` e la timeline persistita `events` (ricevuta/command ID e timestamp della riga evento). Con nessuna sessione mai creata, sessione, partita e risultato sono `null`, gli eventi sono `[]`.

`recordedResult` è esclusivamente la riga corrente di `match_results`; **non** è calcolato dagli eventi goal. La timeline non aggiorna né il punteggio. `clock` è esplicitamente `null`: finché non esiste uno stato cronometro server persistito, il server non stima né ricostruisce il tempo da orologi client, eventi o timestamp di avvio. Lo snapshot è read-only e non contiene possession proof né hash; può essere ricaricato dopo refresh/crash per recuperare sessione, dati partita persistiti ed eventi. Le letture sono raccolte in una transazione `REPEATABLE READ READ ONLY`.

Questa slice non aggiunge scritture di punteggio/cronometro, apertura di LIVE o ACK per comandi diversi da `match.event`. Restano da integrare e verificare client-side: distinta e sostituzioni, handoff, gestione autoritativa del cronometro/punteggio secondo le regole sportive approvate e percorso di ripresa con nuova sessione sulla stessa gara non conclusa.


Le API riconoscimenti manuali si trovano su `/admin/v1/recognitions`, con lettura pubblica dei soli riconoscimenti pubblicati su `/public/v1/recognitions`. Sono supportate creazione, pubblicazione, rettifica, revoca e consultazione audit. Per i periodi la pubblicazione registra uno snapshot delle gare concluse con data effettiva nel periodo. `matchScopeStatus: incomplete_dates` segnala che esistono gare concluse senza data effettiva. Le API admin `GET/PUT /api/v1/admin/matches/{id}/played-date` leggono o rettificano la data `playedOn`, con motivazione e audit.