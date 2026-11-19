# myteam-platform — Backend

Repository pubblico autonomo del backend/API **generico MyTeam Platform**, indipendente da una squadra specifica.
Le applicazioni consumatrici sono esterne al servizio e non determinano dominio, autorizzazioni o contratti del backend.
Contiene l'API Fastify, i contratti TypeBox e i moduli di dominio/persistenza
PostgreSQL 16. Non include applicazioni di presentazione, sviluppate
in repository indipendenti. Non rappresenta ancora l'MVP completo.

## Moduli

- `apps/api/`: API pubbliche e amministrative, migrazioni, servizi di dominio.
- `packages/contracts/`: schemi e DTO condivisi; eventuali client esterni
  mantengono contratti compatibili senza dipendere dal workspace backend.
- `packages/stats/`: aggregazioni pure.
- `packages/integrations/`: integrazioni e pipeline CSI, con fixture
  sintetiche pubbliche e catture reali locali escluse da Git.
- `db/`: schema e migrazioni PostgreSQL versionate.
- `tests/`: test API, contratti, autenticazione e persistenza.
- `deploy/docker/Dockerfile.api`: packaging della sola API.

Il servizio distribuisce soltanto la propria API; eventuali applicazioni esterne hanno ciclo di sviluppo e test autonomo.
Manifest K3s, routing, storage, secret e gestione dei deploy sono responsabilità
dell'infrastruttura operativa, fuori da questo repository pubblico.

## Avvio e verifica locale

Prerequisiti: Node.js `26.5.0`, pnpm `10.32.1` e, per il database,
PostgreSQL 16 tramite Docker Compose locale o un'istanza di sviluppo autorizzata.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
pnpm db:up
pnpm db:migrate
pnpm dev
```

L'API è disponibile normalmente su `127.0.0.1:3000`.
`GET /health` è una probe di liveness, `GET /ready` verifica PostgreSQL.
Le migrazioni sono esplicite e non partono automaticamente con l'API.
Senza configurazione OIDC valida, le **API amministrative, incluse le letture**, non devono consentire accessi; la conformità del runtime va verificata con test.

```sh
pnpm check
TEST_DATABASE_URL=postgresql://.../myteam_platform_test pnpm test:integration
```

I test di integrazione richiedono un database locale separato il cui nome
termina in `_test`; non usare database di produzione. Le catture CSI private
mancanti sono riportate come prove non eseguite, mai come prove passate.

## Documentazione corrente

- [Stato verificato e gate aperti](docs/STATUS.md)
- [Architettura](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [Test](docs/TESTING.md)
- [Operatività](docs/OPERATIONS.md)
- [Archivio storico delle specifiche pre-refactor (non normativo)](docs/archive/README.md)
- [Regole per agenti](AGENTS.md)

Il dossier di prodotto precedente al refactor è conservato **soltanto come archivio storico, non come specifica vigente**. I requisiti funzionali aggiornati vengono approvati dall'owner e forniti nel brief della supervisione prima di modifiche applicative; non inferire feature dall'archivio o dal codice. Gli ADR di integrazioni esterne qui conservati sono materiale storico e non determinano il contratto del backend.
