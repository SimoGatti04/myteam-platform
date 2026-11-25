# Architettura

**Stato tecnico verificato al 12 novembre 2026, aggiornamento del perimetro funzionale al 14 novembre 2026:** backend autonomo su `main`, con workspace API/contratti/statistiche/integrazioni. La produzione non è stata dichiarata conforme al nuovo contratto; nessun deploy autorizzato.

## Architettura target G1 — APPROVATA 18/11/2026, NON implementata

Mantenere **un unico backend Fastify/PostgreSQL come monolite modulare**, senza microservizi: **dominio puro**, **servizi applicativi**, **porte/interfacce**, **adapter PostgreSQL**, **HTTP/Fastify e gate autorizzativi server-side**, **bootstrap/configurazione** e **adapter OIDC configurabili e integrazioni CSI**. Mantenere i package `contracts`, `stats` e `integrations` con dipendenze dirette correttamente; `platform/` è facciata temporanea da decomporre in tranche piccole senza cambiare API, DTO, SQL, dati o semantica. Il Core pubblico non deve dipendere da UI o topologia privata. **G0 ancora parziale; G2 avviato con sei micro-tranche verificate: voter cookie, error handler, status route HTTP, validazioni pure evento match e date roster, documentate in [STATUS.md](STATUS.md); G3 non attestato**. L'approvazione di G1 non attesta la realizzazione della separazione completa, né la conformità delle nuove funzionalità.

## Stato attuale verificato

- `main` contiene il backend Fastify (`apps/api`), contratti TypeBox (`packages/contracts`), statistiche (`packages/stats`), integrazioni (`packages/integrations`) e persistenza PostgreSQL con migrazioni versionate. Non contiene `apps/web`.
- Il repository contiene soltanto `deploy/docker/Dockerfile.api`; manifest staging/production e gestione del routing/secret sono nel repository infrastrutturale. Le vecchie release combinate sono storiche e non certificano un rilascio del nuovo layout separato.
- Le funzionalità implementate devono essere verificate su questo checkout e sul relativo commit; vecchi checkpoint e draft non determinano lo stato tecnico corrente.
- Le applicazioni che consumano le API sono **fuori dal contratto e dal repository del backend**; il Core non deve conoscerne implementazioni o requisiti di presentazione.

Le sezioni seguenti descrivono l'architettura corrente; i checkpoint datati in [`STATUS.md`](STATUS.md) restano snapshot storici.

## Forma del sistema

**D4/W9 — Separazione fine LIVE/fine sportiva e ripresa della gara (APPROVATA 18/11/2026; NON implementata):** chiusura manuale della sessione, fine temporale automatica o stop forzato **non concludono automaticamente la partita**. Se la gara non è sportivamente conclusa e la precedente sessione è chiusa, in assenza di altro LIVE globale, un admin D2 può avviare **esplicitamente e con motivazione** una **nuova sessione sulla stessa partita**, con nuovo ID/credenziali e controllo acquisito atomico. Persistono identità partita, dati, cronometro, eventi, distinta e audit; tempo sportivo **congelato alla fine della sessione precedente**, non avanzante nell'intervallo, ripreso dal valore salvato. Vecchie prove e operazioni offline non consentono modifiche alla nuova sessione: solo upload per riconciliazione. Gara sportivamente conclusa: niente nuovo LIVE ordinario, ammesse correzioni admin. Contratti, stati, idempotenza e timekeeping richiedono test.



**D4/W9 — Handoff volontario iOS↔PWA (APPROVATO 18/11/2026; NON implementato):** richiede proposta del client proprietario e accettazione D2 del destinatario; il backend verifica **tutti i comandi sorgente pendenti sincronizzati e confermati come applicati** prima del commit, o lascia il controllo immutato. Cambia **atomicamente** solo titolarità della stessa sessione, preservando cronometro e dati senza interruzione; prima può scrivere solo il vecchio proprietario, dopo solo il nuovo. Il precedente è revocato con anti-replay/fencing; audit. Client proprietario non disponibile → terminazione d'emergenza, non takeover. Dettagli di credential binding, sincronizzazione e concorrenza da progettare e testare.



