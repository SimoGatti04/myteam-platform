# myteam-platform — Agent entry point

Router per supervisori e sviluppatori indipendenti. Prima di modificare il progetto leggere, in quest'ordine: questo file, [`README.md`](README.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/STATUS.md`](docs/STATUS.md), [`docs/TESTING.md`](docs/TESTING.md), [`docs/OPERATIONS.md`](docs/OPERATIONS.md), il [registro storico del prodotto (non normativo)](docs/archive/README.md) **solo per ricostruire il contesto**, gli ADR attivi in [`docs/decisions/`](docs/decisions/README.md).

Le convenzioni di ingegneria generali sono del workspace dell'owner e **non fanno parte di questo repository pubblico**: ogni supervisore applica il proprio standard vigente. Questo repository è autosufficiente per sviluppo, test ed esecuzione locale.

## Repository pubblico

Questo repository è pubblico e deve restare portabile:

- niente riferimenti a repository, runbook o documenti privati dell'owner;
- niente path del filesystem di host interni, nomi di macchine o topologia interna di deployment;
- niente credenziali, token o istruzioni per ottenerne di reali; solo valori d'esempio non sensibili in `.env.example`;
- solo concetti standard e documentabili: OIDC/OAuth2 con provider **configurabile senza riferimenti nominali a implementazioni private**, K3s, GHCR, schema di configurazione sicuro;
- nessun documento privato nascosto in file ignorati dentro l'albero pubblico.

Se un'informazione operativa non è pubblicabile, documentare il **requisito** e rimandare l'esecuzione al runbook privato dell'owner, senza citarne contenuti o percorsi.

## Ownership dei moduli

- **Core:** `apps/api/`, `packages/contracts/`, configurazione condivisa, radice del repository e documentazione di progetto.
- **QA:** `tests/`.
- **Integrations:** `packages/integrations/`.
- **Packaging API:** `deploy/docker/Dockerfile.api`; il deployment K3s e il rilascio degli ambienti appartengono al repository infrastrutturale. Nessuna applicazione consumatrice è parte del contratto generico.

Non modificare file di un altro modulo senza coordinamento. Le modifiche ai contratti condivisi richiedono aggiornamento coordinato di API, consumer e test. Un `AGENTS.md` locale precisa i confini del modulo.

## Modalità di lavoro

- Rispettare i checkout e i worktree Git già concordati per il progetto. Non creare automaticamente nuovi worktree, cloni o directory parallele e non fare copie manuali dei repository. Isolare i piccoli task senza interferire con il lavoro altrui.
- Non usare operazioni Git distruttive (`reset --hard`, `clean`, `prune`, force-push) su lavori propri o altrui; preservare modifiche concorrenti.
- Ogni incarico deve indicare un compito piccolo, file consentiti, test pertinenti e criterio di completamento. Non ampliare autonomamente lo scope, non richiedere review AI obbligatorie e non introdurre nuove pipeline GitHub Actions. Un push o deploy richiede autorizzazione esplicita.

## Regole di progetto

- **Specifica funzionale corrente:** il backend deve essere progettato solo da un **brief funzionale approvato e trasmesso esplicitamente**. Le specifiche dell'area di lavoro privata non sono incluse o richieste dal repository pubblico. **Tutte le operazioni admin**, incluse letture e correzioni, devono essere API protette con autorizzazione server-side; le proiezioni pubbliche espongono solo dati autorizzati. L'identity provider OIDC/OAuth2 è configurabile, senza implementazione nominale obbligatoria.

- Le vecchie specifiche in `docs/archive/pre-refactor-platform/` sono **storiche e non normative** anche quando riportano la dicitura APPROVATO. Prima di aggiungere o modificare capacità di prodotto richiedere il **brief funzionale corrente esplicitamente approvato dall'owner**; non promuovere decisioni dell'archivio o funzionalità importate a requisiti attuali. Lo stato implementato/testato rimane attestato separatamente.
- Eventuali ADR storici riferiti ad applicazioni esterne sono **contesto non normativo per il backend**; non introdurre dipendenze verso singole applicazioni o relativi workflow.
- Il backend è la sede durevole di **tutte le capacità di dominio**, delle API pubbliche e delle **API amministrative/protette**, a prescindere da chi le invochi. Il backend, non il consumer, applica autorizzazioni e precedenze. Non introdurre persistenza temporanea da sostituire.
- Nessuna mutazione di cluster K3s, registry o ambienti reali fa parte del lavoro ordinario su questo repository.
- Non aggiungere segreti; `.env.example` contiene solo valori locali non sensibili.

## Comandi canonici

- `pnpm install` — dipendenze workspace (Node.js `26.5.0`, pnpm `10.32.1`).
- `pnpm db:up` / `pnpm db:migrate` — PostgreSQL 16 locale e migrazioni (mai applicate automaticamente dall'API).
- `pnpm dev` — avvia soltanto l’API su `127.0.0.1:3000`; nessun comando Web è disponibile da questo checkout.
- `GET /health` — liveness del processo, indipendente dal database; `GET /ready` — readiness, verifica la dipendenza PostgreSQL.
- `pnpm check` — build, typecheck e test deterministici; `pnpm test:integration` — suite PostgreSQL reale su database locale `*_test`. Prima della release verificare isolamento admin/pubblico e persistenza dei dati dopo aggiornamenti. Il processo aggregato preview/release è di proprietà dell'ambiente operativo e non va replicato nel backend pubblico.

Aggiornare [`docs/STATUS.md`](docs/STATUS.md) con stato verificato e prossimo gate.
