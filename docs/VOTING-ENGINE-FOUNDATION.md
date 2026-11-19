# Motore votazioni — slice fondazionale (Core)

**Stato:** IMPLEMENTATO e TESTATO localmente su branch `core/voting-foundation` (slice additiva, non pubblicata, non distribuita).
**Perimetro:** `apps/api/`, `packages/contracts/`, `db/migrations/0003-voting-polls.sql`, test Core pertinenti.
**Fonti storiche usate quando la slice fu progettata (NON normative dopo il refactor):** `docs/archive/pre-refactor-platform/PUBLIC-WEB.md` (voci navbar, pagina Votazioni, regole di voto e privacy) e `docs/archive/pre-refactor-platform/BACKEND-DATA.md` («Votazioni e classifiche», vecchie approvazioni). Questo documento descrive ciò che la slice ha implementato o testato; **non** convalida nuovamente i requisiti del prodotto. Le nuove decisioni vanno acquisite tramite revisione esplicita dell'owner.

**Avviso di disallineamento con le decisioni W4 vigenti (16/11/2026):** la presente descrizione della slice fondazionale è **storica/tecnica, non normativa**. La fonte normativa è la specifica funzionale corrente approvata dall'owner (sezione votazioni), esterna a questo repository pubblico; prima di implementare occorre ottenere il relativo brief aggiornato e approvato. L'owner ha approvato **sondaggi con opzioni testuali e/o riferimenti a giocatori, anche mescolati**, non solo `player_id`; e per **l'idoneità MVP ai riconoscimenti** ha approvato suggerimenti basati sulla **partecipazione effettiva registrata** alla partita o ad almeno una gara del periodo, **con avviso non bloccante se i dati mancano** e selezione amministrativa esplicita e tracciata. **L'implementazione attuale non è ancora allineata:** `db/migrations/0003-voting-polls.sql` richiede `poll_candidates.player_id NOT NULL`; `apps/api/src/platform/poll-eligibility.ts` applica blocchi `409` se mancano le lineup o l'idoneità derivata da lineup, anziché avviso + override. La sezione 3 qui sotto documenta una **precedente policy ora superata**, e i risultati dei test storici attestano quella slice, non la conformità alle decisioni nuove. Nessuna modifica a contratti, DB, test o runtime è implicata da questo avviso; verifiche e correzioni richiedono una slice tecnica separata.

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

**RETTIFICA W4 — LIMITI OPZIONI (17/11/2026; decisione funzionale 2/3):** le bozze possono avere **0–60 opzioni**; l'**apertura effettiva** manuale o programmata richiede **2–60 opzioni distinte e valide**, contando allo stesso modo giocatori e testi, anche insieme. La precondizione legacy `2..60` dell'endpoint `candidates` **non è più requisito per salvare una bozza incompleta**: il minimo due vale solo per aprire. Le righe sottostanti descrivono il motore storico e **non** provano il supporto effettivo alle bozze con 0/1 opzioni o alle aperture programmate. Nessun codice/DB/test aggiornato.

`draft → open → closed → announced`, con `cancelled` raggiungibile da `draft`, `open` e `closed`.

**CONFERMA FUNZIONALE W4 (17/11/2026; senza variazioni di codice):** l'admin può annullare un sondaggio in bozza, aperto o chiuso solo se **nessun risultato o vincitore è mai stato pubblicato**. `cancelled` è **stato finale**, senza riapertura, voti ulteriori, pubblicazione di conteggi o vincitori; per una nuova votazione creare una nuova istanza. I voti pseudonimi precedenti non si eliminano all'annullamento, ma restano per la **retention approvata di 3 mesi**, con decorrenza tecnica per annullamento da stato aperto da definire; gli audit rimangono secondo policy distinta. L'endpoint `cancel` e lo stato `cancelled` storici sono compatibili col principio, **ma i gate, le race, il cleanup e i contratti aggiornati W4 non risultano verificati in questa sede**. I paragrafi successivi descrivono codice legacy, non un contratto certificato conforme.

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

**RETTIFICA W4 — PARITÀ TESTO/GIOCATORE AL PRIMO POSTO (17/11/2026; prevale la specifica root):** nella votazione per un riconoscimento personale, se testo e uno/più giocatori sono primi a pari voti, tutti mantengono la **prima posizione condivisa** nel risultato del sondaggio. L'admin può designare **uno/tutti i giocatori primi pari merito** o **non assegnare il premio**. Non premiare l'opzione testuale come persona né promuovere giocatori con meno voti. I risultati completi mostrano il pareggio; «solo vincitore» è consentito solo con una designazione effettiva e non cambia i conteggi. Un riconoscimento amministrativo esterno non è un esito della votazione. La logica legacy `poll_winners`/`player_id` non è prova di conformità; nessuna modifica di endpoint, DB o test autorizzata.

