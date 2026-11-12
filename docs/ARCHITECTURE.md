# Architettura

**Aggiornato:** 12 novembre 2026. **Stato:** backend autonomo su `main`, con workspace API/contratti/statistiche/integrazioni; Web/PWA e iOS sono repository separati. La nuova pipeline di release a sorgenti indipendenti è in preparazione e non autorizza alcun deploy. Il prodotto non è l'MVP completo.

## Stato attuale verificato

- `main` contiene il backend Fastify (`apps/api`), contratti TypeBox (`packages/contracts`), statistiche (`packages/stats`), integrazioni (`packages/integrations`) e persistenza PostgreSQL con migrazioni versionate. Non contiene `apps/web`.
- Il repository contiene soltanto `deploy/docker/Dockerfile.api`; manifest staging/production e gestione del routing/secret sono nel repository infrastrutturale. Le vecchie release combinate sono storiche e non certificano un rilascio del nuovo layout separato.
- Le funzionalità implementate devono essere verificate su questo checkout e sul relativo commit; vecchi checkpoint e draft non determinano lo stato tecnico corrente.
- L'app iOS e la sua sincronizzazione sono un progetto separato, non incluso in questo repository.

Le sezioni seguenti descrivono l'architettura corrente; i checkpoint datati in [`STATUS.md`](STATUS.md) restano snapshot storici.

## Forma del sistema

Repository backend autonomo con workspace pnpm per i suoi moduli. Backend TypeScript su Node.js come monolite modulare Fastify (`apps/api`); schemi e tipi in `packages/contracts`; statistiche e integrazioni in `packages/`. Il Web/PWA TypeScript/Vite consuma le API da un repository indipendente e non accede direttamente al database. Non introdurre microservizi senza una necessità concreta.

Ownership: Core (`apps/api`, `packages/contracts`, configurazione e architettura), QA backend (`tests`), Integrations (`packages/integrations`); Web, iOS e Infra hanno progetti autonomi e richiedono coordinamento esplicito sui contratti e sulle release.

## Persistenza e dominio

PostgreSQL 16 è la persistenza durevole del flusso iniziale; non è un archivio temporaneo per l'integrazione iOS. Lo schema SQL è versionato e applicato dal runner con checksum. Le operazioni di dominio sono transazionali e scrivono audit; variazioni di data/stato partita hanno uno storico separato. `compose.yaml` serve solo lo sviluppo locale, esposto su loopback. Le migrazioni non vengono applicate automaticamente dall'API: sono un passo esplicito (`pnpm db:migrate`) e, negli ambienti distribuiti, un job dedicato prima del rollout.

Il primo slice copre squadra/stagione, giocatori/appartenenze stagionali, avversarie/competizioni, partite, pubblicazione esplicita e proiezioni pubbliche. Le proiezioni vengono lette dalle tabelle autorevoli e non espongono dati amministrativi. Gli schemi TypeBox sono contratti preliminari, non il modello definitivo: dettagli ulteriori si introducono seguendo le specifiche approvate e il primo MVP.

## Sicurezza

- Le API pubbliche di lettura non richiedono Logto.
- Ogni rotta `/api/v1/admin/*` è protetta; senza configurazione Logto risponde `503`, con token non valido `401`, senza scope `403`.
- Verifica admin: firma tramite JWKS configurato esplicitamente oppure scoperto dal documento OIDC, più `iss`, `aud`, `exp` e scope configurato. La configurazione dell'istanza e del resource indicator va verificata sull'istanza Logto esistente.
- `platform:admin` è il nome proposto/configurabile dello scope, non una decisione di prodotto né una configurazione già creata in Logto.
- `/health` è liveness e non prova che il database sia raggiungibile; `/ready` verifica la dipendenza PostgreSQL (`SELECT 1` con timeout fail-closed) e risponde `503` in caso di indisponibilità. Nessuna migrazione o verifica di schema avviene nelle probe.
- Le proiezioni pubbliche usano DTO espliciti e non espongono stato amministrativo, provenienza o audit.

## Decisioni / stato

- [ADR-0001 — stack C0](decisions/ADR-0001-c0-stack.md)
- [ADR-0002 — PostgreSQL per la persistenza](decisions/ADR-0002-postgresql-persistence.md)
- [API preliminare](API.md)
- Specifiche approvate: [docs/platform/README.md](platform/README.md) e documenti collegati.
- Snapshot ADR iOS: `docs/decisions/ios/`; l'implementazione e lo stato iOS restano nel repository iOS separato, fuori da questo repository.

## Non implementato / rinviato

La sincronizzazione iOS e il rilascio di produzione della nuova piattaforma non sono attestati in questo checkout. Per il dettaglio delle singole capacità backend (CSI, votazioni, risultati, statistiche, LIVE), distinguere gli endpoint e i test effettivamente presenti dai requisiti ancora aperti: consultare `docs/STATUS.md`, i contratti e la suite corrente. Nessun vecchio report QA equivale a certificazione della release separata.
