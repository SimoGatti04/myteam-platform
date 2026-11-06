# Web UX Cleanup — Evidenze e Report di Rimozione Testi Tecnici

**Data:** 5 novembre 2026  
**Modulo:** `apps/web` (Web & PWA)  
**Branch:** `web/ux-cleanup` (worktree isolato `/private/tmp/myteam-platform-web-ux-cleanup`, base `origin/main` @ `dfa70debcd5339d7829ec57b3bc6e14e4b42a9d5`)  
**Riferimenti:** `docs/platform/PUBLIC-WEB.md`, `AGENTS.md`, Software Engineering Standard  

---

## 1. Obiettivo e Perimetro

In conformità con `docs/platform/PUBLIC-WEB.md` e le istruzioni operative, è stata implementata una bonifica completa e rigorosa dei label puramente tecnici visibili ai **visitatori** del sito pubblico e della PWA (header, footer, body e finestre modali).

### Principi applicati:
- **Zero gergo tecnico per i visitatori:** rimozione di riferimenti ad API, endpoint HTTP, mock di sviluppo, provider, roadmap ingegneristiche (es. "Fase 2", "C1.1/C2"), fixture e sessionStorage.
- **Diagnostica riservata esclusivamente all'admin:** le informazioni sullo stato dell'ambiente e il selettore delle sorgenti dati di collaudo sono visibili unicamente all'interno del pannello amministrativo (`adminMode === true`), mai ai visitatori pubblici.
- **Conservazione degli stati di errore autentici:** gli errori reali di rete o HTTP non vengono mascherati o soppressi, ma sono formulati in modo comprensibile per l'utente senza istruzioni di debug locali (es. riferimenti a porte TCP locali).
- **Nessuna invenzione di dati fittizi:** se le statistiche o le votazioni non sono ancora attive sul backend, l'interfaccia mostra stati puliti e onesti di non disponibilità, senza simulare voti o classifiche fake.
- **Invarianza del sistema theme:** il motore di calcolo cromatico e i file `src/services/theme.ts` e `src/styles/theme.css` non sono stati modificati.

---

## 2. Inventario di Bonifica Dettagliato (File per File)