**RETTIFICA W4 — OPZIONE TESTUALE PIÙ VOTATA IN RICONOSCIMENTO (17/11/2026):** la specifica vigente consente opzioni testuali miste a riferimenti dei giocatori. Se una scelta testuale supera i candidati giocatori nella votazione collegata a un premio, **non trasformare il testo in vincitore/persona premiata né promuovere automaticamente il primo giocatore classificato sotto di essa**. Conservare graduatoria e voti, consentire il **non conferimento** del riconoscimento e, a scelta admin, la **pubblicazione dei risultati completi**; un'eventuale attribuzione admin di un riconoscimento è un'operazione distinta, con provenienza propria. Il caso di parità al primo posto fra testo e giocatore è ora regolato dalla decisione W4 del 17/11/2026: scelta admin fra uno/tutti i giocatori primi pari merito o nessun riconoscimento, senza alterare la graduatoria reale. La logica storica di `announce`/`poll_winners` e della sola candidatura `player_id` non costituisce un contratto valido per questa scelta. **Nessun aggiornamento tecnico o test effettuato**.

**RETTIFICA W4 SU POSIZIONI PARI MERITO (17/11/2026; specifica di root prevalente):** le posizioni successive al primo si assegnano per conteggio decrescente, con pari merito sulla **stessa posizione** e **ranking da competizione**, es. **15, 10, 10, 6 voti → 1°, 2°, 2°, 4°**. Nessun intervento admin sui posti inferiori. La precedente decisione admin sul primo posto resta in vigore; zero voti complessivi non è un pareggio da risolvere. Questa è una decisione documentale: non è stata verificata una proiezione tecnica della graduatoria né sono stati aggiornati endpoint/test.

**RETTIFICA W4 SU VALIDITÀ (17/11/2026; normativa nella specifica di root):** non esistono nell'MVP schede bianche/voti nulli impliciti. Il voto è valido solo se esprime **una preferenza per una singola opzione valida ed effettivamente appartenente al sondaggio**; una richiesta senza opzione, con opzione inesistente/estranea/non valida o con più scelte **non deve inserire ballot, consumare il voto o alterare conteggi**. «Nessuno dei precedenti» può essere una **normale opzione testuale esplicitamente configurata dall'admin prima dell'apertura** e viene conteggiata come tale, senza semantica speciale di voto nullo. I contratti e test riportati in questa descrizione tecnica sono storici e non provano che l'attuale runtime implementi già l'intero comportamento funzionale aggiornato.

**RETTIFICA W4 (17/11/2026, prevale sulla tabella legacy seguente):** un sondaggio concluso con **zero voti** non può designare vincitori tramite votazione e non rappresenta una parità al primo posto. L'admin può tuttavia scegliere di **non pubblicare** oppure di **pubblicare i risultati completi con tutti i conteggi a zero**, senza annullamento obbligatorio. La riga sotto `409 poll_no_votes — si annulla` descrive un vecchio comportamento tecnico non più normativo nella parte che impone l'annullamento o non consente la pubblicazione di un risultato a zero. La via «solo vincitore» rimane vietata quando non esistono voti. Un riconoscimento amministrativo resta distinto dall'esito della votazione. L'eventuale modifica di endpoint/schema/test non è stata effettuata né autorizzata.

La specifica di prodotto ammette, in caso di pareggio al primo posto, tre esiti: nuovo sondaggio di spareggio collegato all'originale, scelta di **uno** dei pari merito, oppure **vittoria condivisa** di tutti i pari merito. Il backend accetta esattamente questi esiti e nessun altro:

| Situazione | Esito |
| --- | --- |
| Nessun voto registrato | `409 poll_no_votes` — un sondaggio senza voti non ha un vincitore; si annulla |
| Vincitore richiesto fuori dalla testa della classifica (incluso 0 voti con altri candidati votati) | `409 poll_winner_not_top` |
| Sottoinsieme stretto di un pareggio a ≥3 (es. 2 su 3 pari merito) | `409 poll_winner_selection_invalid` |
| Un solo leader, e richiesto proprio lui | accettato |
| Pareggio, e richiesto uno solo dei pari merito | accettato (scelta admin, voti intatti) |
| Pareggio, e richiesti **tutti** i pari merito | accettato (vittoria condivisa, N righe in `poll_winners`) |

