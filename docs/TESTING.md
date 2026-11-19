# Verifica del backend autonomo

## Comandi canonici

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm --filter @myteam/contracts build
pnpm --filter @myteam/api test
pnpm exec tsx --test tests/api/*.test.ts
```

`pnpm check` compila i moduli, esegue typecheck e suite automatica.
`@myteam/api` risolve `@myteam/contracts` dal pacchetto compilato ignorato in
`packages/contracts/dist`: dopo una modifica ai contratti eseguire
`pnpm --filter @myteam/contracts build` prima del typecheck/test API, altrimenti
si valida una copia obsoleta. La build non modifica i sorgenti versionati.
Le prove CSI basate su catture HTML reali private vengono saltate con il
motivo `REAL_FIXTURE_UNAVAILABLE` quando i file locali ignorati non esistono.
Le fixture sintetiche restano obbligatorie e vengono eseguite.

## Integrazione PostgreSQL 16

1. Preparare una istanza PostgreSQL 16 locale autorizzata. Il Compose del
   progetto può essere usato soltanto quando servizio, volume e porta sono
   effettivamente di proprietà di questo progetto.
2. Configurare `TEST_DATABASE_URL` con un hostname loopback e un database
   dedicato il cui nome termina in `_test`. Non usare `DATABASE_URL` di
   sviluppo o produzione come fallback.
3. Avviare `pnpm test:integration`. Il comando valida prima di caricare i test
   che `TEST_DATABASE_URL` sia una URL PostgreSQL verso loopback e un database
   con suffisso `_test`; non usa `DATABASE_URL` come fallback. Questi controlli
   sulla forma dell'URL non dimostrano da soli proprietà/isolamento del servizio
   o versione PostgreSQL: verificare separatamente che sia un'istanza PostgreSQL
   16 dedicata e sacrificabile. La suite deve fallire se manca il database e non
   può dichiarare una prova riuscita senza eseguirla.
4. Verificare migrazioni, isolamenti transazionali, rollback e proiezioni. Le
   attese dei test sulla catena di migrazioni derivano da `db/migrations/`
   (`apps/api/test/helpers/expected-migrations.ts`): una migrazione approvata
   aggiorna l'attesa senza modificare i test, mentre l'asserzione continua a
   confrontare l'intero elenco ordinato, quindi migrazioni saltate o riordinate
   restano un fallimento. Il test di upgrade verifica inoltre che 0001-0004
   restino lo schema iniziale approvato.

I test di autenticazione JWT utilizzano chiavi/JWKS locali; non modificare
Logto reale per completarli. `/health` controlla il processo;
`/ready` verifica realmente PostgreSQL con timeout fail-closed.

## Confine verso Web e infrastruttura

La PWA e i suoi test Vitest/browser vengono eseguiti nel repository Web
indipendente. E2E Web→API→DB richiede due checkout distinti e un ambiente di
test esplicito; gli script storici che presumevano `apps/web` nel backend
non sono validi. I test dei manifest K3s sono di proprietà del repository
infrastrutturale. Nessuno di questi test autorizza un deploy.
