# E2E votazioni — stack reale locale

`voting-happy-path.py` verifica il percorso Web → Vite proxy → Fastify → PostgreSQL 16 con backend e database reali. L'unica iniezione è la fase finale di errore UI admin, dichiarata separatamente.

## Prerequisiti

1. PostgreSQL 16 effimero e vuoto, con `TEST_DATABASE_URL` esportata.
2. API Fastify reale avviata da `tests/browser/start-test-api.ts` con la stessa `TEST_DATABASE_URL` e `QA_TEST_API_PORT=3000`.
3. Web Vite: `pnpm --filter @myteam/web dev --host 127.0.0.1 --port 5173`.
4. Il test pubblica il team di prova via API admin (`PUT /api/v1/admin/team`, poi `POST /api/v1/admin/team/publish`), necessario per il gate Core `public_team_not_found`.
5. Python con Playwright installato. Se il browser non è quello registrato da Playwright, passare il binario Chromium headless con `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

L'harness API di test accetta il token non-production `test-admin-token`; non vengono usati Logto, segreti o credenziali reali.

## Esecuzione

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/percorso/chrome-headless-shell \
  python apps/web/e2e/voting-happy-path.py
```

Variabili opzionali: `API_BASE_URL`, `WEB_BASE_URL`, `ADMIN_TOKEN`, `EXPECT_CORE_ANNOUNCE_POLICY=1` (alias legacy: `EXPECT_CORE_D262_POLICY=1`).

`EXPECT_CORE_ANNOUNCE_POLICY=1` abilita il controllo reale della policy winners di Core `d262c07`/R3+: dopo un voto a Mario, il test tenta di annunciare Luigi e richiede il `409 poll_winner_not_top` con messaggio utente, poi annuncia Mario. Lasciare la variabile non impostata quando il backend non include ancora la policy.

Il test chiude sempre browser e context in `finally`, anche in caso di errore. Dopo il percorso reale, una fase separata inietta un HTTP 500 solo nella richiesta browser del dettaglio admin per verificare alert e retry; non sostituisce né simula il backend per create/open/vote/close/announce.

## Esito atteso

Il processo stampa un JSON con `"status": "PASS"` solo se completa: team pubblicato, creazione generica, candidati, apertura, voto guest con cookie `mp_voter`, secondo voto negato, chiusura senza leakage, annuncio, risultati pubblici solo dopo annuncio, controllo 390px, regressione errore/retry admin e screenshot in `apps/web/evidence/web-voting-ui/e2e-public-announced.png`.
