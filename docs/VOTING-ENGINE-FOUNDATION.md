# Motore votazioni — slice fondazionale (Core)

**Stato:** IMPLEMENTATO e TESTATO localmente su branch `core/voting-foundation` (slice additiva, non pubblicata, non distribuita).
**Perimetro:** `apps/api/`, `packages/contracts/`, `db/migrations/0003-voting-polls.sql`, test Core pertinenti.
**Requisiti di riferimento:** `docs/platform/PUBLIC-WEB.md` (voci navbar, pagina Votazioni, regole di voto e privacy) e `docs/platform/BACKEND-DATA.md` («Votazioni e classifiche», premi ufficiali APPROVATI). Nessuna precedenza o regola di prodotto è stata inventata oltre quanto ivi approvato.

Questa slice introduce un **unico motore** condiviso da POTM, Player of the Month e sondaggi generici. Non introduce statistiche, non calcola premi e non decide automaticamente un vincitore.

## 1. Modello dati (migrazione additiva `0003-voting-polls.sql`)

Nessuna tabella preesistente è alterata.

| Tabella | Ruolo |
| --- | --- |
| `polls` | Testata del sondaggio: `kind`, `title`, `description`, `status`, `vote_mode`, contesto (`match_id` oppure `period_start`/`period_end`), finestra (`opens_at`/`closes_at`), `candidates_frozen_at`, `closed_at`, `announced_at`, `cover_image_url`, autore |
| `poll_candidates` | Candidature confermate, con `sort_order` stabile e congelamento all'apertura |
| `poll_votes` | Un voto per coppia (`poll_id`, `voter_key_hash`); `voter_name` solo per sondaggi `named` |
| `poll_winners` | Vincitori annunciati manualmente; più righe = vittoria condivisa |

Vincoli dichiarativi applicati dal database (non solo dal service layer):

- `polls_kind_context_valid`: POTM richiede `match_id` e vieta il periodo; Player of the Month richiede il periodo e vieta `match_id`; `generic` vieta entrambi.
- `polls_period_valid`, `polls_window_valid`: intervallo coerente e `closes_at > opens_at`.
- `polls_announced_at_required`, `polls_frozen_implies_opened`: uno stato non può essere raggiunto senza i relativi timestamp.
- `UNIQUE (poll_id, voter_key_hash)`: garanzia strutturale di un solo voto per browser/sondaggio.
- `UNIQUE (poll_id, player_id)` su `poll_candidates`, `UNIQUE (poll_id, candidate_id)` su `poll_winners`.

## 2. Macchina a stati

`draft → open → closed → announced`, con `cancelled` raggiungibile da `draft`, `open` e `closed`.

| Transizione | Endpoint | Precondizioni |
| --- | --- | --- |
| create | `POST /api/v1/admin/polls` | Contesto coerente col `kind` |
| candidates | `PUT /api/v1/admin/polls/{id}/candidates` | Solo in `draft`; 2..60 candidati distinti; idoneità verificata |
| open | `POST /api/v1/admin/polls/{id}/open` | `draft`, almeno 2 candidati; congela le candidature |
| close | `POST /api/v1/admin/polls/{id}/close` | `open` |
| announce | `POST /api/v1/admin/polls/{id}/announce` | `closed` (o `open` con finestra scaduta, chiuso automaticamente con audit); vincitori dalla testa della classifica |
| cancel | `POST /api/v1/admin/polls/{id}/cancel` | `draft`/`open`/`closed`; motivo facoltativo |

Conflitti di stato → `409 poll_status_conflict`; candidature modificate dopo l'apertura → `409 poll_candidates_frozen`.

`announce` registra i vincitori ma **non modifica i voti**: non esiste alcun percorso che riscrivi i conteggi.

### Policy di annuncio (codifica della regola approvata)

La specifica di prodotto ammette, in caso di pareggio al primo posto, tre esiti: nuovo sondaggio di spareggio collegato all'originale, scelta di **uno** dei pari merito, oppure **vittoria condivisa** di tutti i pari merito. Il backend accetta esattamente questi esiti e nessun altro:

