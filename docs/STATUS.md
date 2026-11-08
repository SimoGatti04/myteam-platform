# Stato — myteam-platform


## CSI Core/Admin recovery — S11 remediation QA (7 novembre 2026)

- Verdetto della QA iniziale: **HOLD**. Remediation locale completata sul worktree S10 esistente; modifiche S10 preservate. L'admin snapshot rimane manual-review-only: preview non applicabile e `/apply` bloccato finché manca un adapter server-side verificato. Parser S9A e DTO Core ancora non connessi; adapter NOT IMPLEMENTED, nessun fetch live.
- La preview applica limiti espliciti di plausibilità a `observedAt` (max 24h passato, max 5m futuro) e scade dopo 15m. Sono limiti della preview, non una cadenza di sincronizzazione. Nessuna auto-creazione CSI resta esposta; i dati manuali continuano a usare i percorsi Core esistenti. L'ufficialità delle gare CSI non deriva dal `calendarStatus` inviato dal client.
- L'assenza del percorso auto-create CSI elimina la race CSI-vs-manual in questa slice; nessun vincolo globale potenzialmente incompatibile con i dati 0001–0005 è introdotto. La concurrency tra un futuro adapter fidato e `createMatch` resta da implementare/testare prima di riattivare qualsiasi auto-create. Nessuna mutazione di proiezioni pubbliche e nessuna deduzione presenze/minuti.
- Verifiche S11: `mise exec node@26.5.0 pnpm@10.32.1 -- pnpm check` PASS; `pnpm test:integration` su container PostgreSQL 16 effimero `csi_s11_test` PASS. I test di integrazione dimostrano che preview/claims non applicano scritture; non pretendono di testare un adapter o una race adapter-vs-manual che restano disabilitati. `git diff --check` PASS. Il worktree resta intenzionalmente dirty; nessun staging/commit/push/merge/deploy, né modifica ai metadati Git.
- Prossimo gate: fissare i binding S9A→Core e l'autorità/identità dell'adapter in una slice separata; aggiungere lock/check condivisi con `createMatch` e test PostgreSQL 16 concorrente prima di consentire scritture da adapter.

## CSI — decisione documentata (7 novembre 2026)

- Policy di acquisizione HTML CSI APPROVATA e registrata in [CSI-INTEGRATION.md](platform/CSI-INTEGRATION.md); integrazione CSI in I7 NON IMPLEMENTATA e accesso live NON VALIDATO. Nessuna richiesta live effettuata per questa decisione; autorizzazione del gestore e condizioni di accesso restano da verificare prima di qualsiasi richiesta.
- **Verifica PostgreSQL 16 riferita dall’utente:** 21/21 PASS sul commit `9cc82d6e2b7ebaeb5c111a122b2ccc7b31ee7fec`, inclusa la migrazione 0004→0005 con schema popolato. Non rieseguita in questo task documentale.
- Nessun push o deploy eseguito.

## Candidato locale I7 — Core standings + statistiche Web + distinte admin + remediation QA (6 novembre 2026)

- **Base / isolamento:** branch `integration/i7-candidate`, basata su I7 baseline `67328126a99377a25ac553a63bdcf5a6f0d98caf`, nel Git worktree `.worktrees/i7-candidate`. Nessun push, fetch remoto, merge su `main` o deploy.
- **Core standings:** integrato il commit sorgente `17f736b556d33272bbf7d92837dfed83c70a8d77` con merge `8d7394d258131dbbeaa326b70d024edda0f63389`. La migrazione `0005-competition-standings.sql` completa la sequenza `0001`–`0005`; la rotta standings è registrata una volta. Le scritture admin falliscono chiuse senza verificatore; le letture pubbliche richiedono squadra pubblicata.
- **Statistiche pubbliche Web:** integrato `63bd2249c70ecf4479709167af5f07a533548bc8` con merge `32bc61b7f67b34eba20f6927166981452bbb7a39`. La vista usa l'endpoint pubblico reale, senza fallback DEMO in modalità reale; le amichevoli sono opt-in e la descrizione dipende dal metadato `officialOnly`. Il backend mantiene il gate di pubblicazione squadra e non restituisce dati pubblici quando la squadra non è pubblicata.
- **Distinta admin:** integrato `56ba7bd63439c69a8fc60f0a0fb09acef1f2570a` con merge `ff0f0b6888ac930a4e1527d9aaef6b92a446f4c9`. L'UI tratta la distinta come convocati e non deduce presenze o minuti. Remediation QA: la lettura pubblica standings ora usa un DTO esplicito senza provenienza/revisione; il PUT lineup richiede `expectedRevision` e conflitti concorrenti restituiscono 409.
- **Esito post-QA (6 novembre 2026):** P1 standings corretto con proiezione pubblica serializzata e regressione API per assenza della provenienza e presenza nella vista admin; P1 lineup corretto con precondizione atomica sotto lock della partita (inclusa prima creazione), UI di conflitto con ricaricamento reale e test di concorrenza aggiunto. P2 roster/data di gara lasciato invariato: il criterio prodotto per eleggibilità storica non è definito abbastanza da scegliere senza ipotesi.
- **Gate post-QA:** `pnpm check` PASS; Web Vitest 20 file / 198 test PASS. Test PostgreSQL reali NOT RUN: `TEST_DATABASE_URL` non configurata nel worktree; eseguire `pnpm test:integration` soltanto con database locale isolato `*_test`. Report QA indipendente non presente tra i file del repository; i dettagli di issue trattati sono quelli riportati nella richiesta.
- **Correzione d'integrazione Web:** il build ha rilevato un import CSS relativo errato; corretto verso `src/styles/statistiche.css`. Aggiornato il test UX obsoleto per attendere il rifiuto 404 del client stats e la label pubblica attuale. Commit dedicato `fe905d42abe182b54bd06efeb6590fc0a3112e1a`.
- **Verifiche locali:** installazione frozen con Node `26.5.0` / pnpm `10.32.1` PASS; `pnpm check` PASS; Web Vitest `20` file / `198` test PASS; test API mirati standings + stats `6/6` PASS. `git diff --check` PASS.
- **NOT RUN / limiti:** integrazione PostgreSQL 16 non eseguita perché non è stato confermato un database effimero `*_test` sicuro già disponibile; Logto reale, trust-proxy in ambiente e test staging non eseguiti. Non è un GO release. Prossimo gate: QA indipendente e, se autorizzato con DB effimero isolato, integrazione PostgreSQL 16.
- **Snapshot verifica codice/test:** HEAD `fe905d42abe182b54bd06efeb6590fc0a3112e1a`; il presente aggiornamento di stato è un commit documentale successivo.

## Stato corrente (5 novembre 2026)

