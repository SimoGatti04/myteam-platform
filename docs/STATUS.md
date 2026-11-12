# Backend status — 12 novembre 2026

## Verificato nel checkout separato

- Repository pubblico indipendente su `main`; il frontend `apps/web` e
  il packaging Nginx sono stati rimossi dal commit `6146a70`.
- Workspace pnpm locale con soli `apps/api`, `packages/contracts`,
  `packages/stats`, `packages/integrations`; lockfile installato con
  `pnpm install --frozen-lockfile`.
- `pnpm check` (build, typecheck, unit test) completato con successo dopo
  la correzione dei test CSI. Le prove CSI che dipendono da catture private
  assenti vengono marcate `REAL_FIXTURE_UNAVAILABLE` e non contate come PASS.
- `deploy/docker/Dockerfile.api` rimane come unico packaging applicativo
  del backend.
- Le copie dei manifest K3s sono state importate nella repository
  infrastrutturale e sono in fase di riconciliazione a due sorgenti.

## Non ancora verificato o completato

- Suite `pnpm test:integration` su PostgreSQL 16 reale nel nuovo checkout.
- Build e smoke test dell'immagine API indipendente.
- Nuova CI e processo di rilascio della sola API con attestazione del proprio SHA.
- Release/staging/production con commit e digest distinti fra API e Web.
- Conciliazione degli eventuali cambiamenti storici nel checkpoint di migrazione.
- Pubblicazione remota dei commit del checkout: **non effettuata**.

La documentazione di progetto precedente alla separazione descriveva un
monorepo API+Web e non è più autoritativa per percorsi di build/deployment.
Lo stato di prodotto va verificato componente per componente, senza dedurre
funzionalità dai soli documenti di progetto.