| Componente / File | Testo o elemento originale (rimosso/bonificato) | Nuovo testo o comportamento per i visitatori |
|---|---|---|
| **Navbar (Top Banner)**<br>`src/components/Navbar.tsx` | - `MODALITÀ DIMOSTRATIVA (MOCK DI SVILUPPO)`<br>- `DATI REALI (Core Platform API)`<br>- `myteam-platform • Produzione`<br>- Pulsante `Passa a Demo / Reale` ("Passa tra chiamate API reali e dati dimostrativi di sviluppo") | **Completamente nascosto ai visitatori.** Il banner diagnostico e lo switcher compaiono solo se l'utente entra in modalità amministratore (`adminMode`). Per i visitatori rimane solo il link pulito `Area Riservata`. |
| **Navbar (Area Riservata)**<br>`src/components/Navbar.tsx` | Pulsante `Area Admin` | `Area Riservata` (più professionale e allineato alle specifiche di prodotto). |
| **App (Preview Ribbon)**<br>`src/App.tsx` | `ANTEPRIMA W4`<br>`Fixture demo esplicite · nessuna chiamata backend · modifiche solo in sessionStorage` | **Nascosto ai visitatori.** Visibile solo agli amministratori autorizzati se presente il parametro di preview. |
| **App (Footer)**<br>`src/App.tsx` | - `myteam-platform • PWA & Responsive Web Frontend`<br>- `Conforme a contratti di dominio Core • Specifiche di prodotto approvate` | `{Nome Squadra} • Sito ufficiale`<br>`Tutti i diritti riservati` |
| **Home (Stato Errore)**<br>`src/views/HomeView.tsx` | `...Verificare che il backend sia attivo sulla porta 3000.`<br>`...Quando il profilo verrà pubblicato sul server Core...` | Rimosso il suggerimento tecnico della porta 3000 preservando il messaggio di errore utile.<br>`Quando il profilo verrà pubblicato dalla società, tutti i contenuti saranno visibili qui.` |
| **Home (Hero Badge)**<br>`src/views/HomeView.tsx` | `Stile tecnico neutro (colori ufficiali squadra non ancora configurati)` | Rimosso badge diagnostico pubblico (come da `PUBLIC-WEB.md`). |
| **Home (Classifica box)**<br>`src/views/HomeView.tsx` | `Il server Core (C1.1/C2) non ha ancora pubblicato le API di classifica per la stagione attiva.` | `La classifica per la stagione attiva non è ancora disponibile.` |
| **Home (POTM box)**<br>`src/views/HomeView.tsx` | - Badge `DEMO MOCK`<br>- `Roadmap Fase 2`<br>- `Il servizio di voto POTM certificato verrà attivato nelle successive tappe di rilascio del backend.` | - Rimosso badge `DEMO MOCK`<br>- Intestazione `In arrivo`<br>- `Le votazioni per il migliore in campo saranno attive al termine delle prossime gare ufficiali.` |
| **Partite (Card gara)**<br>`src/views/PartiteView.tsx` | Badge `DEMO` su ciascuna card | Rimosso il badge `DEMO` dalla visualizzazione pubblica. |
| **Partite (Classifica)**<br>`src/views/PartiteView.tsx` | - `Classifica Campionato (Dimostrativa)`<br>- Badge `DEMO MOCK`<br>- `Il server Core (C1.1/C2) non ha ancora reso disponibili le API per la pubblicazione della classifica di campionato...` | - `Classifica Campionato`<br>- Rimosso badge `DEMO MOCK`<br>- `La classifica per la stagione attiva non è ancora disponibile. I dati appariranno qui appena pubblicati dalla società.` |
| **Rosa (Header & Note)**<br>`src/views/RosaView.tsx` | - Badge `DEMO MOCK`<br>- Riquadro metodologico: `I dati della rosa corrispondono fedelmente alle membership attive registrate nel backend Core (GET /api/v1/public/roster). Ruoli specifici e presenze individuali saranno collegati all'integrazione dei tabellini in C1.1/C2.` | - Rimosso badge `DEMO MOCK`<br>- Rimosso completamente il riquadro metodologico tecnico dalla vista visitatori. |
| **Statistiche (Stato Vuoto)**<br>`src/views/StatisticheView.tsx` | - `Statistiche non ancora disponibili nelle API Core`<br>- `I contratti attuali di Core Platform (C0/C1) coprono anagrafica squadra... pianificato per le prossime release (Fase 2)`<br>- Riquadro `Modalità Dimostrativa Disponibile` con `Attiva Modalità Demo`<br>- Badge `DEMO MOCK`<br>- Banner `SCHEDA DIMOSTRATIVA (DEMO)`<br>- `Classifica Marcatori (Demo)` | - `Statistiche non ancora disponibili`<br>- `Le statistiche di rendimento della squadra e i dati individuali dei giocatori saranno disponibili al termine delle prossime gare ufficiali.`<br>- Rimosso box promozionale della modalità demo.<br>- Rimossi badge `DEMO MOCK` e banner `SCHEDA DIMOSTRATIVA`.<br>- `Classifica Marcatori`. |
| **Votazioni (Stato Vuoto)**<br>`src/views/VotazioniView.tsx` | - `Votazioni Ufficiali — Modulo in Fase 2`<br>- `...richiede l'integrazione del sistema di voto certificato nel backend Core. In questa prima fase (W1-R1 / C1), le API di voto non sono ancora attive sul server.`<br>- Riquadro `Vuoi esplorare l'anteprima dell'esperienza di voto?` con `Attiva Modalità Demo`<br>- Badge `DEMO MOCK`<br>- `Votazione Aperta (Demo)` | - `Nessuna votazione attiva`<br>- `Le votazioni per il migliore in campo (Player of the Match) e i sondaggi ufficiali saranno aperti al termine delle prossime gare ufficiali.`<br>- Rimosso box promozionale della modalità demo.<br>- Rimosso badge `DEMO MOCK`.<br>- `Votazione Aperta`. |
| **Dettaglio Partita Reale**<br>`src/views/match/RealMatchDetailDialog.tsx` | - Badge `<span className="w4-badge w4-badge--server">DATI DAL SERVER</span>`<br>- `Questa partita non ha ancora un risultato pubblicato oppure non esiste. Il risultato compare qui solo dopo che la gara è completata e pubblicata dal backend.`<br>- `<p>Eventi registrati dal backend, raggruppati per tempo.</p>`<br>- Note footer: `Dati letti da <code>/api/v1/public/matches/:id/scoreboard</code>. Nessun dato demo viene mostrato in modalità reale.` | - `<span className="w4-badge w4-badge--server">Tabellino ufficiale</span>`<br>- `Questa partita non ha ancora un risultato pubblicato. Il risultato compare qui dopo che la gara è stata registrata dalla società.`<br>- `<p>Eventi della partita raggruppati per tempo.</p>`<br>- Note footer: `Tabellino ufficiale registrato per gli eventi della gara.` |
| **Dettaglio Partita Demo**<br>`src/views/match/MatchDetailDialog.tsx` | - Note footer: `Dati demo espliciti. Nessuna chiamata backend: il salvataggio del referto resta in sessionStorage di questa scheda.`<br>- Selettore `w4-state-switcher` per reviewer | - Sostituito con dicitura pulita `Tabellino della gara.`<br>- Rimosso il selettore stati anteprima dalla visualizzazione visitatori. |

---

## 3. Evidenze Visive (Screenshot Playwright CLI)

Acquisiti in locale effimero tramite `playwright screenshot -b chromium` su anteprima di produzione locale (`vite preview --port 5174`), senza toccare staging o infrastrutture remote:

1. `screenshot-desktop-home.png` — Vista Desktop Home per visitatori:
   - Header pulito con logo squadra, navigazione ufficiale a 5 voci e pulsante `Area Riservata`. Zero badge tecnici.
   - Hero pulito con nome societario e stemma, privo di badge "stile neutro".
   - Box prossimo impegno e classifica puliti.
   - Footer ufficiale: `{Nome Squadra} • Sito ufficiale • Tutti i diritti riservati`.
2. `screenshot-mobile-home.png` — Vista Mobile (iPhone 13 viewport 390x844):
   - Layout responsive pulito e leggibile, nessuna voce di debug o toggle API visibile su schermi compatti.
3. `screenshot-desktop-demo.png` e `screenshot-mobile-demo.png` — Viste con dati di collaudo:
   - Risultati e tabelle visualizzati senza watermark `DEMO MOCK` o disclaimer tecnici.

---

## 4. Test e Verifiche Automatizzate

- **Suite dedicata di regressione visibilità visitatori:**  
  Aggiunto `apps/web/test/web-ux-cleanup.test.tsx` (8 test approfonditi) che asserisce l'assenza di tutte le stringhe tecniche rimosse in Navbar, App, HomeView, PartiteView, RosaView, StatisticheView, VotazioniView e RealMatchDetailDialog.
- **Suite Vitest complessiva Web (`apps/web`):**  
  `14 passed (14)`, `166 passed (166)` in 1.3s.
- **Verifica integrata di monorepo (`pnpm check`):**  
  Build, typecheck TypeScript (`tsc --noEmit`) e test suite completa monorepo PASS (0 errori, 0 warning).