**D4/W9 — Ripristino automatico sessione LIVE (18/11/2026; REQUISITO NON IMPLEMENTATO):** la chiusura/riapertura dell'app iOS, il restart del dispositivo o il reload della PWA non rilascia il lock; il medesimo client deve dimostrare **possesso della stessa sessione** con prova specifica oltre all'autorizzazione amministrativa D2. L'account OIDC uguale su un altro client non è sufficiente. Il Core conserva/stabilisce lo stato autorevole della gara senza creare un LIVE nuovo; dopo verifica recupera la coda iOS con idempotenza. Una sessione già chiusa o revocata non può essere recuperata e i comandi pendenti seguono la riconciliazione. Nessun auto-sblocco per inattività, escluso il diverso termine LIVE temporale già approvato; trasferimento di proprietà **APPROVATO il 18/11/2026**; nuovo LIVE sulla stessa partita non conclusa **APPROVATO**, da implementare/testare. Prova protetta, binding, revoca e test da implementare.

**D4/W9 — Requisito offline/quarantena iOS approvato il 18/11/2026 (NON implementato):** il Core deve distinguere il comando **effettivamente sincronizzato/persistito nella partita** dal comando **durabilmente accettato solo per la riconciliazione amministrativa** dopo revoca del LIVE; servono conferme per elemento, ID idempotenti e protezione da replay del precedente proprietario. Solo dopo un tale ack, il client iOS sposta la **copia locale** in quarantena per **48 ore** dalla conferma e poi la elimina automaticamente alla prossima esecuzione utile, salvo recupero chiesto **automaticamente dal codice** prima della pulizia. I comandi non confermati restano pendenti. Il backend conserva dati sportivi, audit e materiale di riconciliazione con policy distinte dal TTL locale. Nessun obbligo implicito di coda offline PWA. Recovery e cleanup crash-safe da sviluppare e testare, senza presumere esecuzione continua dell'app in background.

**D4/W9 — Rettifica 18/11/2026, terminazione di emergenza (solo requisito):** l'admin D2, pur senza essere titolare, può chiudere forzatamente con motivazione/audit il LIVE attivo, rilasciando atomicamente la titolarità esclusiva. **Il backend preserva tutti i dati di partita già confermati/persistiti**, senza azzerare cronometro, punteggi, eventi, distinta o storico. I comandi ritardati della sessione terminata non possono ottenere autorizzazione; una disconnessione non concede automaticamente il lock ad altri. Eventuali operazioni esclusivamente offline non sono confermate e richiedono recovery distinta. **Non implementato né testato.**

**VINCOLO FUNZIONALE D4/W9 — 18/11/2026 (non implementato né verificato):** un solo LIVE globale per installazione, titolarità esclusiva della sessione iOS/PWA che controlla una partita. Il backend deve verificare su **ogni mutazione della gara** sia il ruolo D2 sia il possesso della sessione LIVE attiva, anche quando la richiesta arriva dallo stesso admin tramite un altro client. Non creare API di dominio distinte per client; letture pubbliche/admin non bloccate. Scritture di merge provider sulla partita controllata differite fino al rilascio, con precedenza D4 invariata. Il **ripristino automatico della stessa sessione/client e lo stop d'emergenza sono ora approvati**; eventuali lease/heartbeat restano dettagli tecnici senza sblocco per sola disconnessione, mentre **trasferimento volontario APPROVATO** e nuova sessione sulla stessa partita non conclusa **APPROVATA**, da implementare/testare. **La descrizione del codice preesistente non dimostra conformità.**

Repository backend autonomo con workspace pnpm per i suoi moduli. Backend TypeScript su Node.js come monolite modulare Fastify (`apps/api`); schemi e tipi in `packages/contracts`; statistiche e integrazioni in `packages/`. Le applicazioni esterne consumano le API e non accedono direttamente al database del servizio. Non introdurre microservizi senza una necessità concreta.

Ownership: Core (`apps/api`, `packages/contracts`, configurazione e architettura), QA backend (`tests`), Integrations (`packages/integrations`); infrastruttura e applicazioni esterne restano autonome. Gli adattamenti dei consumer non modificano il contratto generico.

