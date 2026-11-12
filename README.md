# myteam-platform — Backend

Repository pubblico autonomo dell'API MyTeam Platform per MAPI GROUP.
Contiene l'API Fastify, i contratti TypeBox e i moduli di dominio/persistenza
PostgreSQL 16. Non contiene il frontend Web/PWA né l'app iOS, sviluppati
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

I Dockerfile del Web e i suoi test risiedono nel relativo progetto autonomo.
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
Senza configurazione OIDC valida, le scritture admin restano bloccate.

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
- [Specifiche di prodotto](docs/platform/README.md)
- [Regole per agenti](AGENTS.md)

Le specifiche di prodotto e gli ADR iOS conservati qui sono riferimenti
di contratto e dominio, non copie dell'implementazione degli altri client.
