# Web Votazioni UI — Evidenze e Report di Integrazione

**Data:** 6 novembre 2026
**Modulo:** `apps/web` (Web & PWA)  
**Branch:** `web/voting-ui` (worktree isolato `/private/tmp/myteam-platform-web-voting`)  
**Base:** Base combinata pulita dal branch Core (`core/voting-foundation` @ `3be200a2f5bb7213affa97658f26a2a8e0929ff0`) integrata con le rifiniture visuali di `web/ux-cleanup` (@ `72a33eb54b1416177b48b3261d34f7db57bcab0d`).  
**Riferimenti:** `docs/platform/PUBLIC-WEB.md`, `docs/platform/ADMIN-WEB.md`, `docs/VOTING-ENGINE-FOUNDATION.md`, `AGENTS.md`.

---

## 1. Obiettivo e Perimetro Implementato

In aderenza rigorosa ai contratti TypeBox e alle API effettive implementate dal Core, è stata realizzata l'interfaccia utente completa Web e PWA per le votazioni:

### Lato Pubblico (`apps/web/src/views/VotazioniView.tsx`):
1. **Consumo API Reali Pubbliche:**
   - `GET /api/v1/public/polls`: lista sondaggi aperti, chiusi o annunciati.
   - `GET /api/v1/public/polls/{id}`: dettaglio del sondaggio con lista candidati e, se annunciato, risultati e vincitori ufficiali.
   - `POST /api/v1/public/polls/{id}/votes`: invio voto singolo con cookie `mp_voter`.