| Situazione | Esito |
| --- | --- |
| Nessun voto registrato | `409 poll_no_votes` — un sondaggio senza voti non ha un vincitore; si annulla |
| Vincitore richiesto fuori dalla testa della classifica (incluso 0 voti con altri candidati votati) | `409 poll_winner_not_top` |
| Sottoinsieme stretto di un pareggio a ≥3 (es. 2 su 3 pari merito) | `409 poll_winner_selection_invalid` |
| Un solo leader, e richiesto proprio lui | accettato |
| Pareggio, e richiesto uno solo dei pari merito | accettato (scelta admin, voti intatti) |
| Pareggio, e richiesti **tutti** i pari merito | accettato (vittoria condivisa, N righe in `poll_winners`) |

Non esiste alcun flag di override o forzatura: l'unica via per correggere un annuncio errato è operativa e passa da una nuova operazione amministrativa esplicita, che questa slice non introduce. La decisione è tracciata in audit insieme allo **snapshot della classifica** su cui è stata presa, così è verificabile a posteriori.

## 3. Idoneità delle candidature POTM / Player of the Month

Requisito approvato: sono idonei soltanto i giocatori **presenti nella distinta** della partita collegata (POTM) o nelle distinte del periodo (Player of the Month), escluse le amichevoli.

**Gap dichiarato:** il modello dati attuale non contiene ancora la distinta/lineup (arriva con la slice partecipazioni). Questa slice **non inventa candidature**: per `kind != generic` la selezione candidati fallisce chiusa con `409 poll_eligibility_unavailable`. Per POTM è inoltre verificato che la partita esista (`404 match_not_found`), sia ufficiale (`409 poll_match_not_official`) e non annullata (`409 poll_match_cancelled`).

