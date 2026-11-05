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

## 2. Verifica e Test Suite

- **Test d'integrazione frontend:** `apps/web/test/voting-ui-integration.test.tsx` (5 test completi passati).
- **Test UX cleanup:** `apps/web/test/web-ux-cleanup.test.tsx` (8 test passati).
- **Suite completa frontend:** 15 file di test, 171 test passati con successo (`vitest run`).
- **Verifica contratti e typecheck:** `pnpm typecheck` e `pnpm check` puliti senza errori TypeScript.
