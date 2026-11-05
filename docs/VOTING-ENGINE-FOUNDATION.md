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
| announce | `POST /api/v1/admin/polls/{id}/announce` | `closed`; vincitori scelti dall'admin fra i candidati |
| cancel | `POST /api/v1/admin/polls/{id}/cancel` | `draft`/`open`/`closed`; motivo facoltativo |

Conflitti di stato → `409 poll_status_conflict`; candidature modificate dopo l'apertura → `409 poll_candidates_frozen`.

`announce` registra i vincitori ma **non modifica i voti**: non esiste alcun percorso che riscrivi i conteggi. Un pareggio si risolve, coerentemente con la policy approvata, con la scelta dell'admin fra i candidati a pari merito oppure con più vincitori (`winnerCandidateIds` multiplo).

## 3. Idoneità delle candidature POTM / Player of the Month

Requisito approvato: sono idonei soltanto i giocatori **presenti nella distinta** della partita collegata (POTM) o nelle distinte del periodo (Player of the Month), escluse le amichevoli.

**Gap dichiarato:** il modello dati attuale non contiene ancora la distinta/lineup (arriva con la slice partecipazioni). Questa slice **non inventa candidature**: per `kind != generic` la selezione candidati fallisce chiusa con `409 poll_eligibility_unavailable`. Per POTM è inoltre verificato che la partita esista (`404 match_not_found`), sia ufficiale (`409 poll_match_not_official`) e non annullata (`409 poll_match_cancelled`).

Conseguenza operativa: **i sondaggi POTM e Player of the Month non sono utilizzabili in produzione finché la distinta non è modellata**; i sondaggi generici sono pienamente operativi. Il gate di idoneità è posto sulla selezione delle candidature (non sull'apertura) perché è lì che si potrebbe introdurre un candidato non idoneo: nessuna candidatura POTM/POM può essere persistita.

## 4. Identità del votante e privacy

- Il client riceve un cookie `mp_voter` opaco (UUID casuale, `HttpOnly`, `SameSite=Lax`, `Path=/`, 1 anno, `Secure` quando la richiesta è HTTPS). Non contiene identità, sessione o dati personali.
- Il backend memorizza **solo** `sha256(voter_key)` in `voter_key_hash char(64)`. Il valore in chiaro non è persistito, non è leggibile tramite API e non è ricostruibile.
- Seconda votazione con lo stesso identificativo → `409 poll_already_voted`, garantito dal vincolo `UNIQUE` anche in caso di richieste concorrenti.
- Il nome del votante è obbligatorio per `voteMode = named` (`400 poll_voter_name_required`) e vietato per `anonymous` (`400 poll_voter_name_not_allowed`). Rimane visibile **solo** all'admin (`GET /api/v1/admin/polls/{id}/votes`).
- Rate limit applicativo: 20 tentativi/minuto per chiave di rete, con risposta uniforme `429 poll_rate_limited`.
- `source_kind = admin_entry` e `created_by` non sono esposti nelle proiezioni pubbliche.

## 5. Proiezioni pubbliche

- Elenco pubblico (`GET /api/v1/public/polls`) e dettaglio (`GET /api/v1/public/polls/{id}`): solo stati `open`, `closed`, `announced`. `draft` e `cancelled` → `404 public_poll_not_found`.
- In `open` e `closed` la risposta contiene candidati ma **nessun conteggio**: `results: []`, `winners: []`, `totalVotes: 0`. Nessun leak di andamento live.
- Solo in `announced` vengono esposti `results` (voti e quota normalizzata) e `winners`.
- La proiezione pubblica non contiene campi amministrativi (autore, audit, hash del votante, nomi dei votanti).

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
| Nessuna pubblicazione programmata automatica | `open`/`close` sono azioni admin esplicite | Coerente con «pubblicazione esplicita» |

## 10. Evidenze di test

- **Unit** (`apps/api/test/unit/polls.test.ts`): 12 test — contesto per `kind`, nomi votante, hash della chiave, limiti e duplicati candidati, vincitori, quote, finestra di voto, normalizzazione `closes_at`, nessun conteggio pubblico prima dell'annuncio, `draft`/`cancelled` mai pubblici.
- **Integrazione PostgreSQL 16 reale** (`apps/api/test/integration/polls.test.ts`): ciclo completo generico (create → candidates → open → vote → doppio voto `409` → race concorrente → close → announce), 401/403 admin, POTM su amichevole `409`, POTM ufficiale con candidati `409 poll_eligibility_unavailable`, bozza non pubblica, annuncio che espone i risultati, audit completo, persistenza del solo hash, assenza di campi admin nella proiezione pubblica.
- **Suite esistenti**: nessuna regressione; le asserzioni di migrazione dei test integrazione C2 sono aggiornate a `0001+0002+0003`.