**Descrizione storica della slice, SUPERATA IN PARTE dalla decisione W4 del 17/11/2026:** questa implementazione non prevede un'operazione di correzione dell'annuncio, ma ora il requisito funzionale **APPROVA una rettifica amministrativa esplicita**, anche post-pubblicazione, della **designazione del vincitore** nel rispetto dei voti reali e delle regole W4 (non un override arbitrario dei voti), e dei **riconoscimenti assegnati manualmente**. La rettifica registra prima/dopo, autore, motivazione e timestamp; il dato corrente va mantenuto con audit storico, senza richiedere versionamento completo. I conteggi e i singoli voti non cambiano. Questa rettifica **non è stata implementata o testata** nella slice legacy. La decisione originale di annuncio è tracciata in audit insieme allo **snapshot della classifica** su cui è stata presa.

## 3. Idoneità delle candidature POTM / Player of the Month

**Requisito storico della slice, SUPERATO dalla specifica W4 del 16/11/2026:** erano considerati idonei soltanto i giocatori **presenti nella distinta** della partita collegata (POTM) o nelle distinte del periodo (Player of the Month), escluse le amichevoli.

**Gap dichiarato all'epoca della slice (non aggiornato allo stato attuale delle lineup):** il modello dati di allora non conteneva ancora la distinta/lineup (arriva con la slice partecipazioni). Questa slice **non inventa candidature**: per `kind != generic` la selezione candidati fallisce chiusa con `409 poll_eligibility_unavailable`. Per POTM è inoltre verificato che la partita esista (`404 match_not_found`), sia ufficiale (`409 poll_match_not_official`) e non annullata (`409 poll_match_cancelled`).