- **`main` verificata:** `5c8b76684cb58c3cd2e27d16facca23b96acebe4`. Integrate PR #9 (bootstrap documentale portabile), #10 (patch Fastify 5.12.8 / jose 6.2.15), #7 (Core C2 risultato/eventi), #12 (Web W5 referto reale e dettaglio pubblico) e #11 (verdetto Docker smoke/browser security).
- **Prodotto presente su `main`:** monorepo Web/PWA + API Fastify, contratti TypeBox, PostgreSQL 16 con migrazioni versionate `0001` + `0002`, referto amministrativo con risultato e inserimento eventi, proiezione pubblica controllata dallo stato di pubblicazione, audit, packaging Docker e manifest staging/production separati. Gli eventi già salvati non hanno ancora API PATCH/DELETE: l'interfaccia li rende in sola lettura.
- **Integrazione Web→API→DB:** verificata in un ambiente **locale effimero** tramite vero Chromium → Web Vite → Fastify → PostgreSQL 16. Il browser ha salvato risultato/evento tramite API reali; il database ha registrato `completed`, risultato, evento e audit, e il pubblico ha risposto 404 prima della registrazione e 200 dopo, anche dopo ricaricamento. Evidenze in [e2e-real-stack](../apps/web/evidence/w5-real-match-report/e2e-real-stack/README.md). **Non** sono stati simulati gli endpoint API, ma l'issuer HTTPS/JWKS di test e i dati erano sintetici: ciò **non** prova un accesso interattivo all'istanza reale Logto né un deployment.
- **Web UX cleanup (5 novembre 2026):** bonifica dei label tecnici visibili ai visitatori in header/footer/body in `apps/web` (branch `web/ux-cleanup`). Rimossa terminologia API/demo/provider/coverage/debug/fixture/roadmap pubblica; footer ufficiale `{Nome Squadra} • Sito ufficiale • Tutti i diritti riservati`; badge `Tabellino ufficiale` al posto di `DATI DAL SERVER`; diagnostica di sviluppo e selettore sorgenti confinati rigorosamente all'area admin (`adminMode`). Stati di errore utili conservati; nessun dato fittizio introdotto; sistema theme invariato. Test di conformità aggiunti in `apps/web/test/web-ux-cleanup.test.tsx`; 166 test vitest PASS; `pnpm check` PASS. Screenshot desktop e mobile acquisiti con Playwright CLI in `apps/web/evidence/web-ux-cleanup/`.
- **Frontend e preview:** la precedente preview W4 ([PR #8](https://github.com/SimoGatti04/myteam-platform/pull/8)) resta una branch draft storica; il design e la modalità demo separata sono inclusi nel percorso W5 già integrato. Il comportamento casa/trasferta non è dedotto senza un attributo di dominio: i dati reali usano `team/opponent`.
- **Deployment:** staging K3s è stato predisposto e distribuito in checkpoint precedenti, **non** aggiornato da questo merge. Sono presenti pipeline di immagini e manifest di produzione con blocchi fail-closed, ma **non è stato eseguito alcun rilascio di produzione**. Restano da verificare login Logto reale, segreti/client di produzione, hostname approvato, preview/feedback di prodotto pertinente e gate di deploy.
- **Tooling:** build e suite CI del commit `bd2c0b1` completate con successo. La [PR #11](https://github.com/SimoGatti04/myteam-platform/pull/11) corregge il verdetto locale del controllo browser quando Playwright non è installato; è integrata su `main` con i controlli richiesti verdi sul relativo commit di merge.
- **Documentazione privata:** note operative, materiali QA e procedure locali del proprietario sono conservati fuori Git, sotto `docs/private/`; il percorso è escluso dalla pubblicazione. Non inserire nei documenti pubblici riferimenti agli strumenti o ai runbook privati del proprietario. La cronologia Git pubblicata prima della migrazione rimane storicamente accessibile.
- **iOS:** progetto indipendente; l'app iOS non è stata importata o sincronizzata in questo rilascio.
- **Prossimi incrementi:** far esaminare al proprietario le schermate e il flusso W5, poi validare login reale e readiness di rilascio in staging. Eventuali nuove regole su correzione eventi, completezza referto e orientamento casa/trasferta richiedono una decisione di prodotto prima di estendere il contratto.

Le sezioni sottostanti sono **checkpoint storici** riferiti alle date e ai branch dell'epoca: non sono lo stato corrente del `main`.

---

## Core C2 — risultati e eventi gara, slice verticale (3 novembre 2026)

- **Base verificata:** `origin/main` @ `77cf1302c44d78a9ab547b6ebedabd304b801bff` (PR #5 e #6 integrati). Branch/worktree isolato `core/c2-match-results-events`, pubblicato come draft PR #7; nessun merge o deploy.
- **Implementato:** `PUT/GET /api/v1/admin/matches/{id}/result`, `POST/GET /api/v1/admin/matches/{id}/events`, `GET /api/v1/public/matches/{id}/scoreboard`; migrazione additiva `0002-match-results-and-events.sql`; audit e provenienza admin.
- **Pubblicazione:** riuso esplicito di `matches.published_at`. Scrivere risultato/eventi non pubblica; la proiezione pubblica richiede squadra e partita pubblicate, partita `completed` e risultato presente. `PublicMatchDto` resta invariato.
- **Decisioni da preview owner:** lato evento `team/opponent` (il modello non ha casa/trasferta), minuto dentro il periodo con ordinamento `(period, minute)`, risultato come unica transizione a `completed`, punteggio autorevole non derivato dagli eventi, eventi parziali ammessi senza dichiarazione di completezza.
- **Verifiche:** `pnpm check` PASS; integrazione PostgreSQL 16 reale effimera 3/3 PASS; demo admin write → DB/audit → public projection acquisita. Dettaglio in `docs/CORE-C2-MATCH-RESULTS-EVENTS-SLICE.md`.
- **Fuori perimetro / non eseguito:** distinte e presenze effettive, correzioni multi-fonte/override (C2-R1), deploy, staging/prod, consumer Web/iOS, merge. **Prossimo gate:** preview owner sulle ambiguità e re-QA indipendente.

## Release — pipeline immagini produzione: preparazione tooling (3 novembre 2026)

- **Base verificata:** `main` protetta `fa34c6de38e964a6546a643437276507a0901b79` (PR #4 merged; staging rilasciata da `7a010fd`).
- **Tooling:** `.github/workflows/release-artifacts.yml` espone `target_environment` (`staging` come default; `production` richiede conferma letterale `PRODUCTION`). La produzione non ha fallback OIDC: client ID Web pubblico, issuer/endpoint, API resource, redirect URI e post-logout URI sono obbligatori, validati come HTTPS senza query/fragment e rifiutati se puntano all'host staging (`scripts/resolve-release-web-config.py`). Lo staging conserva default e comportamento storici.
- **Artifacts:** tag `sha-<env>-<sha>-<run>-<attempt>`, label `com.myteam-platform.environment`, nomi SBOM/evidenza per ambiente e `targetEnvironment` nel provenance JSON; restano invariati i guard su `refs/heads/main`, sullo SHA esatto e le attestazioni.
- **Riproducibilità:** immagini base pinnate per digest in `deploy/docker/Dockerfile.api` e `Dockerfile.web` (`node:26-alpine@sha256:c6ad9e9c…`, `nginx:1.30.6-alpine-slim@sha256:dede8895…`), confrontate con l'indice manifest pubblico.
- **Sicurezza base image (2026-11-03):** il runner Web passa da `nginx:1.27.5-alpine-slim` — ramo EOL dal 24 giugno 2025, senza correzioni di sicurezza — a `nginx:1.30.6-alpine-slim` (stabile supportata). Invariati `USER nginx` (UID/GID 101:101 nella nuova immagine), pid `/tmp/nginx.pid` e `listen 8080`; una regressione in `tests/infra` fallisce se il ramo 1.27 viene reintrodotto.
- **Verifiche locali:** `mise exec -- pnpm check` PASS; `tests/infra` 17/17 PASS (12 nuove regressioni sulla pipeline); `actionlint .github/workflows/release-artifacts.yml` PASS; `git diff --check` pulito. Nessun build o push di immagine eseguito.
- **Design e decisioni owner:** `docs/release/PRODUCTION-RELEASE-DESIGN.md` elenca gli input mancanti — hostname/route pubblici di produzione, client Logto Web pubblico separato (issuer, audience API, callback e post-logout), namespace e path ExternalSecret, ownership PostgreSQL/backup/migrazioni, autorizzazione al deploy e signer di attestazione fidato.
- **Stato:** nessuna immagine di produzione costruita o pubblicata, nessuna modifica a `main`, cluster, registry, Logto o secret; nessun hostname o client ID inventato nel sorgente.
- **Prossimo gate:** approvazione delle decisioni owner, poi dispatch `target_environment=production` dalla protected main.

## Infra — consolidamento script post-staging (3 novembre 2026)

- **Base verificata:** `main` protetta `7a010fd5362ba01bc9cf1260684128c4e263a453`.
- **Correzioni locali:** `scripts/k8s-lease-lock.py` usa il formato Kubernetes `MicroTime` con sei cifre frazionarie; `scripts/validate-release-images.py` passa a `gh` il source digest nudo senza prefisso `sha1:`; `deploy/staging/deploy-stage.sh` esegue `pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"` dentro il container PostgreSQL.
- **Evidenza:** schema/parser Kubernetes v1.34 e verifica reale `gh` 2.103.3 su una digest GHCR pubblicata, riproducibili in `docs/infra/STAGING-SCRIPT-EVIDENCE.md`; regressioni sintetiche in `tests/infra/`.
- **Stato:** correzioni e regressioni verificate localmente; nessuna modifica al cluster, al registry, ai secret o allo stato staging.
- **Prossimo gate:** review e merge della branch dedicata; un'eventuale nuova esecuzione di staging resta responsabilità INFRA/owner.

## Web — W3: MVP Functional Advancement (1 novembre 2026)

- **Branch / Worktree:** `web/w3-mvp-functional` (originato da `codex/integration-i3-candidate` @ `faa82e873ee8e0bbf3af6c1c8297444c6257bcd2`).
- **Obiettivo raggiunto:** Avanzamento funzionale completo del sito pubblico, della PWA e dell'amministrazione sulle API Core C1.1/C1.2 esistenti, senza persistenze fittizie o alterazioni di contratti.
- **Interventi completati:**
  1. **Branding e Dynamic Theming (Mode A approvata):**
     - Scelta cromatica libera con validazione HEX rigorosa `#RRGGBB`.
     - Calcolo armoniato di contrasti e token derivati (`surface`, `border`, `textOnPrimary`) e anteprima componenti live.
     - Interfaccia di fine-tuning dei singoli token derivati con ripristino valori armonici predefiniti.
     - Checklist/wizard passo-passo guidato in Panoramica e Impostazioni.
  2. **Completamento UX Amministrativa:**
     - Aggiunta gestione **Competizioni** (`GET/POST /api/v1/admin/competitions`) in Partite.
     - Aggiunta modifica e rinvio programmazione gara (`PATCH /api/v1/admin/matches/:id/schedule`) con finestra modal dedicata per data/ora, stato gara (`scheduled`, `to_be_scheduled`, `postponed`, `cancelled`, `completed`) e motivazione.
     - Gestione tabelle touch/mobile friendly con container `.table-responsive`.
  3. **PWA Completa & Installabilità:**
     - Web App Manifest conforme (`apps/web/public/manifest.json`) con icone maskable, `id`, `scope` e modalità standalone.
     - Service Worker (`apps/web/public/sw.js`) per cache shell e gestione offline (esclusione esplicita di chiamate `/api/`).
     - Banner e supporto all'evento nativo d'installazione in Home e AppContext.
  4. **Stati applicativi e robustezza:**
     - Gestione accurata di stati vuoti, caricamento, errori HTTP e dati parziali sia in modalità DEMO che REALE (Logto OIDC / Bearer JWT).
  5. **Test & Build:**
     - 10 test suite su `@myteam/web` tutte superate (120 test passati, 0 errori).
     - Build Vite/TypeScript superata senza errori di compilazione o typecheck.
- **Dipendenze Core aperte:**
  - Nessuna persistenza locale fittizia introdotta per tabellini o eventi live: si attende il contratto C2 per le API di referto/marcatori.


**Aggiornato:** 31 ottobre 2026. **Checkpoint:** Candidato I1 (`f638217`) pubblicato su `origin/codex/integration-i0-candidate`. Candidato I2 (`162cd2c`) pubblicato su `origin/codex/integration-i2-candidate`. Candidato I3 incorpora Security Q3-R1 (`0fb810c`) su `codex/integration-i3-candidate`. Nessun merge su `main`.

## Integrations — CSI-S1 (31 ottobre 2026)

- Rapporto tecnico: `docs/spikes/csi-s1-feasibility.md`, branch autonomo `research/integrations-csi-s1` (base candidato I1 `f6382175b2fa9488994d3dfbb460d995ede97e5c`; rapporto al commit `d6031b4feea7d85610d700792cfb79262e9ae774`).
- Esito: PDF manuale documentato; API pubblica e licenza di riuso automatizzato non dimostrate. Gli estratti pubblici mostrano calendario/classifica e distinzione ufficiosa/omologata, ma l'accesso automatico a Live è stato bloccato da robots nel servizio di consultazione; nessun bypass o scraping eseguito.
- Nessun adapter, codice applicativo o schema dati modificato. L'inserimento e l'override admin restano il fallback e l'import CSI non blocca il primo deployment.
- **Prossimo gate:** localizzare la squadra MAPI nel comitato/competizione/girone corretti e ottenere dal CSI autorizzazione scritta o un export/API supportato, con ID, stato di omologazione e frequenza/condizioni d'uso verificabili.
- **Evoluzione progettuale post CSI-S1:** a seguito delle conclusioni della ricerca CSI-S1, l'utente ha approvato lo scraping CSI configurabile dall'area Admin come soluzione progettuale, soggetta alla verifica concreta di accessibilità e condizioni d'uso. Lo sviluppo del prototipo è demandato al checkpoint separato CSI-S2, workstream indipendente non incluso in I2.

## Baseline C0

- Repository locale distinta: checkout dedicato del repository sull'host di sviluppo.
- Remote: `git@github.com:SimoGatti04/myteam-platform.git`.
- Commit C0 su `main`: `66b49875acbf7d520029730702a03f3abc66bb8c`.
- Il preflight del 28 ottobre 2026 ha verificato il repository GitHub vuoto prima del primo push; il repository ora contiene la baseline C0.
- Workspace pnpm/TypeScript, Node.js `26.5.0`, pnpm `10.32.1`, API Fastify e contratti TypeBox. `GET /health` è liveness, non readiness PostgreSQL.
- Le specifiche approvate sono copiate in `docs/platform/`; gli snapshot ADR iOS pertinenti sono in `docs/decisions/ios/`. Le fonti iOS originali restano nel repository iOS separato, fuori da questo repository.

## Slice persistente Core

La persistenza applicativa è PostgreSQL 16, scelta durevole per il flusso condiviso (ADR-0002), non un database provvisorio da sostituire per l'integrazione iOS. Il branch dedicato aggiunge:

- schema SQL iniziale e runner di migrazione con checksum, applicazione esplicita e rifiuto di migrazioni già applicate ma modificate;
- servizi di dominio transazionali e audit per configurazione squadra/stagioni, giocatori, appartenenze stagionali, avversarie, competizioni e partite;
- controllo delle sovrapposizioni dei periodi di rosa, chiusura delle appartenenze e storico delle modifiche di calendario;
- pubblicazione esplicita di squadra e partite, con letture pubbliche limitate a proiezioni versionate e DTO condivisi;
- protezione delle rotte admin con verifica JWT/JWKS, issuer, audience, scadenza e scope. `platform:admin` è solo lo scope proposto: va associato alla permission reale nell'istanza Logto prima dell'uso operativo.

Le rotte, i payload e la semantica preliminare sono elencati in [docs/API.md](API.md). I contratti sono utilizzabili da Web/QA come base d'integrazione, ma non sono definitivi: coordinare eventuali modifiche ai DTO prima del loro congelamento.

## Verifiche dello slice C1 precedente — 28 ottobre 2026 (storico)

- **PASS** `pnpm check`: build dei package, type-check API/contratti/test e 6 test unitari (3 API + 3 C0), tutti superati.
- **PASS** `pnpm test:integration`: 1 test PostgreSQL superato su `TEST_DATABASE_URL` locale con suffisso `_test`; il test crea uno schema casuale isolato, applica e riapplica la migrazione e rimuove lo schema in `finally`.
- **PASS** smoke HTTP tramite il comando documentato `pnpm dev`: `GET /health` → 200 con contratto v1; `PUT /api/v1/admin/team` senza token → 503 `admin_auth_not_configured`, senza scrittura.
- **PASS** test Logto: issuer/JWKS HTTP non accettati; configurazione HTTPS pulita accettata. Il test era disallineato dal messaggio aggiornato del validatore; l'asserzione ora verifica la regola HTTPS prevista, confermata anche in `docs/OPERATIONS.md`.
- **PASS** controllo `git diff --check` e link Markdown locali (33 file, nessun target locale mancante).
- **NOT RUN** CI GitHub Actions, verifica con una configurazione Logto reale, readiness/backup/restore di produzione e deploy/K3s.

Il test JWT locale usa un JWKS effimero su loopback; è passato quando eseguito con i permessi runtime necessari. Il fallimento precedente del listener era un `EPERM` del sandbox, non un difetto del server.

## C1.1 — letture amministrative e dettaglio partita

**Stato:** implementato sul branch dedicato `codex/core-persistent-flow`, a partire da `c53db86f12ba1085fb2321d57422ff74158c8d28`; non integrato automaticamente in `main`. Contratti e policy API restano preliminari.

- Letture admin protette per stagioni, identità giocatore, appartenenze stagionali, avversarie, competizioni e partite. Le partite admin includono bozze e record non pubblicati; i filtri supportati sono `seasonId` per partite e `seasonId`/`playerId` per appartenenze. Le liste non sono paginate.
- Nuovo `GET /api/v1/public/matches/{id}`: restituisce esclusivamente il `PublicMatchDto` esistente; una partita non pubblicata/non presente restituisce 404 (e una squadra non pubblicata mantiene il 404 `public_team_not_found`). Non sono esposti risultati o eventi non disponibili.
- Intervalli di appartenenza inclusivi, entro i limiti inclusivi della stagione. Lo storico e i rientri sono ammessi se i periodi non si sovrappongono; un giorno di confine è condiviso e quindi non può appartenere a due intervalli. La data di una partita fuori stagione non è rifiutata: rinvii e competizioni protratte restano possibili. Questa è una policy tecnica provvisoria, non una decisione di prodotto; eventuali avvisi o controlli successivi richiedono coordinamento.
- Le sole modifiche amministrative restano chiusura appartenenza e aggiornamento calendario/stato partita, oltre alle scritture già esistenti. Non sono state aggiunte modifiche/eliminazioni generiche o correzioni dei legami partita.
- `docs/API.md` documenta tutte le rotte, query, DTO, privacy, semantica dei 404, non-paginazione e limiti. I DTO TypeBox in `packages/contracts/src/platform.ts` sono dichiarati preliminari.

### Verifiche C1.1 — 28 ottobre 2026

- **PASS** `pnpm check`: build dei package, type-check API/contratti/test e test unitari (3 test API + 3 test condivisi, 6 totali). Include il test del listener JWKS locale su loopback e i test della configurazione Logto.
- **NOT RUN — prerequisito assente** `pnpm test:integration`: il comando è stato avviato ma si è fermato prima di connettersi a PostgreSQL perché `.env` e `TEST_DATABASE_URL` non sono presenti. La suite d'integrazione PostgreSQL resta da eseguire; nessun container o database è stato avviato o modificato.
- **NOT RUN — prerequisito assente** smoke test HTTP dell'API: `.env`/`DATABASE_URL` non sono presenti e `apps/api/src/index.ts` rifiuta l'avvio senza `DATABASE_URL`. Non si dichiara verificata l'API via rete in questo checkpoint.
- **PASS** analisi dei due precedenti errori: il test che avvia un listener JWKS locale è passato con i permessi runtime autorizzati, quindi il precedente `EPERM` era una limitazione del sandbox e non un difetto applicativo. Il test Logto conferma invece la policy desiderata: issuer e URL JWKS devono essere HTTPS puliti; URL HTTP sono rifiutati, HTTPS è accettato. In C1.1 non sono stati cambiati né validatore né asserzioni Logto per ottenere un PASS.
- **PASS** `git diff --check` sul diff finale C1.1.

Web e QA sono stati informati delle rotte additive, della proiezione pubblica limitata e del comportamento sulle date; riceveranno lo SHA del commit pubblicato per l'integrazione dai propri branch/worktree.

## C1.2 — immutabilità delle partite completate e integrazione

**Stato:** implementato sul branch dedicato `codex/core-persistent-flow`, a partire da `3c99e4ec785c1cea1cbe8bb8e1070c278b770740`; nessun merge automatico su `main`. Non sono cambiati percorsi, DTO o schemi condivisi rispetto a C1.1.

- `PATCH /api/v1/admin/matches/{id}/schedule` ora rifiuta con `400 completed_match_schedule_is_immutable` ogni tentativo di aggiornamento se il record persistito è già `completed`, oltre a continuare a rifiutare la transizione verso `completed`. Il flusso dei risultati non è implementato.
- La regressione d'integrazione semina in PostgreSQL una partita completata, tenta di modificarne insieme data e stato e verifica errore, immutabilità di data/stato e nessuna nuova riga nello storico. È una prova reale quando eseguita con `TEST_DATABASE_URL`, non sostituibile da un mock.
- Le letture admin C1.1 sono state verificate in `docs/API.md`: stagioni, giocatori, appartenenze, avversarie, competizioni e partite (comprese bozze/non pubblicate) restano protette e non hanno cambi incompatibili in C1.2. I DTO TypeBox restano preliminari.
- Compatibilità Web: il worktree W1 usa `GET /api/v1/admin/team` e le scritture del flusso, ma il client `apps/web/src/services/api.ts` non espone ancora metodi per le letture admin di collezione. Backend e documentazione sono pronti a integrarle; il caricamento/listing di tali collezioni dal pannello resta da collegare lato Web.
- `docs/TESTING.md` documenta `pnpm --filter @myteam/api dev` e la prova manuale admin → PostgreSQL → pubblicazione → API pubblica → browser, con prerequisiti Logto e database locale espliciti.

### Verifiche C1.2 — 28 ottobre 2026

- **PASS** `pnpm check`: build dei package, type-check API/contratti/test e 6 test automatici (3 unitari API e 3 test API condivisi).
- **PASS** `git diff --check` sui file modificati.
- **NOT RUN — prerequisito assente** `pnpm test:integration`: nel worktree non esiste `.env`, `TEST_DATABASE_URL` e `DATABASE_URL` non sono definite nell'ambiente. Non è stato avviato né modificato alcun database o container; l'accesso al socket Docker è stato negato e non è stato ritentato.
- **NOT RUN — prerequisiti assenti** smoke HTTP ed E2E browser: mancano la configurazione autorizzata del database locale e le credenziali/configurazioni Logto di sviluppo. Nessuna configurazione Logto reale è stata cambiata.

## Ownership e risorse locali

- Core: `apps/api/`, `packages/contracts/` e configurazione/architettura condivise.
- Web: `apps/web/`; QA: `tests/`; Integrations: `packages/integrations/`. Nessun file di proprietà di questi altri moduli è stato modificato.
- `pnpm dev` e lo smoke HTTP sono terminati. Il container Compose `myteam-platform-postgres-1` (`postgres:16-alpine`) era già presente e healthy; non è stato avviato, arrestato o riconfigurato. Il volume persistente è stato lasciato intatto.
- `.env` locale resta ignorato da Git. Non committare credenziali o segreti.

## Non incluso / prossimo coordinamento

Frontend/PWA, flussi OIDC browser, sincronizzazione iOS, SSE/LIVE completo, provider o scraping CSI, risultati/statistiche, votazioni, contenuti, CI, deployment e mutazioni K3s restano fuori da questo checkpoint. Il passo d'integrazione è condividere i contratti preliminari con Web e QA e poi definire gli adapter/provider senza cambiare la gerarchia delle fonti di ADR-0008.

## QA Release Gate Q3 — revisione candidato integrato

Al 31/10/2026, il candidato `codex/integration-i0-candidate` @ `f6382175b2fa9488994d3dfbb460d995ede97e5c` ha superato i gate locali build/typecheck, suite automatica, PostgreSQL reale e browser E2E con verificatore admin sostitutivo. QA ha emesso **NO-GO per merge/release** finché restano aperti i finding di validazione/configurazione OIDC e finché il gate CI remoto non esiste; Logto staging e deployment sono **NOT RUN**. Il flusso admin→PostgreSQL→API pubblica→Web è verificato nel perimetro di test, non equivale a production-ready. Vedere [rapporto Q3](qa/CHECKPOINT-Q3-REPORT.md). Prossimo gate: remediation Web dei finding Q3-AUTH-01/02, definizione dei controlli CI e verifica Logto/deploy su staging autorizzato.

## CI Baseline (CI-C1)

- Branch: `ci/c1-release-gates` basato su `f6382175b2fa9488994d3dfbb460d995ede97e5c`.
- Workflow GitHub Actions: `.github/workflows/ci.yml`.
- Runner: `ubuntu-latest` (standard Linux, costi e risorse controllate).
- Servizio: PostgreSQL 16 (`postgres:16-alpine`) effimero su porta 54329 con database di test `myteam_platform_test`.
- Gate automatizzati:
  1. Integrità lockfile: `git diff --exit-code pnpm-lock.yaml` con pnpm frozen lockfile.
  2. Root Build, Typecheck e Test: `pnpm check` (compilazione contratti, API, web e unit test).
  3. Web Vitest Suite: `pnpm --filter @myteam/web test` (96 test di componenti e store).
  4. QA Vitest Suite: `pnpm --filter @myteam/web exec vitest run --config ../../tests/vitest.qa.config.ts` (28 test di sicurezza OIDC, logout e isolamento).
  5. QA Node Suite: `pnpm exec tsx --test tests/api/*.test.ts tests/contracts/*.test.ts tests/auth/*.test.ts tests/q1/*.test.ts tests/integration/admin-pipeline-in-memory-integration.test.ts` (33 test di scenari, JWT e contratti).
  6. PostgreSQL Integration: `pnpm test:integration` e `pnpm exec tsx --test tests/integration/postgres-real-concurrency-and-rollback.test.ts tests/integration/postgres-real-onboarding-and-lifecycle.test.ts` (7 test reali con schema isolato temporaneo e rollback).
- Sicurezza: `permissions: contents: read`, zero segreti produttivi, zero deploy, solo pull_request/push standard.
- Esito primo run remoto: **SUCCESS** (Run #1, ID 41206638980 su GitHub Actions, branch `ci/c1-release-gates`).
- Limiti attuali della CI remota: Playwright Browser E2E e suite iOS non sono coperti dalla CI remota per ragioni di footprint/dipendenze; restano coperti da gate ed evidenze locali dedicate.

## Consolidamento candidato I2 e stato dei gate (31 ottobre 2026)

- **Branch candidato:** `codex/integration-i2-candidate` (worktree `integration-i2`).
- **Base:** Candidato I1 (`f6382175b2fa9488994d3dfbb460d995ede97e5c`), integrato, testato e pubblicato su `origin/codex/integration-i0-candidate`.
- **Revisioni consolidate in I2:**
  - CI-C1 (`996d08d5f4f78097edca850a556f97e87587ce3f`): baseline GitHub Actions `.github/workflows/ci.yml`.
  - QA Q3 (`e192451d55392c71e9780a8652e024747321c29a`): release gate review e pacchetto evidenze E2E/PostgreSQL.
  - CSI-S1 (`d19915e96d90c92a7dabac680c9b466149ce28ea`): studio di fattibilità integrazioni CSI.
- **Stato gate e verdict QA:**
  - QA Q3 ha emesso **NO-GO per merge/release** sul candidato I1 per via dei finding aperti di configurazione e validazione OIDC (`Q3-AUTH-01` e `Q3-AUTH-02`).
  - I finding `Q3-AUTH-01` e `Q3-AUTH-02` restano **APERTI** fino alla verifica formale e indipendente della remediation in corso nel ramo `security/q3-oidc-hardening` (non incorporato in I2).
  - La CI remota GitHub Actions è ora attiva e ha superato il primo run; Browser E2E e iOS rimangono gestiti via test harness locali.
- **Stato integrazioni CSI:**
  - CSI-S1 è concluso come pura ricerca (nessun adapter o modifica a schema/codice).
  - L'utente ha successivamente approvato lo scraping configurabile da Admin; il prototipo è assegnato al checkpoint **CSI-S2** (workstream indipendente da I2).
- **Nessun merge su main, nessun deploy e nessuna alterazione di I1.**

## Consolidamento candidato I3 e Security Q3-R1 (31 ottobre 2026)

- **Branch candidato:** `codex/integration-i3-candidate` (worktree `integration-i3`).
- **Base:** Candidato I2 (`162cd2c2e61d0fc58a9ffba1ab8d2e0713f908b1`), che include CI-C1, QA Q3 e CSI-S1.
- **Revisione Security incorporata:** `security/q3-oidc-hardening` (`0fb810cfabdce07b0ca3ae8a4ade95c2edfeb278`).
- **Stato CI e Remediation:**
  - **CI-C1:** Pipeline GitHub Actions pienamente integrata e verificata con esito SUCCESS sui run remoti di baseline e candidato I2.
  - **Security Q3-R1:** Incorporata con successo nel candidato I3 con modifiche strettamente confinate al modulo Web (`apps/web/src/services/oidc.ts`, test correlati).
  - **Remediation Q3-AUTH-01 / Q3-AUTH-02 implementata:**
    - Confronto esatto di issuer/discovery/ID token senza normalizzazioni permissive o rimozione slash.
    - Validazione restrittiva dell'audience con client ID obbligatorio, supporto per audience multiple tramite `VITE_LOGTO_TRUSTED_AUDIENCES` e controllo mandatorio di corrispondenza `azp` (OpenID Connect Core 1.0 §3.1.3.7).
    - `VITE_LOGTO_TRUSTED_AUDIENCES`: opzionale, valore predefinito restrittivo (vuoto/assente). Se assente, qualsiasi audience aggiuntiva rispetto a `appId` comporta il rigetto immediato. Non configurare audience aggiuntive senza necessità formale verificata.
    - Protocollo HTTPS tassativo su issuer ed endpoint OIDC (`authorization_endpoint`, `token_endpoint`, `end_session_endpoint`).
    - Esclusione categorica di credenziali utente e frammenti (`#`) negli URL; parametri query proibiti per l'issuer e consentiti solo ove previsto dalle specifiche per gli endpoint.
    - Configurazione `redirect: 'error'` su fetch di discovery e token exchange per prevenire redirect hijacking.
  - **Stato dei Gate e Verdict QA:**
    - I finding di sicurezza Q3-AUTH-01 e Q3-AUTH-02 dispongono di una remediation implementata e coperta da test unitari/integrazione approfonditi (111 test Web Vitest totali, di cui 37 test dedicati OIDC security e regressioni).
    - **La chiusura formale e indipendente dei finding è ancora PENDENTE** in attesa della revisione e validazione autonoma di QA (prevista nel checkpoint Q4).
    - **Logto staging reale e deployment rimangono NOT RUN**: nessun test sintetico o su mock è presentato come prova di login reale con l'Identity Provider remoto.

## Core — Readiness Endpoint R1 (31 ottobre 2026)

- **Branch autonomo:** `core/readiness-r1` (base I3 `faa82e873ee8e0bbf3af6c1c8297444c6257bcd2`).
- **Obiettivo:** Introduzione endpoint `/ready` separato da `/health` per il gate di readiness applicativo in staging e produzione.
- **Dettagli implementativi:**
  - `GET /health`: liveness del processo, completamente disaccoppiato dal database PostgreSQL. Restituisce HTTP 200 `{ status: "ok", service: "myteam-platform-api", apiVersion: "v1" }`.
  - `GET /ready`: probe di readiness a traffico servibile. Esegue probe `SELECT 1` con timeout limitato (default 2s) e gestione fail-closed. Nessuna esecuzione o applicazione automatica di migrazioni.
  - Comportamento fail-closed: restituisce HTTP 503 `{ status: "not_ready", service: "myteam-platform-api", apiVersion: "v1", error: "service_unavailable" }` in assenza di pool, timeout o errore di connessione/query. Nessun dettaglio interno o credenziale esposta.
  - Restituisce HTTP 200 `{ status: "ready", service: "myteam-platform-api", apiVersion: "v1", database: "connected" }` solo con connettività PostgreSQL verificata.
- **Schemi e contratti:** Aggiornato `packages/contracts/src/health.ts` con `ReadyOkResponseSchema` e `ReadyUnavailableResponseSchema`.
- **Test:** Aggiunti unit test dedicati `apps/api/test/unit/readiness.test.ts` e contratto API `tests/api/ready.test.ts` a copertura di pool sano, pool assente, errore query, timeout, assenza leak credenziali e indipendenza di `/health`.
- **Vincoli:** Nessuna modifica a manifest INFRA, Web, iOS, Logto o CSI. Nessun merge su main o I3.

## Core Readiness R3 — ricostruzione locale per gate I4 (2 novembre 2026)

- **Origine verificata:** la ricerca locale e le ref disponibili non contengono il commit R2 `21cfba4a33f1bf7f412881c256526fabe5231be4` né il commit R3 dichiarato in precedenti handoff `843e9f4a6a34220ac0278e86a265572fe311708b`. Il report QA Platform R2 / Infra S1-R3 (`qa/platform-r2-infra-r3-review` @ `74e86803adf16da23c2f478201c33a28383bb3fc`) è disponibile, letto integralmente; il QA vi documenta il leak su PostgreSQL 16 con `pool.max=1` e acquisizione `pool.connect()` tardiva.
- **Candidato ricostruito, non recuperato:** branch `core/readiness-r3-reconstructed`, creato su worktree isolato da `origin/core/readiness-r1` @ `58145314fae1588616de8f9680332a27f4cfbe7e`. Non si afferma ancestry o equivalenza con gli SHA R2/R3 mancanti. Questo checkpoint ricostruisce il probe client-based, single-flight e il guard di congestione dal finding/report, poi aggiunge cleanup per acquisizioni tardive.
- **Implementazione:** timeout complessivo copre acquisizione e `SELECT 1`; `release(error)` distrugge il client su errore/timeout. Il listener immediato su `pool.connect()` rilascia e scarta un client arrivato dopo il timeout e osserva rigetti tardivi. Lo stato per pool impedisce probe duplicati concorrenti; se un'acquisizione non cancellabile resta pendente dopo il timeout, retry successive falliscono chiuse senza accodare un'altra acquisizione fino alla sua risoluzione. `/health` non usa il pool; `/ready` non controlla né applica migrazioni/schema.
- **Verifiche:** riproduzione controllata del pattern `Promise.race(pool.connect())` su PostgreSQL 16: dopo timeout e sblocco acquisizione, il client resta checked-out (`totalCount=1`, `idleCount=0`, `waitingCount=0`) senza handler; cleanup manuale del reproducer eseguito. Suite unit API: **17 PASS**, di cui 14 test readiness-focused. Integrazione PostgreSQL 16 effimera: **2 PASS**, incluso pool `max=1`, acquisizione tardiva scartata, nessun client residuo e retry `SELECT 1` riuscito. Build e typecheck in `pnpm check`: **PASS**; suite complessiva del comando **FAIL limitato** sul commit Core iniziale perché `tests/api/ready.test.ts` usava un mock con solo `query()` mentre il probe richiede `connect()`; il commit QA `14fda6d93dd34d1de7c7f7488fed4c637ad7a0bd` aggiorna il fixture senza cambiare il contratto. Le suite integrate restano da rieseguire in I4. Dettagli nel report di consegna del checkpoint.
- **Prossimo gate:** riesecuzione delle suite integrate, QA indipendente sul commit ricostruito e riesame congiunto I4. Il timeout interno resta 2.000ms; Infra deve verificare un `timeoutSeconds` esterno con margine (3s indicato dal report QA). Nessuna modifica Infra, push, merge, deploy o operazione cluster eseguita/autorizzata.
## Web W3-R1 — P1 OIDC e remediation P2 responsive (2 novembre 2026)

- **W3-PWA-01: CLOSED, senza modifiche alla remediation P1.** Test Chromium production con soli `code/state` sintetici: regressione positiva sul worker W3 v1, callback online non memorizzato, callback offline fail-closed, rimozione cache v1, conservazione cache estranea e attivazione controllata multi-scheda. Report: `docs/qa/CHECKPOINT-WEB-W3-R1-P1-OIDC-REPORT.md`.
- **P2 contrasto: verificato come già implementato nel WIP** con luminanza relativa/rapporto WCAG, caso `#808000` (testo nero AA); l’override manuale resta libero e mostra un avviso quando il rapporto testo/primario è sotto 4.5:1. Suite Web: 138 test PASS.
- **P2 overflow mobile: corretto e verificato in Chromium.** Prima: a 320 px l’admin Partite raggiungeva 323 px e l’admin Rosa 476 px (a 360 px Rosa 476 px). Dopo il fix, Partite/Rosa pubbliche e admin hanno `documentElement.scrollWidth === innerWidth` a 320, 360, 375, 390 e 414 px; la tabella Rosa resta scorribile nel proprio wrapper (602 px di contenuto dentro 286 px visibili a viewport 320 px, documento sempre 320 px).
- `pnpm check` (build/typecheck/test monorepo), suite Web (138 test) e regression Chromium P1: **PASS**. La matrice Chromium responsive è una prova manuale/diagnostica con dati DEMO sintetici; non è stata aggiunta al runner automatico.
- **Non equivale a GO W3-R1 generale.** `CACHE_VERSION` rimane il valore fisso `v2`: invalidazione per build/asset fingerprinted e click UI di aggiornamento/reload non sono coperti. Login/logout Logto reale non eseguito. Nessuna verifica indipendente QA3 in questo checkpoint.
- **Prossimo gate:** re-QA indipendente QA3 su P1/P2; poi valutazione separata del versionamento build e del ciclo completo di aggiornamento PWA. Nessun push, merge o deploy.

## Candidato locale I4 Web + API + Infra (2 novembre 2026)

- **Base:** I3 `faa82e873ee8e0bbf3af6c1c8297444c6257bcd2` (verificato sul branch remoto `codex/integration-i3-candidate`).
- **Revisioni integrate con merge ordinari:** Core Readiness R3 ricostruito `418bac465b0eca4f3371468594dfa7a29c7302f0`, fixture QA `14fda6d93dd34d1de7c7f7488fed4c637ad7a0bd`, Infra S1-R4 ricostruito `d1be5b5064fdd9e56c9a03e154467bbcf2b6ea6d`, Web W3-R1 corrente `51575be7c21acfe2393d410928740037b6a91ae6`. Gli SHA R3/R4 originali persi non sono dichiarati recuperati né sostituiti: i commit sopra sono ricostruzioni locali identificate dai propri SHA.
- **Conflitto documentale:** `docs/STATUS.md` riconciliato conservando i checkpoint Core e Web, senza alterare i loro esiti storici; il fixture Core readiness aggiornato dal commit QA è registrato e il riesame indipendente resta pendente.
- **Verifiche locali sul candidato:** `pnpm install --frozen-lockfile` PASS (pnpm store riutilizzato); `pnpm check` PASS; Web Vitest **138 PASS**; QA Vitest **28 PASS**; QA Node/API/contratti/auth **71 PASS, 1 SKIP** (lo skip è il browser E2E, non un PASS). Le verifiche che richiedono listener loopback sono state eseguite con permessi runtime autorizzati.
- **Infra:** build statiche Kustomize PASS per `01-bootstrap`, `02-migration`, `03-apps` e `04-routing`. Nessun `apply`, deploy, accesso/modifica K3s o gestione di credenziali.
- **NOT RUN / gate aperti:** PostgreSQL reale non eseguito perché `TEST_DATABASE_URL` non è configurata; browser E2E e QA Web indipendente restano in corso; CI remota sul candidato non avviata perché il branch non è stato pubblicato. Nessun login Logto reale o staging verificato.
- **Perimetro:** iOS escluso da I4 Web+API secondo decisione dell'utente; nessun deliverable o finding iOS è incluso nel gate.
- **Esito:** candidato locale per handoff QA, **non è un GO di release**. Prima di una promozione servono chiusura QA indipendente Web/API, PostgreSQL reale su database isolato `*_test`, CI sul commit pubblicato e gate Infra/registry/GHCR e staging autorizzati.

## I4 Web + API release-prep candidate (2 novembre 2026)

- **Release-prep branch:** `integration/i4-web-api-release-prep`, worktree isolato. Base di release-prep verificata: `6d754a1983cba475b37e961a3bdc11c4d85a2f9f`.
- **Catena verificata:** I4 codice/infra `e567deee1209c05074ac8f7129b2c2fd1e243b1a` → BUILD workflow `1004ba90de30386320409345a253ec5c38244480` → correzione runbook signer `6d754a1983cba475b37e961a3bdc11c4d85a2f9f`. Ogni SHA è antenato del branch di release-prep; iOS resta escluso.
- **Validazione locale sul source SHA `6d754a1`:** installazione frozen completata; `mise exec -- pnpm check` PASS (build/typecheck, API unit 17/17 e API HTTP 5/5); Web Vitest 138/138 PASS; Kustomize staging 4/4 PASS; `actionlint .github/workflows/release-artifacts.yml` PASS.
- **Decisione PR:** **GO CON RISERVE per revisione della PR del candidato Web+API/BUILD**, non è autorizzazione a merge o release. La chiusura QA browser indipendente resta richiesta per il gate Web end-to-end. Usare il full SHA del branch release-prep come source revision sottoposta a revisione; il commit protetto risultante su `main` avrà uno SHA diverso.
- **Gate release:** **NO-GO per GHCR/staging/deploy.** Nessun workflow è stato lanciato; attestazioni e digest GHCR, strict provenance, accesso/pull, Logto reale e staging non sono stati verificati. Solo dopo il normale merge protetto e l'approvazione del release owner, il dispatch manuale deve essere eseguito da `main` con `source_commit` uguale allo SHA completo del run su `main`, come specificato nel runbook. Non usare lo SHA del branch come se fosse già lo SHA protetto di `main`.

## Candidato I5 Web+API isolato, senza import iOS (2 novembre 2026)

- **Branch locale:** `integration/i5-web-api-scoped-candidate`, worktree isolato; base esatta `main` @ `66b49875acbf7d520029730702a03f3abc66bb8c`.
- **Sorgente verificata:** PR #2, `integration/i4-web-api-release-prep` @ `7389d3252fecccefe0a9aa9b3a8f0ec1331809e8`. Sono stati trasferiti i cambiamenti tracciati Web/API, CI, infra documentale e QA, escludendo l'intero albero `apps/ios/` e i documenti/sezioni di importazione o migrazione iOS. Il rapporto R1-D della copia iOS è stato rimosso da questo stato; il documento delle decisioni iOS C4 è escluso da questo candidato Web/API-only e resta nel flusso di revisione iOS separato. I requisiti di prodotto approvati restano preservati.
- **Riconciliazione documentale:** `AGENTS.md` è mantenuto coerente col ramo senza `apps/ios/`; README distingue lo stack Web/API incluso dalla sincronizzazione iOS non inclusa; l'indice piattaforma non collega i rapporti di migrazione esclusi. Requisiti di prodotto e rapporti QA storici non pertinenti all'import sono conservati.
- **Validazione locale I5:** frozen install PASS; `pnpm check` PASS; Web Vitest **138 PASS**; QA Vitest **28 PASS**; QA Node **71 PASS, 1 SKIP** (browser E2E separato); PostgreSQL 16 usa container usa-e-getta solo loopback, suite API **2 PASS** e suite PostgreSQL QA **6 PASS**; Docker Web build e smoke Chromium di sicurezza con Logto sintetico **PASS**; Kustomize staging **4/4 PASS**; actionlint sui tre workflow **PASS**.
- **Workflow CI:** sola correzione di quoting su `$GITHUB_ENV` nel workflow CI dopo finding shellcheck SC2086; nessuna condizione di gate è stata rimossa o indebolita.
- **Stato:** candidato preparato localmente per handoff a QA indipendente. Nessun push, PR, merge, pubblicazione GHCR o deploy; Logto reale e staging non verificati.

## Core — motore votazioni, slice fondazionale (5 novembre 2026)

- **Branch locale:** `core/voting-foundation`, worktree isolato; base verificata `origin/main` @ `dfa70debcd5339d7829ec57b3bc6e14e4b42a9d5`. Nessun push, merge o deploy.
- **Implementato:** migrazione additiva `db/migrations/0003-voting-polls.sql` (`polls`, `poll_candidates`, `poll_votes`, `poll_winners` con vincoli dichiarativi); contratti `Poll*` in `packages/contracts/src/platform.ts`; service `createPoll`/`replacePollCandidates`/`open`/`close`/`announce`/`cancel`/`castVote`/proiezioni pubbliche e amministrative; rotte admin sotto `/api/v1/admin/polls` e rotte pubbliche `/api/v1/public/polls`; audit per ogni transizione.
- **Semantica:** stati `draft → open → closed → announced` con `cancelled` laterale; candidature sostituibili solo in `draft` e congelate all'apertura; un voto per browser garantito da `UNIQUE (poll_id, voter_key_hash)` con sola impronta SHA-256 persistita; `results`/`winners`/`totalVotes` pubblici solo dopo `announce`; nessun conteggio live.
- **Limite dichiarato:** la distinta/lineup non è ancora modellata, quindi POTM e Player of the Month falliscono chiusi (`409 poll_eligibility_unavailable`) invece di accettare candidature inventate. I sondaggi generici sono operativi.
- **Coordinamento statistiche:** i riconoscimenti si contano da `poll_winners`, una riga per vincitore (le vittorie condivise valgono N), e i premi storici senza votazione richiedono una tabella dedicata nella slice statistiche; il motore non produce presenze, minuti o statistiche. Dettagli in `docs/VOTING-ENGINE-FOUNDATION.md`.
- **Test:** `pnpm check` PASS (build, typecheck, unit 12/12 votazioni, suite esistenti senza regressioni); integrazione PostgreSQL 16 reale su container effimero `*_test` **4/4 PASS**, inclusa la race di voti concorrenti con un solo ballot persistito.
- **Stato:** slice fondazionale pronta per revisione indipendente, **non** integrata in release. Restano fuori statistica candidati, premi storici, correzione del voto e rate limit distribuito.

## Core — votazioni, remediation P1 post-QA (5 novembre 2026)

- **Branch:** `core/voting-foundation` (worktree isolato), quattro commit correttivi sopra lo SHA `3be200a`. Nessun push, merge o deploy.
- **P1(a) proxy/rate limit/cookie:** `TRUST_PROXY` configurabile (IP/CIDR espliciti o hop 1..10, rifiuto di `true`/`*`/`all`/`/0` all'avvio, default nessun trust). Con proxy fidato `X-Forwarded-For` ripristina il rate limit per client e `X-Forwarded-Proto: https` rende il cookie `Secure`; con proxy non fidato gli header sono ignorati. Contratto di deployment per Infra in `docs/OPERATIONS.md`.
- **P1(b) gate pubblicazione:** elenco, dettaglio e voto richiedono `team_profile.published_at`; squadra in bozza → `404 public_team_not_found`, nessun cookie emesso e nessun ballot scritto.
- **P1(c) finestra scaduta:** la proiezione pubblica riporta `closed` per un sondaggio con `closes_at` trascorso (nessuna scrittura da `GET`); la prima mutazione registra `poll_auto_close` in audit con `closed_at` derivato da `closes_at`.
- **P1(d) policy annuncio:** solo vincitori dalla testa della classifica; zero voti → `409 poll_no_votes`; sottoinsieme stretto di un pareggio a ≥3 → `409 poll_winner_selection_invalid`; pareggio risolto con un pari merito o con vittoria condivisa; nessun override. L'audit registra lo snapshot della classifica.
- **Difetti aggiuntivi trovati dai test:** il cookie votante veniva emesso anche per voti rifiutati; le righe audit della stessa transazione condividevano `now()` lasciando indeterminato l'ordine (ora `clock_timestamp()`).
- **Test:** `pnpm check` PASS (52 test API + 5 root, 0 fail); integrazione PostgreSQL 16 reale effimera 7/7 PASS.
- **Stato:** pronto per re-QA indipendente. Restano aperti il gate Infra su `TRUST_PROXY`, POTM/POM (distinte non modellate) e la slice statistiche.

## Core — votazioni, fix P1/R3 auto-close non rollbackabile (6 novembre 2026)

- **Branch:** `core/voting-foundation` (worktree isolato), sopra `d262c07`. Nessun push, merge o deploy.
- **Finding QA R2 (High):** l'auto-close di un sondaggio scaduto avveniva dentro la transazione di `announce`. Un annuncio rifiutato (`poll_winner_not_top`, `poll_no_votes`, `poll_winner_selection_invalid`) faceva rollback dell'intera transazione, perdendo la chiusura e l'audit `poll_auto_close` promessi dalla documentazione.
- **Correzione:** l'auto-close è ora un'operazione autonoma e idempotente (`autoCloseElapsedPoll`) in transazione dedicata, committata **prima** della validazione dell'annuncio, con `UPDATE ... WHERE status = 'open' AND closes_at <= now()` come punto di serializzazione. Due annunci concorrenti o un annuncio in corsa con un `close` manuale producono una sola chiusura e una sola riga di audit; i retry non duplicano nulla. Il sondaggio resta `closed` ma non annunciato, quindi senza risultati esposti.
- **GET invariati:** la scadenza resta una proiezione di sola lettura; nessun `GET` scrive finché non arriva una mutazione.
- **Test:** `pnpm check` PASS; integrazione PostgreSQL 16 reale 8/8 PASS, incluso il nuovo caso *annuncio rifiutato su poll scaduto* (chiusura persistita, un solo audit, retry idempotente, annuncio valido che prosegue, nessun risultato prematuro) e la race di due annunci concorrenti. Il nuovo test è stato verificato fallire contro il codice difettoso.
- **Stato:** pronto per QA indipendente R3.

## Candidate I6 isolato (6 novembre 2026)

- **Stato:** snapshot storico non pubblicato.
- **Baseline e sorgenti:** baseline `66b49875acbf7d520029730702a03f3abc66bb8c`. Core Voting R3 `91cbd00a098e270b96aefda0810908bd19f74a06` → merge `0cabacf`; Web Voting R4 `676f203822c21c15557d7a6c4fff0ec8a83cfc57` → merge `b96a2ec`; Lineups L2 `9ab485fc0294b1f1d8b9dc60226e0f8979813d66` → merge `6748cf2`; Stats R5 `f8a2666cf5d80cf7e6eb8aed1846a7a3c03be6b3` → merge `cac5e52`. Tutti i target sono stati trovati in cloni locali; ancestry verificata sullo stesso baseline, senza fetch di rete. Docs code-first `68d15fd9f92241dd62f4ac44b0c36d8d058ac420` non integrato: fuori perimetro I6.
- **Risoluzioni:** `docs/STATUS.md` ha avuto conflitto tra snapshot concorrenti; conservato il testo preesistente del candidato e aggiunto questo checkpoint. Nessun conflitto su `package.json`, `pnpm-workspace.yaml` o `pnpm-lock.yaml`. I test stats sono stati adattati alla catena unificata `0001→0002→0003 voting→0004 lineups` (niente migrazione voting duplicata). `createApp` registra lineups con lo stesso `AdminTokenVerifier` Core e registra stats pubbliche; l'E2E lineups verifica il percorso assemblato.
- **Verifiche locali:** `pnpm install --frozen-lockfile` PASS; `pnpm check` PASS (build/typecheck/unit suite); `pnpm --filter @myteam/api test:integration` PASS su PostgreSQL 16 effimero con `TEST_DATABASE_URL` loopback `*_test` e credenziali sintetiche, senza test saltati; E2E reale PostgreSQL 16/Fastify/Vite/Chromium PASS: cookie votante `httpOnly` emesso una volta, secondo voto rifiutato, risultati assenti prima dell'annuncio, policy vincitore non-top rifiutata, risultati visibili solo dopo annuncio, viewport mobile senza overflow. `git diff --check` PASS per il commit d’integrazione locale; sul range completo baseline→candidato restano trailing whitespace in fixture/evidenze Web/QA importate dalle slice, lasciate intatte per preservare i record sorgente. Container e processi creati per i test sono stati arrestati; schema temporaneo pulito dall’harness.
- **Sicurezza/privacy:** il gate stats richiede team pubblicato (`team_profile.published_at` non null); le route pubbliche non espongono diagnostica admin. Le statistiche usano nomi visualizzati approvati e non PII dei votanti. Le distinte non vengono interpretate come presenze/minuti; nessun assist/minuto o dato sintetico aggiunto.
- **Non verificato / prossimo gate:** auth interattiva contro Logto STAGING non eseguita; nessuna verifica operativa di trust-proxy su staging. Serve QA indipendente sul candidato persistito in un'area stabile e review delle evidenze prima di rivalutare readiness. Nessun GO release: Logto reale e trust-proxy restano gate espliciti.

## Feature branch verification — persistent standings (6 novembre 2026)

- `feat/i7-standings` adds migration `0005-competition-standings.sql` (additive), immutable complete table revisions, stable season/opponent/team identity, source and observed timestamp, official/provisional distinction, explicit publication, stale-write revision checks and `audit_events` entries.
- Authenticated admin endpoints and public gated full-table/position projections are registered from `createApp`; no frontend, provider fetch, or result-derived standings were added. API behavior and request shapes are documented in `docs/API.md`.
- Verification: `pnpm install --frozen-lockfile` and `pnpm check` pass (build, typecheck, unit/API tests; Web reports the existing >500 kB bundle warning). PostgreSQL integration suite was not run: `TEST_DATABASE_URL` is absent and `pg_isready` is unavailable; it requires a local PostgreSQL 16 `*_test` database. No push, merge, or deployment performed.

## Candidato I7 — selezione admin nelle distinte storiche (7 novembre 2026)

- **Branch/worktree:** `integration/i7-candidate`; preflight iniziale verificato su HEAD `32310b64b151e5edc60c4347f247ac02e156fd1a`, branch corretto e worktree pulito. Nessun accesso a checkout canonico, altri worktree, remoto o ambienti reali.
- **Decisione applicata:** per le partite `completed`, l'editor admin cerca nell'anagrafica persistente e consente qualsiasi giocatore esistente, senza vincolo di membership stagionale; conserva sempre le selezioni salvate. Gare non completate mantengono l'elenco della rosa attiva, senza rimuovere selezioni già salvate.
- **Confini:** route di distinta resta admin-only; il dominio verifica ID giocatore esistente, unicità e `expectedRevision`, non la membership. Nessuna modifica alle regole POTM/POM, API pubbliche, eventi o statistiche di partecipazione. La UI esplicita che distinta non equivale a presenza/minuti/eventi.
- **Verifiche locali:** `mise exec node@26.5.0 pnpm@10.32.1 -- pnpm check` PASS; Web Vitest 20 file / 198 test PASS; `git diff --check` PASS. Test integrazione PostgreSQL non eseguiti: `TEST_DATABASE_URL` e `.env` assenti; Docker non avviato.
- **Prossimo gate:** eseguire la suite integrazione su PostgreSQL 16 locale `*_test` disponibile, quindi revisione e commit nel solo branch candidato. Nessun push/merge/deploy autorizzato.