2. **Zero Leakage:**
   - In stato `open` e `closed` non viene mostrata alcuna percentuale, classifica o totale voti (`results`, `winners` e `totalVotes` sono `[]` e `0` dal server, confermato dall'UI).
3. **Modalità di Voto (Anonima vs Nome Obbligatorio):**
   - Sondaggi anonimi (`voteMode = 'anonymous'`): form minimale senza richiesta nominativo, nessuna informazione personale inviata.
   - Sondaggi con nome (`voteMode = 'named'`): campo nome e cognome obbligatorio con esplicita informativa sulla privacy conforme a `PUBLIC-WEB.md` (*"Informativa privacy: il tuo nome e la tua preferenza sono visibili esclusivamente all'amministratore della squadra e non saranno mai pubblicati sul sito"*).
4. **Regola Un Voto per Browser & Gestione Errori:**
   - Gestione nativa del cookie `mp_voter` (inviato automaticamente con le chiamate di voto).
   - Mapping amichevole dell'errore `409 poll_already_voted`: *"Hai già espresso il tuo voto in questa votazione con questo browser"*.
   - Gestione `429 poll_rate_limited`: *"Troppi tentativi di voto ravvicinati. Riprova tra poco"*.
5. **Visual Vincitori e Percentuali Certificate:**
   - In stato `announced`: banner vincitore/i ufficiale/i (anche pari merito), classifica certificata e barra percentuale per ogni candidato.
6. **Statistiche Contestuali Partita (POTM):**
   - Mostra riepilogo contestuale pubblico basato su `getPublicMatchScoreboard` (gol, assist, cartellini della specifica gara), senza minutaggi o dati speculativi.

---

### Lato Admin (`apps/web/src/views/admin/AdminVotazioniView.tsx`):
1. **Slice Veritiera e Trasparente:**
   - Supporto completo per i sondaggi generici della squadra, attualmente supportati dal Core.
   - Documentazione esplicita e gestione vincolo per POTM e Giocatore del Mese: segnalazione che richiedono le distinte ufficiali delle partite (Core `409 poll_eligibility_unavailable`), senza inventare endpoint o dati fittizi.
2. **Ciclo di Vita Amministrativo Completo:**
   - Creazione bozza: `POST /api/v1/admin/polls`.
   - Selezione e associazione candidati dalla rosa giocatori: `PUT /api/v1/admin/polls/{id}/candidates`.
   - Apertura con congelamento candidati e chiusura programmata: `POST /api/v1/admin/polls/{id}/open`.
   - Chiusura manuale: `POST /api/v1/admin/polls/{id}/close`.
   - Annuncio vincitore/i con sblocco risultati pubblici: `POST /api/v1/admin/polls/{id}/announce`.
   - Annullamento da draft/open/closed: `POST /api/v1/admin/polls/{id}/cancel`.
3. **Audit Schede di Voto Riservato:**
   - Consultazione `GET /api/v1/admin/polls/{id}/votes` per l'amministratore (registro schede con voterName e timestamp).

---

## 2. Remediation QA P1 (R2)

Stato di partenza verificato: branch `web/voting-ui`, worktree isolato, HEAD reale `48d1f5052fa7987be7120e6f6f18ca232c8dd0ea` (Core `3be200a` + cleanup UX cherry-pick `72a33eb`).

1. **Accesso admin reale** — `Navbar.tsx`: la voce `Votazioni` è visibile per amministratori autenticati reali, oltre che in demo; `Contenuti` resta demo-only. Copertura desktop e mobile con `navbar-admin-voting.test.tsx`.
2. **Stati pubblici distinti** — `VotazioniView.tsx`: loading lista, errore lista, empty reale, loading dettaglio ed errore dettaglio sono separati. Offline/API error non viene più mostrato come “nessuna votazione”; retry espliciti e messaggi `role="alert"`/`role="status"` con `aria-live`.
3. **POTM/POM non simulati** — `AdminVotazioniView.tsx`: le opzioni POTM e Giocatore del Mese restano visibili ma disabilitate con copy utente “non disponibile”; la creazione reale è limitata ai sondaggi generici. Dipendenza Core documentata: `409 poll_eligibility_unavailable` finché non esistono distinte reali. Motore generico preservato.
4. **Semantica e responsive** — candidati pubblici con `fieldset`, `legend` e input `radio` nativi; label del nome votante associata; modali admin con `role="dialog"`, `aria-modal`, `aria-labelledby`, focus iniziale, trap Tab, Escape e restore focus; layout admin a colonna singola sotto 900px.

## 3. Remediation QA P1 (R3)

Stato di partenza verificato: HEAD `3bb624d0f3a397a918784db7ee46eb8828d54f33` sul branch `web/voting-ui`.

1. **Dettaglio admin senza spinner infinito** — `AdminVotazioniView.tsx` ora distingue loading, errore ed empty state anche per il dettaglio e per l'audit voti. API failure e promise rejection vengono intercettate con `try/catch/finally`, il pannello espone `role="alert"`, `aria-busy`, retry espliciti e request token per ignorare risposte obsolete dopo un cambio votazione. Copertura in `voting-ui-integration.test.tsx` (test 10-13) per errore HTTP, rejection, retry, navigazione tra poll e retry audit voti.
2. **Compatibilità Core P1 futura** — il branch Web resta basato su Core `3be200a`; non è stato eseguito rebase/cherry-pick di `d262c07`. Sono state verificate in locale le dipendenze effettive: gate `public_team_not_found` richiede team pubblicato, mapping utente per `poll_no_votes`, `poll_winner_not_top`, `poll_winner_selection_invalid`.
3. **E2E reale contro Core `d262c07`** — checkout separato in `/private/tmp/myteam-platform-core-d262c07-r3` (nessuna modifica al backend), Web del worktree, PostgreSQL 16 effimero e Chromium: create/open/vote/duplicate/close/announce/privacy PASS. Con `EXPECT_CORE_D262_POLICY=1` è verificato anche il rifiuto reale di un vincitore non top prima dell'annuncio valido.
4. **Robustezza E2E** — cleanup browser/context in `finally`, pubblicazione team reale via `PUT /api/v1/admin/team` + `POST /api/v1/admin/team/publish`, e regressione UI admin con HTTP 500 iniettato solo nel browser dopo il percorso reale.

## 4. Verifica automatica

- `pnpm check` (root): build, typecheck, test API e test integrazione API — PASS.
- `pnpm --filter @myteam/web test`: **16 file, 180 test PASS** (inclusi accessibilità, stati errore, radio, dialog admin e retry dettaglio/audit).
- `pnpm --filter @myteam/web typecheck`: PASS.
- `pnpm --filter @myteam/web build`: PASS.
- `apps/web/test/voting-ui-integration.test.tsx`: 13 test PASS.
- `apps/web/test/navbar-admin-voting.test.tsx`: 1 test PASS.

## 5. E2E reale locale (non mock)

Comando predisposto: `apps/web/e2e/voting-happy-path.py`.

Stack verificato:
- Web Vite con proxy verso API Fastify reale, avviata da `tests/browser/start-test-api.ts`
- PostgreSQL 16 effimero su `127.0.0.1:55473` (container `mp-web-voting-r3-pg`)
- Playwright Chromium headless, contesti separati per admin autenticato e guest
- auth test-only esplicita `test-admin-token`, nessun tenant Logto o credenziale reale
- team di test pubblicato realmente prima del flusso pubblico

Flusso eseguito con esito **PASS** contro Core `3be200a` e contro il checkout separato Core `d262c07`: admin crea un sondaggio generico, associa due candidati, apre la votazione, guest vota via HTTP, riceve cookie `mp_voter` `httpOnly`, il secondo voto viene rifiutato con `409 poll_already_voted`, la votazione viene chiusa senza leakage di percentuali/vincitori, poi annunciata e solo dopo l'annuncio i risultati pubblici diventano visibili. Verificati overflow 0 px a 390px e navigazione da tastiera sulle radio candidate.

Il run contro `d262c07` con `EXPECT_CORE_D262_POLICY=1` verifica anche il rifiuto reale del candidato non top (`poll_winner_not_top`) e il successivo annuncio del leader. La fase finale di errore admin usa un HTTP 500 iniettato dal browser per verificare alert e retry; il flusso create/open/vote/close/announce/privacy resta interamente reale.

Evidenze:
- `e2e-public-announced.png` — risultati pubblici dopo annuncio a 390px
- `e2e-run.txt` — checkpoint dei run reali R3
- `e2e-db-audit.txt` — audit PostgreSQL del sondaggio E2E: 1 riga in `poll_votes`, stato `announced`

## 6. Integrazione e limiti

- **Punti di integrazione con UX cleanup:** navbar admin reale preserva demo labels; stati pubblici e copy rimangono visitor-facing; nessuna introduzione di etichette tecniche nei testi pubblici.
- **Dipendenze Core:** POTM/POM e relativi criteri di eleggibilità dipendono dalle distinte ufficiali e dal contratto Core; questa slice Web non li simula. Il run contro `d262c07` prova il gate published e la policy winners, ma la correzione auto-close in corso sul worktree Core non è integrata né dichiarata QA-pass. Il merge richiede il prossimo SHA Core QA e un rerun reale di questo E2E.
- **OIDC Logto staging:** **NOT RUN** — non sono disponibili un tenant, un test user e credenziali staging autorizzate in questo ambiente. Nessun PASS è stato dichiarato per il login Logto reale.
- **Divieti rispettati:** nessuna modifica a `apps/api`, db, `packages/contracts`, `packages/stats`, integrations, dev-env, `docs/STATUS`, staging o produzione; nessun push/merge/deploy.

## 7. Remediation QA R4 — race, focus e Core R3 (6 novembre 2026)

Stato di partenza verificato: branch `web/voting-ui`, HEAD `777724f51bd5fa573a5a344a3a57e55c826cb5eb`, worktree write-isolated `/private/tmp/myteam-platform-web-voting`.

1. **Race dettaglio admin A→B** — aggiunta regressione con risposta di A trattenuta e risolta dopo B: la UI mantiene il dettaglio B, non mostra errori stale e termina `aria-busy="false"`.
2. **Cambio poll durante il caricamento voti** — aggiunta regressione in cui l'audit di A resta pendente mentre si seleziona B; la risposta tardiva di A viene ignorata e non sostituisce i voti B.
3. **Retry, focus e ARIA** — il dettaglio espone una region nominata, il pannello riceve il focus durante il retry (il pulsante viene sostituito dallo spinner), l'alert d'errore è `role="alert"`, `aria-atomic="true"` e riceve focus anche dopo un secondo errore, e il successo rimuove `aria-busy`.
4. **Nessuna modifica Core** — non sono stati eseguiti rebase, cherry-pick o merge di Core nel branch Web.

Verifica automatica eseguita oggi:
- `pnpm check`: **PASS** (build, typecheck, test API).
- `pnpm --filter @myteam/web test`: **16 file, 183 test PASS**.
- `pnpm --filter @myteam/web typecheck`: **PASS**.

E2E reale eseguito oggi, distinto dalle evidenze R3 precedenti:
- Backend Core **R3 `91cbd00a098e270b96aefda0810908bd19f74a06`** estratto in un archivio separato `/private/tmp/myteam-platform-core-91cbd00-r4` (nessuna scrittura al worktree Core attivo).
- Web Vite → Fastify reale → PostgreSQL 16 effimero (`mp-web-voting-r4-pg`, porta locale 55433).
- Comando con `EXPECT_CORE_ANNOUNCE_POLICY=1`: create/open/vote/duplicate/close/announce/privacy, policy non-top, risultati post-annuncio, 390px e errore/retry admin iniettato nel browser — **PASS**.
- Audit PostgreSQL R4: 1 voto, Mario Rossi vincitore, nessuna riga winner prima dell'annuncio — `e2e-r4-core-91cbd00-db-audit.txt`.
- Checkpoint E2E R4: `e2e-r4-core-91cbd00.txt`.
- Le evidenze R3 `e2e-run.txt`/`e2e-db-audit.txt` restano riferite ai run precedenti su Core `3be200a` e `d262c07`; non sono state riscritte come se fossero eseguite oggi.

Gate residui: il branch Web non incorpora ancora Core R3 `91cbd00`; l'integrazione richiede il prossimo SHA Core QA e un rerun E2E dopo il merge/rebase coordinato. OIDC Logto staging resta **NOT RUN** per assenza di tenant/test user/credenziali autorizzate. Nessun push, merge o deploy.