**Conseguenza operativa storica di quella slice (SUPERATA come requisito MVP):** i sondaggi POTM e Player of the Month non erano utilizzabili finché la distinta non fosse stata modellata; i sondaggi generici sono pienamente operativi. Il gate di idoneità è posto sulla selezione delle candidature (non sull'apertura) perché è lì che si potrebbe introdurre un candidato non idoneo: nessuna candidatura POTM/POM può essere persistita.

## 3-bis. Gate di pubblicazione della squadra

L'intera superficie pubblica delle votazioni (elenco, dettaglio e voto) è soggetta a `team_profile.published_at`, come già accade per squadra, rosa, partite e scoreboard. Con la squadra in bozza, elenco e dettaglio rispondono `404 public_team_not_found` e il voto è rifiutato con lo stesso codice, senza emettere cookie e senza scrivere alcun ballot. Il codice è identico a quello di una risorsa inesistente, quindi non rivela l'esistenza di sondaggi non ancora pubblicati.

**NOTA DI DISALLINEAMENTO W4 (16/11/2026):** l'attuale comportamento descritto qui sotto (emissione del cookie solo quando il voto è già registrato) è **storico e non più conforme alla specifica vigente**: l'MVP approvato richiede che il backend abbia già ricevuto dal browser un cookie pseudonimo valido **prima di accettare e contare il voto**. In caso di cookie non conservabile/reinviabile, il voto va rifiutato con messaggio chiaro e senza fallback IP, fingerprinting o account. L'inizializzazione può essere invisibile al votante in un precedente scambio tecnico. La migrazione del flusso, dei test e dei contratti richiede intervento tecnico separato; la presente rettifica modifica solo la documentazione.

Il cookie `mp_voter` viene emesso **solo** quando un voto è effettivamente registrato: una richiesta rifiutata non crea identità nel browser (comportamento legacy, SUPERATO come requisito funzionale).

## 4. Identità del votante e privacy

**RETTIFICA RETENTION W4 (17/11/2026; solo documentazione):** la specifica di root ha approvato **3 mesi di conservazione a partire dall'ultima chiusura effettiva del sondaggio**, durata definitiva confermata dall'owner per i **singoli ballot e le chiavi/pseudonimi di voto**, con calcolo delle scadenze e cleanup da progettare. I risultati aggregati e lo storico davvero anonimi possono permanere senza una scadenza automatica, rispettando sempre la scelta amministrativa di non pubblicare risultati o vincitori. Le descrizioni storiche di `poll_votes` come fonte esclusiva del conteggio e l'attuale assenza di pulizia programmata sono **gap tecnici da colmare** in una futura slice: conteggi storici non devono sparire al momento della pulizia e le riaperture tardive hanno limitazioni note. Nessun cambiamento al codice, allo schema DB o ai test è stato eseguito per questa decisione.

**NUOVA RETTIFICA W4 (17/11/2026, decisione normativa nella specifica di root):** l'identificatore e il cookie sono **distinti per singolo sondaggio** e la scadenza prevista è **15 giorni dopo la chiusura effettiva** della votazione, con limiti best-effort per riaperture tardive e rinnovi tecnici da definire. Il cookie **globale** `mp_voter` con **Max-Age fisso 365 giorni**, descritto in questa documentazione storica e presente nel codice `apps/api/src/platform/polls.ts` / `routes.ts`, è **SUPERATO come requisito**. Le sezioni seguenti descrivono il comportamento tecnico del codice legacy, non l'implementazione del nuovo contratto. Nessuna modifica a codice o DB è stata eseguita per questa decisione.

**RETTIFICA DOCUMENTALE W4 (16/11/2026):** la specifica funzionale vigente approvata dall'owner (da acquisire tramite brief corrente, senza dipendere da documenti privati esterni al repository) approva **solo risultati aggregati** nelle API amministrative e **nessuna lettura applicativa dei singoli voti o del legame fra identificatore pseudonimo e preferenza**. Le righe storiche sotto, fra cui la modalità `named` con `voter_name` e la route `GET /api/v1/admin/polls/{id}/votes`, descrivono **codice legacy disallineato** e **non sono requisiti approvati per l'MVP**. I dati tecnici necessari a deduplicazione, conteggio e integrità restano conservabili internamente in modo protetto; l'adeguamento di modello, endpoint e test è una **slice futura**, non una modifica effettuata con questa rettifica. Durata/cancellazione e requisiti privacy/ePrivacy sono ancora da validare prima del rilascio.

- Il client riceve un cookie `mp_voter` opaco (UUID casuale, `HttpOnly`, `SameSite=Lax`, `Path=/`, 1 anno, `Secure` quando la richiesta è HTTPS). Non contiene identità, sessione o dati personali.
- Il backend memorizza **solo** `sha256(voter_key)` in `voter_key_hash char(64)`. Il valore in chiaro non è persistito, non è leggibile tramite API e non è ricostruibile.
- Seconda votazione con lo stesso identificativo → `409 poll_already_voted`, garantito dal vincolo `UNIQUE` anche in caso di richieste concorrenti.
- Il nome del votante è obbligatorio per `voteMode = named` (`400 poll_voter_name_required`) e vietato per `anonymous` (`400 poll_voter_name_not_allowed`). Rimane visibile **solo** all'admin (`GET /api/v1/admin/polls/{id}/votes`).
- Rate limit applicativo: 20 tentativi/minuto per chiave di rete (IP del client risolto secondo `TRUST_PROXY`), con risposta uniforme `429 poll_rate_limited`.
- Dietro un reverse proxy il backend non si fida di `X-Forwarded-*` finché `TRUST_PROXY` non elenca il CIDR del proxy: in quel caso il rate limit degenera in un bucket unico e il cookie non riceve `Secure`. Contratto di deployment in `docs/OPERATIONS.md`.
- `source_kind = admin_entry` e `created_by` non sono esposti nelle proiezioni pubbliche.

## 5. Proiezioni pubbliche

**RETTIFICA W4 — VISIBILITÀ MODIFICABILE POST-PUBBLICAZIONE (17/11/2026):** la precedente proiezione legacy che espone sempre `results` e `winners` in `announced` **non è più il contratto funzionale vigente**. Dopo la prima pubblicazione l'admin può scegliere e modificare la modalità **risultati completi / solo vincitore/i designati / risultati nascosti** con audit, senza alterare conteggi, vincitori o stato storico del primo annuncio. **Non confondere «visibilità ora nascosta» con «esito mai pubblicato»**: un sondaggio che ha pubblicato almeno una volta resta non riapribile e non annullabile anche se nascosto. Le API pubbliche devono rispettare la visibilità corrente; quelle admin continuano a leggere gli aggregati. «Solo vincitore» è inapplicabile senza vincitori designati; niente esiti live pubblici. Endpoint/contratti, stato e test legacy richiedono adeguamento tecnico esplicito, non attuato né autorizzato con questa rettifica.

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
2. **RETTIFICA W4 (17/11/2026; decisione funzionale 3/3, senza modifica al codice):** i riconoscimenti attribuiti senza votazione sono **esplicitamente approvati nell'MVP** come dominio con **identità e persistenza proprie**, non simulati con sondaggi o `poll_winners`. L'admin può assegnare uno o più giocatori, pubblicare espressamente o mantenere privato, rettificare vincitori e riferimento sportivo oppure revocare il premio **anche dopo pubblicazione**, con audit di autore, prima/dopo, motivazione e data/ora. La revoca conserva lo storico ma non conta come premio attualmente valido. Per idoneità: suggerimenti non bloccanti basati su partecipazione registrata, senza inventare presenze. Le API/contatori devono distinguere provenienza `admin_entry` da attribuzioni derivate da votazione, senza voti o conteggi artificiali. Il modello tecnico proposto `award_assignments` (o equivalente) è un possibile mezzo, non uno schema approvato; **finché la persistenza distinta non è implementata e verificata, gli aggregati storici del codice legacy non rappresentano l'insieme dei riconoscimenti previsti dalla specifica**.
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
| Nessuna correzione/annullamento voto | Un voto registrato resta irrevocabile anche in caso di rettifica di vincitore/riconoscimento | **CONFERMATO dalla specifica W4 vigente; non confondere con correzione amministrativa della designazione** |
| Correzione della designazione di vincitori annunciati (W4 approvata 17/11/2026) | Rettifica admin esplicita e motivata, vincolata ai voti reali; nessuna riapertura/annullamento o modifica dei ballot | **REQUISITO APPROVATO, NON IMPLEMENTATO/VERIFICATO NELLA SLICE LEGACY** |
| `TRUST_PROXY` non ancora impostato in staging | Rate limit condiviso e cookie senza `Secure` finché Infra non configura il CIDR del proxy | Gate Infra (contratto in `docs/OPERATIONS.md`) |
| Nessuna pubblicazione programmata automatica | `open`/`close` sono azioni admin esplicite | Coerente con «pubblicazione esplicita» |

## 10. Evidenze di test

- **Unit** (`apps/api/test/unit/polls.test.ts`, 17 test): contesto per `kind`, nomi votante, hash della chiave, limiti e duplicati candidati, vincitori, quote, finestra di voto, normalizzazione `closes_at`, stato effettivo per finestra scaduta, nessun conteggio pubblico prima dell'annuncio, `draft`/`cancelled` mai pubblici, policy di annuncio (zero voti, non-leader, sottoinsieme stretto di un pareggio, vittoria condivisa).
- **Unit proxy** (`apps/api/test/unit/trust-proxy.test.ts`, 9 test): `TRUST_PROXY` assente vuoto/non fidato, rifiuto di `true`/`*`/`all`/`/0`, CIDR e hop validi, header spoofati da peer non fidato, `Secure` propagato solo da peer fidato, 21 client distinti dietro proxy fidato fuori dal bucket condiviso contro il collasso senza trust.
- **Unit gate pubblicazione** (`apps/api/test/unit/polls-publication.test.ts`, 4 test): elenco, dettaglio e voto con squadra in bozza → `404 public_team_not_found`, nessun cookie, squadra pubblicata → superficie raggiungibile.
- **Integrazione PostgreSQL 16 reale** (`apps/api/test/integration/polls.test.ts`, 4 test): ciclo completo generico con doppio voto `409` e race concorrente a un solo ballot; 401/403 admin; POTM su amichevole e idoneità `409 poll_eligibility_unavailable`; bozza non pubblica; annuncio che espone i risultati; audit completo; persistenza del solo digest; gate di pubblicazione squadra prima/dopo; finestra scaduta letta come `closed` con voto `409`, nessuna mutazione da `GET`, `poll_auto_close` scritto alla prima mutazione; chiusura automatica **persistita anche quando l'annuncio viene rifiutato** (vincitore non in testa e sondaggio a zero voti), con un solo evento di audit, retry che non duplica e annuncio valido che prosegue; race di due annunci concorrenti con una sola chiusura e un solo annuncio; policy di annuncio end-to-end (zero voti, non-leader, pareggio a 3 con sottoinsieme rifiutato, vittoria condivisa con voti intatti).
- **Suite esistenti**: nessuna regressione; `pnpm check` esegue build, typecheck e test unitari, le asserzioni di migrazione dei test integrazione C2 sono aggiornate a `0001+0002+0003`.