Conseguenza operativa: **i sondaggi POTM e Player of the Month non sono utilizzabili in produzione finché la distinta non è modellata**; i sondaggi generici sono pienamente operativi. Il gate di idoneità è posto sulla selezione delle candidature (non sull'apertura) perché è lì che si potrebbe introdurre un candidato non idoneo: nessuna candidatura POTM/POM può essere persistita.

## 3-bis. Gate di pubblicazione della squadra

L'intera superficie pubblica delle votazioni (elenco, dettaglio e voto) è soggetta a `team_profile.published_at`, come già accade per squadra, rosa, partite e scoreboard. Con la squadra in bozza, elenco e dettaglio rispondono `404 public_team_not_found` e il voto è rifiutato con lo stesso codice, senza emettere cookie e senza scrivere alcun ballot. Il codice è identico a quello di una risorsa inesistente, quindi non rivela l'esistenza di sondaggi non ancora pubblicati.

Il cookie `mp_voter` viene emesso **solo** quando un voto è effettivamente registrato: una richiesta rifiutata non crea identità nel browser.

## 4. Identità del votante e privacy

- Il client riceve un cookie `mp_voter` opaco (UUID casuale, `HttpOnly`, `SameSite=Lax`, `Path=/`, 1 anno, `Secure` quando la richiesta è HTTPS). Non contiene identità, sessione o dati personali.
- Il backend memorizza **solo** `sha256(voter_key)` in `voter_key_hash char(64)`. Il valore in chiaro non è persistito, non è leggibile tramite API e non è ricostruibile.
- Seconda votazione con lo stesso identificativo → `409 poll_already_voted`, garantito dal vincolo `UNIQUE` anche in caso di richieste concorrenti.
- Il nome del votante è obbligatorio per `voteMode = named` (`400 poll_voter_name_required`) e vietato per `anonymous` (`400 poll_voter_name_not_allowed`). Rimane visibile **solo** all'admin (`GET /api/v1/admin/polls/{id}/votes`).
- Rate limit applicativo: 20 tentativi/minuto per chiave di rete (IP del client risolto secondo `TRUST_PROXY`), con risposta uniforme `429 poll_rate_limited`.
- Dietro un reverse proxy il backend non si fida di `X-Forwarded-*` finché `TRUST_PROXY` non elenca il CIDR del proxy: in quel caso il rate limit degenera in un bucket unico e il cookie non riceve `Secure`. Contratto di deployment in `docs/OPERATIONS.md`.
- `source_kind = admin_entry` e `created_by` non sono esposti nelle proiezioni pubbliche.

## 5. Proiezioni pubbliche

- Elenco pubblico (`GET /api/v1/public/polls`) e dettaglio (`GET /api/v1/public/polls/{id}`): solo stati `open`, `closed`, `announced`. `draft` e `cancelled` → `404 public_poll_not_found`.
- In `open` e `closed` la risposta contiene candidati ma **nessun conteggio**: `results: []`, `winners: []`, `totalVotes: 0`. Nessun leak di andamento live.
- Solo in `announced` vengono esposti `results` (voti e quota normalizzata) e `winners`.
- La proiezione pubblica non contiene campi amministrativi (autore, audit, hash del votante, nomi dei votanti).

### Finestra di voto scaduta

Se `closes_at` è trascorso il sondaggio è **effettivamente chiuso** anche se nessun admin ha ancora eseguito `close`. La proiezione pubblica (`status`) riporta `closed` e nessun conteggio, così l'interfaccia non offre un form che l'API rifiuterebbe. È un calcolo di sola lettura: nessun `GET` scrive sul database.

La transizione viene registrata solo dalla prima mutazione successiva (tipicamente `announce`), che chiude il sondaggio e scrive un evento di audit `poll_auto_close` con `closed_at` derivato da `closes_at`. Un voto oltre la finestra resta `409 poll_not_open`.

Il passaggio è **autonomo e idempotente**:

- gira in una transazione dedicata, **committata prima** della validazione dell'annuncio. Un annuncio rifiutato (`409 poll_winner_not_top`, `poll_no_votes`, `poll_winner_selection_invalid`) non può quindi annullare la chiusura: il sondaggio resta persistito `closed` con il suo evento di audit.
- l'`UPDATE` è condizionato (`status = 'open' AND closes_at <= now()`), quindi è il punto di serializzazione: due annunci concorrenti, o un annuncio in corsa con un `close` manuale, producono **una sola** chiusura e **una sola** riga `poll_auto_close`. Ripetere la richiesta non duplica l'audit.
- dopo la chiusura automatica il sondaggio è `closed` ma **non** annunciato: `results`, `winners` e `totalVotes` restano vuoti finché un annuncio valido non riesce, come per qualsiasi chiusura manuale.
- nessun `GET` scrive: finché non arriva una mutazione, lo stato persistito resta `open` e solo la proiezione pubblica lo presenta come `closed`.

**Non implementato in questa slice** (richiede la slice statistiche): il riepilogo pubblico delle statistiche del candidato mostrato durante il voto. Finché non esiste, la UI non deve inventare numeri.

## 6. Audit

Ogni transizione produce una riga in `audit_events` (`entity_type = 'poll'`, `source_kind = 'admin_entry'`, `actor_subject` dell'admin, `changes` prima/dopo): `poll_create`, `poll_candidates_replace`, `poll_open`, `poll_close`, `poll_announce`, `poll_cancel`.

`poll_votes` non è oggetto di audit per singolo voto (dato personale a basso valore probatorio): i conteggi sono ricostruibili e la tabella è la fonte. Questa scelta è deliberata e va riesaminata se in futuro servirà un registro anti-frode.

## 7. Concorrenza e integrità

- Ogni operazione è transazionale. Le transizioni di ciclo di vita prendono `SELECT ... FOR UPDATE` sulla riga `polls`, quindi si serializzano fra loro (nessun doppio `open`, nessun voto durante un `close`).
- Il voto prende `SELECT ... FOR SHARE`: i votanti concorrenti **non** si accodano l'uno sull'altro, ma restano bloccati da `close`/`announce`/`cancel` in corso. Il lock condiviso è sufficiente perché il vincolo di unicità è applicato dal database.
- `closes_at` è verificato al momento del voto; un sondaggio scaduto o non più `open` rifiuta con `409 poll_not_open`.

## 8. Coordinamento con la slice statistiche (contratto di confine)

Il conteggio dei riconoscimenti (POTM / Player of the Month vinti) **appartiene alla slice statistiche**, non a questo motore. Regole di integrazione concordate:

1. La fonte per un riconoscimento derivato da votazione è **una riga di `poll_winners` per vincitore**. Una vittoria condivisa produce N righe e vale N riconoscimenti: non aggregare con `count(DISTINCT poll_id)`.
2. Un riconoscimento storico assegnato senza votazione (ammesso dalla policy approvata) **non** deve essere rappresentato come sondaggio fittizio: richiede una tabella dedicata (`award_assignments` o equivalente) nella slice statistiche. Finché non esiste, il conteggio pubblico dei premi copre solo i premi derivati da sondaggio e va etichettato di conseguenza.
3. Nessuna doppia conteggio: se in futuro un premio potrà essere insieme importato e votato, la chiave di deduplicazione è (`award_kind`, contesto, `player_id`), non il `poll_id`.
4. Le statistiche **non** devono leggere `polls.status` per dedurre la partecipazione dei giocatori: la presenza in campo resta competenza della slice partecipazioni. Questo motore non produce presenze, minuti o statistiche.
5. Il periodo del Player of the Month è persistito esplicitamente (`period_start`/`period_end`) e non è derivato dalle date delle partite: la selezione delle distinte idonee (con data effettiva di svolgimento e recuperi) resta a carico della slice statistiche.

## 9. Limiti noti e prossimi gate

| Limite | Effetto | Gate |
| --- | --- | --- |
| Distinta/lineup non modellata | POTM e Player of the Month non possono avere candidati | Slice partecipazioni |
| Nessuna tabella premi storici | Riconoscimenti senza sondaggio non rappresentabili | Slice statistiche (`award_assignments`) |
| Statistiche candidato nel voto | UI senza riepilogo numerico | Slice statistiche |
| Rate limit in memoria per processo | Non distribuito fra repliche | Valutazione Infra/Redis, non richiesto ora |
| Nessuna correzione/annullamento voto | Un voto errato non è modificabile | Da decidere col prodotto (richiede una nuova operazione amministrativa esplicita, non implicita) |
| Nessuna revoca di un annuncio | Un annuncio errato resta tale finché non si definisce un'operazione esplicita | Da decidere col prodotto; nessun override silenzioso implementato |
| `TRUST_PROXY` non ancora impostato in staging | Rate limit condiviso e cookie senza `Secure` finché Infra non configura il CIDR del proxy | Gate Infra (contratto in `docs/OPERATIONS.md`) |
| Nessuna pubblicazione programmata automatica | `open`/`close` sono azioni admin esplicite | Coerente con «pubblicazione esplicita» |

## 10. Evidenze di test

- **Unit** (`apps/api/test/unit/polls.test.ts`, 17 test): contesto per `kind`, nomi votante, hash della chiave, limiti e duplicati candidati, vincitori, quote, finestra di voto, normalizzazione `closes_at`, stato effettivo per finestra scaduta, nessun conteggio pubblico prima dell'annuncio, `draft`/`cancelled` mai pubblici, policy di annuncio (zero voti, non-leader, sottoinsieme stretto di un pareggio, vittoria condivisa).
- **Unit proxy** (`apps/api/test/unit/trust-proxy.test.ts`, 9 test): `TRUST_PROXY` assente vuoto/non fidato, rifiuto di `true`/`*`/`all`/`/0`, CIDR e hop validi, header spoofati da peer non fidato, `Secure` propagato solo da peer fidato, 21 client distinti dietro proxy fidato fuori dal bucket condiviso contro il collasso senza trust.
- **Unit gate pubblicazione** (`apps/api/test/unit/polls-publication.test.ts`, 4 test): elenco, dettaglio e voto con squadra in bozza → `404 public_team_not_found`, nessun cookie, squadra pubblicata → superficie raggiungibile.
- **Integrazione PostgreSQL 16 reale** (`apps/api/test/integration/polls.test.ts`, 4 test): ciclo completo generico con doppio voto `409` e race concorrente a un solo ballot; 401/403 admin; POTM su amichevole e idoneità `409 poll_eligibility_unavailable`; bozza non pubblica; annuncio che espone i risultati; audit completo; persistenza del solo digest; gate di pubblicazione squadra prima/dopo; finestra scaduta letta come `closed` con voto `409`, nessuna mutazione da `GET`, `poll_auto_close` scritto alla prima mutazione; chiusura automatica **persistita anche quando l'annuncio viene rifiutato** (vincitore non in testa e sondaggio a zero voti), con un solo evento di audit, retry che non duplica e annuncio valido che prosegue; race di due annunci concorrenti con una sola chiusura e un solo annuncio; policy di annuncio end-to-end (zero voti, non-leader, pareggio a 3 con sottoinsieme rifiutato, vittoria condivisa con voti intatti).
- **Suite esistenti**: nessuna regressione; `pnpm check` esegue build, typecheck e test unitari, le asserzioni di migrazione dei test integrazione C2 sono aggiornate a `0001+0002+0003`.
