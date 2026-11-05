# E2E votazioni — stack reale locale

`voting-happy-path.py` verifica il percorso Web → Vite proxy → Fastify → PostgreSQL 16, senza mock applicativi.

## Prerequisiti

1. PostgreSQL 16 effimero e vuoto, con `TEST_DATABASE_URL` esportata.
2. API Fastify reale avviata da `tests/browser/start-test-api.ts` con la stessa `TEST_DATABASE_URL` e `QA_TEST_API_PORT=3000`.
3. Web Vite: `pnpm --filter @myteam/web dev --host 127.0.0.1 --port 5173`.
4. Python con Playwright installato. Se il browser non è quello registrato da Playwright, passare il binario Chromium headless con `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

L'harness API di test accetta il token non-production `test-admin-token`; non vengono usati Logto, segreti o credenziali reali.

## Esecuzione

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/percorso/chrome-headless-shell \
  python apps/web/e2e/voting-happy-path.py
```

Variabili opzionali: `API_BASE_URL`, `WEB_BASE_URL`, `ADMIN_TOKEN`.

## Esito atteso

Il processo stampa un JSON con `"status": "PASS"` solo se completa: creazione generica, candidati, apertura, voto guest con cookie `mp_voter`, secondo voto negato, chiusura senza leakage, annuncio, risultati pubblici solo dopo annuncio, controllo 390px e screenshot in `apps/web/evidence/web-voting-ui/e2e-public-announced.png`.
