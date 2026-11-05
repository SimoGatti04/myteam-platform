# Web Votazioni UI — Evidenze e Report di Integrazione

**Data:** 5 novembre 2026  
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

## 3. Verifica automatica

- `pnpm check` (root): build, typecheck, test API e test integrazione API — PASS.
- `pnpm --filter @myteam/web test`: **16 file, 176 test PASS** (inclusi accessibilità, stati errore, radio e dialog admin).
- `pnpm --filter @myteam/web typecheck`: PASS.
- `pnpm --filter @myteam/web build`: PASS.
- `apps/web/test/voting-ui-integration.test.tsx`: 9 test PASS.
- `apps/web/test/navbar-admin-voting.test.tsx`: 1 test PASS.

## 4. E2E reale locale (non mock)

Comando predisposto: `apps/web/e2e/voting-happy-path.py`.

Stack verificato:
- Web Vite su `http://127.0.0.1:5173`
- API Fastify reale su `http://127.0.0.1:3000`, avviata da `tests/browser/start-test-api.ts`
- PostgreSQL 16 effimero su `127.0.0.1:55473` (container `mp-web-voting-pg`)
- Playwright Chromium headless, contesti separati per admin autenticato e guest
- auth test-only esplicita, nessun tenant Logto o credenziale reale

Flusso eseguito con esito **PASS**: admin crea un sondaggio generico, associa due candidati, apre la votazione, guest vota via HTTP, riceve cookie `mp_voter` `httpOnly`, il secondo voto viene rifiutato con `409 poll_already_voted`, la votazione viene chiusa senza leakage di percentuali/vincitori, poi annunciata e solo dopo l'annuncio i risultati pubblici diventano visibili. Verificati overflow 0 px a 390px e navigazione da tastiera sulle radio candidate.

Evidenze:
- `e2e-public-announced.png` — risultati pubblici dopo annuncio a 390px
- `e2e-run.log` — checkpoint del run reale
- `e2e-db-audit.txt` — audit PostgreSQL del sondaggio E2E: 1 riga in `poll_votes`, stato `announced`

## 5. Integrazione e limiti

- **Punti di integrazione con UX cleanup:** navbar admin reale preserva demo labels; stati pubblici e copy rimangono visitor-facing; nessuna introduzione di etichette tecniche nei testi pubblici.
- **Dipendenze Core:** POTM/POM e relativi criteri di eleggibilità dipendono dalle distinte ufficiali e dal contratto Core; questa slice Web non li simula. La revisione Core in corso su sicurezza/proxy, gate published, expire e winners non è stata modificata né anticipata.
- **Divieti rispettati:** nessuna modifica a `apps/api`, db, `packages/contracts`, `packages/stats`, integrations, dev-env, `docs/STATUS`, staging o produzione; nessun push/merge/deploy.