## Persistenza e dominio

PostgreSQL 16 è la persistenza durevole del backend, non un archivio temporaneo dipendente da un consumer. Lo schema SQL è versionato e applicato dal runner con checksum. Le operazioni di dominio sono transazionali e scrivono audit; variazioni di data/stato partita hanno uno storico separato. `compose.yaml` serve solo lo sviluppo locale, esposto su loopback. Le migrazioni non vengono applicate automaticamente dall'API: sono un passo esplicito (`pnpm db:migrate`) e, negli ambienti distribuiti, un job dedicato prima del rollout.

Il primo slice copre squadra/stagione, giocatori/appartenenze stagionali, avversarie/competizioni, partite, pubblicazione esplicita e proiezioni pubbliche. Le proiezioni vengono lette dalle tabelle autorevoli e non espongono dati amministrativi. Gli schemi TypeBox sono contratti preliminari, non il modello definitivo: dettagli ulteriori si introducono seguendo le specifiche approvate e il primo MVP.

## Sicurezza

> **Distinzione obbligatoria fra stato del codice e requisito aggiornato:** il backend accetta ora configurazione generica `OIDC_ISSUER`/`OIDC_AUDIENCE`/`OIDC_JWKS_URL`/`OIDC_ADMIN_SCOPE` e mantiene i nomi legacy `LOGTO_*` solo per compatibilità, fallendo all'avvio in caso di valori in conflitto. La verifica resta backend-side su firma/JWKS, issuer, audience, scadenza, scope amministrativo e `sub`; il soggetto owner deriva sempre dal token verificato. **Una prova con un provider OIDC reale e un access token reale non è ancora attestata** e richiede configurazione/credenziali dell'ambiente, non token fittizi.

- Le **API pubbliche di sola consultazione** non richiedono login e non possono esporre dettagli amministrativi. I dati sportivi pubblici sono disciplinati da D6; proiezioni e autorizzazioni sono responsabilità del backend.
- **Stato del codice preesistente:** le rotte `/api/v1/admin/*` rifiutano l'accesso senza configurazione dell'issuer attuale (`503`), con token non valido (`401`) o scope insufficiente (`403`). **Target D2:** provider OIDC/OAuth2 configurabile e autorizzazione di **tutte** le API admin, anche letture, senza dipendenza nominale.
- Verifica admin prevista: firma tramite JWKS configurato esplicitamente o scoperto dal documento OIDC, più `iss`, `aud`, `exp` e scope/permessi configurati. **D2 richiede** che tale validazione resti generica e server-side, senza configurazione particolare hardcoded.
- `platform:admin` è un nome storico/proposto di scope, non una decisione di prodotto né una convenzione obbligatoria per gli identity provider.
- `/health` è liveness e non prova che il database sia raggiungibile; `/ready` verifica la dipendenza PostgreSQL (`SELECT 1` con timeout fail-closed) e risponde `503` in caso di indisponibilità. Nessuna migrazione o verifica di schema avviene nelle probe.
- Le proiezioni pubbliche usano DTO espliciti e non espongono stato amministrativo, provenienza o audit.

## Decisioni / stato

- [ADR-0001 — stack C0](decisions/ADR-0001-c0-stack.md)
- [ADR-0002 — PostgreSQL per la persistenza](decisions/ADR-0002-postgresql-persistence.md)
- [API preliminare](API.md)
- [Archivio delle specifiche precedenti al refactor (NON normativo)](archive/README.md). Il perimetro di prodotto corrente va acquisito dal brief esplicitamente approvato dall'owner, non dedotto dal dossier storico.
- Gli ADR storici di progetti esterni non sono fonte normativa dei contratti backend.

## Non implementato / rinviato

Le integrazioni con consumer esterni e il rilascio di produzione della nuova piattaforma non sono attestati in questo checkout. Per il dettaglio delle singole capacità backend (CSI, votazioni, risultati, statistiche, LIVE), distinguere gli endpoint e i test effettivamente presenti dai requisiti ancora aperti: consultare `docs/STATUS.md`, i contratti e la suite corrente. Nessun vecchio report QA equivale a certificazione della release separata.
