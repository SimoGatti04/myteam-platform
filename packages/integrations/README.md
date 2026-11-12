# Provider integrations — stato del candidato S11

**CURRENT (candidato `integration/csi-s11-integration-candidate`, 9 novembre 2026).** Questo pacchetto `@myteam/integrations` è **parte del workspace pnpm** e viene compilato con Web/API. Il vecchio README S9B che dichiarava il pacchetto non collegato è stato conservato integralmente come [documento storico](../../docs/history/INTEGRATIONS-S9B-PROTOTYPE-README.md); **non utilizzarlo come istruzione corrente**.

## Responsabilità e confine di fiducia

`src/index.ts` esporta i contratti e i componenti CSI provider, tra cui `runCsiSync()`, `mapCsiSnapshotToCore()`, `CSI_PROFILE_LIVE_V1`, `validateSourceUrl()`, `createDocumentClient()`, parser HTML, discovery e helper di binding. Il pacchetto **acquisisce/interpreta dati** e restituisce snapshot attribuiti alla fonte; **non scrive direttamente nel database né pubblica dati**.

Il consumer attuale è in `apps/api/src/platform/`:
- `csi-discovery.ts`: API di discovery gironi/squadre con verifica identità e collisioni;
- `csi-source-bindings.ts`: binding persistente e convalida dell'URL canonico opaco `?j=`/chiave gruppo;
- `csi-ingestion.ts`: acquisizione protetta lato server e preview `server_acquired`;
- `csi-reconcile.ts`: applicazione su transazione e audit, con idempotenza, precedenza override admin, valori ufficiali/provvisori non inventati e nessuna autopubblicazione delle classifiche.

Le route admin/il binding e il percorso `/apply` esistono nel **candidato**: non sono più soltanto proposte. Ciò non certifica un flusso E2E su CSI Live MAPI. La preview client-submitted resta non applicabile; il percorso trusted richiede server acquisition e tutti i controlli del dominio.

## Test e build

Dalla root del candidato, con toolchain e dipendenze installate:

```sh
pnpm --filter @myteam/integrations build
pnpm --filter @myteam/integrations typecheck
pnpm --filter @myteam/integrations test
```

Test mirati su parser, discovery, mapping, policy e identità sono presenti in `test/`. Le prove d'integrazione con PostgreSQL isolato sono in `apps/api/test/integration/csi-ingestion.test.ts`. **Non sostituire un test effettivo del flusso completo con esiti statici o fixture**.

## Acquisizione CSI Live: evidenze e limiti

La decisione corrente dell'owner approva l'acquisizione ordinaria delle pagine HTML pubbliche CSI Live mantenendo policy HTTPS/host/redirect, timeout, dimensioni, rate limit e rispetto di blocchi espliciti. Il parametro `j` dei link del girone è opaco; un gruppo si riconosce dall'URL canonico completo, non dal solo segmento categoria.

La prova Provider del 9 novembre 2026 ha ottenuto HTTP 200 con `impit` sull'**indice 2026/27** e HTTP 200 sia con `fetch` sia con `impit` su **un altro girone reale**, non identificato come MAPI. Un precedente URL del girone MAPI aveva dato 403; **non è documentata una prova successiva `impit`→200 sullo stesso URL completo MAPI**. Non dedurre che `impit` sia inutile per ogni URL né che risolva MAPI senza quella comparazione. `impit` non è una dipendenza installata nel prodotto a questo checkpoint.

**NON IMPLEMENTATO/VALIDATO:** scheduler di sincronizzazione event-driven, pipeline live completa sul gruppo MAPI, collaudo E2E admin/PG16/Logto per la nuova integrazione. Il codice non va descritto come runtime produzione.

## Fonti di riferimento

- [Contratto e decisioni CSI correnti](../../docs/platform/CSI-INTEGRATION.md)
- [Stato/checkpoint del progetto](../../docs/STATUS.md) — le voci storiche sono datate, non un insieme di gate correnti
- [Specifiche sicurezza e rilascio](../../docs/SECURITY-AND-RELEASE-SCOPE.md)
- [Vecchia specifica S9B e dettagli dei profili](../../docs/history/INTEGRATIONS-S9B-PROTOTYPE-README.md) — **solo storia/contratto originario**
