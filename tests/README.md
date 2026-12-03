# Backend QA suites

`tests/` contiene verifiche di API, sicurezza, contratti e dominio.

- `api/`: liveness/readiness e comportamento HTTP.
- `auth/`: JWT, JWKS e fail-closed dell'autorizzazione.
- `contracts/`: compatibilità e minimizzazione delle proiezioni.
- `fixtures/`: dati sintetici.
- `helpers/`: factory Fastify, test-double e supporto PostgreSQL isolato.
- `integration/`: transazioni, concorrenza e rollback su PostgreSQL 16.
- `q1/`: test del dominio e dei flussi Core.
- `browser/`: soltanto verifiche HTTP/schemi applicabili all'API; i test di
  interfaccia e sicurezza del frontend appartengono al repository Web.

Comandi:

```sh
pnpm check
pnpm exec tsx --test tests/api/*.test.ts tests/contracts/*.test.ts tests/auth/*.test.ts
TEST_DATABASE_URL=postgresql://.../myteam_platform_test pnpm test:integration
```

Non eseguire test con credenziali o database persistenti di esercizio. La cronologia dei test precedenti è nella Git history; questa guida descrive solo le suite presenti nel checkout.
