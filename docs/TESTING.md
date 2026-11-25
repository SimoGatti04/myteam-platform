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
**Limite ultimo checkpoint 20/11/2026 (sera):** `pnpm check` **NON è completamente verde**: unit **283 test (275 PASS, 2 FAIL, 6 skip)**, integration **66 test (65 PASS, 1 FAIL)** e `tests/api` **5/5 PASS**. I tre FAIL sono i test CSI/replay reali: la capture locale gitignored esiste ma è incompleta (2 gruppi su 3 richiesti e identità squadra non pubblicata), quindi non soddisfa i prerequisiti. Questi errori sono **specifici** della sotto-suite e non vanno convertiti in PASS o nascosti. La vecchia convenzione per cui prove CSI senza fixture venivano saltate con `REAL_FIXTURE_UNAVAILABLE` non garantisce che **tutti** gli attuali test replay gestiscano tale assenza; controllare l'esito reale. Non inventare, alterare o sostituire catture reali; le acquisizioni Web/HTML sono in HOLD e i micro-test API mobile restano limitati a B1/A4-M dopo guard/preflight; le prove ordinarie devono usare fixture sintetiche/autorizzate, client stub e un report `PASS/FAIL/BLOCKED` distinto. I gate PG16 mirati W4/W11/clock/standings/D6 non sostituiscono la suite completa.

## Integrazione PostgreSQL 16

1. Preparare una istanza PostgreSQL16 **di test** dedicata, autorizzata, gestita da chi possiede l'ambiente host. **Il Backend è standalone:** `backend/.env.example` è un esempio per Compose di sviluppo (porta locale 54329), non l'URL canonico dei gate; nello specifico workspace del supervisor esiste il wrapper `preview/test-db.sh` su porta loopback 55432, che non è una dipendenza del repo pubblico. Non assumere che i due endpoint coincidano.
2. Configurare `TEST_DATABASE_URL` con host loopback e database dedicato `*_test`, e `REQUIRE_POSTGRES_INTEGRATION=1` per il gate che lo prevede. Non usare `DATABASE_URL` di sviluppo/preview/produzione come fallback. Un `400 request_validation_failed` ottenuto in precedenza con DB diverso in platform-flow era un problema d'ambiente e **non** dimostrava un difetto HTTP; ogni FAIL va riprodotto sul corretto `TEST_DATABASE_URL`.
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
un provider OIDC reale per completarli. `/health` controlla il processo;
`/ready` verifica realmente PostgreSQL con timeout fail-closed.

## Confine verso Web e infrastruttura

La PWA e i suoi test Vitest/browser vengono eseguiti nel repository Web
indipendente. E2E Web→API→DB richiede due checkout distinti e un ambiente di
test esplicito; gli script storici che presumevano `apps/web` nel backend
non sono validi. I test dei manifest K3s sono di proprietà del repository
infrastrutturale. Nessuno di questi test autorizza un deploy.
