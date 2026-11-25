# Provider integrations — stato del candidato S11

**CURRENT (candidato `integration/csi-s11-integration-candidate`, 9 novembre 2026).** Questo pacchetto `@myteam/integrations` è **parte del workspace pnpm** e viene compilato con Web/API. Il vecchio README S9B che dichiarava il pacchetto non collegato non è presente in questo checkout; **non usare le descrizioni storiche come istruzione corrente**.

## Perimetro tecnico di sviluppo — 14 novembre 2026

**Avvio approvato:** completamento dello **scraper CSI Live per Calcio a 5** a partire dal codice esistente. Discovery dinamica dei comitati, delle competizioni e dei gironi, senza hardcoding; acquisizione dei dettagli effettivamente pubblicati; fixture e test. **Nessun provider-specific nel Core** come architettura finale: i file CSI-specifici esistenti in `apps/api/src/platform/` sono debito da ricondurre in seguito a API/servizi generici, non un modello da replicare. Nessun avvio di merge automatico, migrazioni o deploy autorizzato da questo perimetro.

[Piano eseguibile CSI Calcio a 5](CSI-CALCIO5-SCRAPER-PLAN.md) — slice incrementali, test richiesti, gate di ufficialità e criteri di completamento. Il piano **non attesta implementazioni o test già effettuati**.

Per il dossier tecnico di reverse engineering e lo stato verificato delle superfici CSI, consultare l'[indice canonico CSI](docs/csi/README.md), con le note separate su [sito HTML](docs/csi/web-html.md) e [superficie mobile osservata offline](docs/csi/mobile-api.md). L'[inventario delle API CSI mobile](docs/csi/api/README.md) raccoglie il catalogo degli endpoint, i [contratti osservati di richieste/risposte](docs/csi/api/contracts.md) e la [mappatura/verifica verso il servizio](docs/csi/api/mapping-and-verification.md). Le note non sostituiscono il piano di scraper: le acquisizioni Web/HTML restano sospese, mentre i micro-test API mobile sono ammessi soltanto nei limiti B1/A4-M dopo guard PG e preflight.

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

La decisione owner del 14/11/2026, superata per le nuove acquisizioni Web/HTML dal B1 del 21/11/2026, prevedeva l'acquisizione ordinaria delle pagine HTML pubbliche CSI Live mantenendo policy HTTPS/host/redirect, timeout, dimensioni, rate limit e rispetto di blocchi espliciti. Il parametro `j` dei link del girone è opaco; un gruppo si riconosce dall'URL canonico completo, non dal solo segmento categoria.

La prova Provider del 9 novembre 2026 ha ottenuto HTTP 200 con `impit` sull'**indice 2026/27** e HTTP 200 sia con `fetch` sia con `impit` su **un altro girone reale**, non identificato come MAPI. Un precedente URL del girone MAPI aveva dato 403; **non è documentata una prova successiva `impit`→200 sullo stesso URL completo MAPI**. Non dedurre che `impit` sia inutile per ogni URL né che risolva MAPI senza quella comparazione. **Rettifica dello snapshot storico:** `impit` risulta oggi dichiarata fra le dipendenze di `packages/integrations/package.json` e importata dal trasporto CSI; questo **non prova** il funzionamento di tutti gli URL né la riuscita del girone specifico in produzione.

**NON IMPLEMENTATO/VALIDATO:** scheduler di sincronizzazione event-driven, pipeline live completa sul gruppo MAPI, collaudo E2E admin/PG16/provider OIDC per la nuova integrazione. Il codice non va descritto come runtime produzione.

## Audit di discovery CSI (comitati, gironi, calendari)

`scripts/csi-discovery-audit.mts` attraversa la gerarchia pubblicata dal portale e non contiene elenchi di regioni, comitati, categorie o gironi: ogni livello è ricavato dai link della pagina precedente e il token `?j` viene soltanto trasportato.

```sh
# Offline only: legge le catture locali e segnala le pagine mancanti senza rete.
node --import tsx packages/integrations/scripts/csi-discovery-audit.mts \
  --season=26 --discipline=Calcio-a-5 --region=ALL --through=calendars --reuse
```

`--live` è rifiutato con `CSI_WEB_HTML_HOLD`: il tool non può richiedere pagine CSI. I micro-test eventualmente autorizzati riguardano soltanto le API mobile, attraverso il trasporto Core protetto e il relativo runbook.

`--region=ALL` parte dall'indice di disciplina e ricostruisce l'inventario dei comitati da quella pagina (`src/csi/inventory.ts`): comitato = ancora con percorso `/<stagione>/<regione>/<comitato>/`, deduplica per pathname perché il `?j` non è identità stabile. Esito 2026/27 al 16/11/2026: 15 regioni, 62 comitati (48 con Calcio a 5), 309/309 gironi, 14.043 gare. Un girone che pubblica il calendario senza elenco iscritti non viene dichiarato completo: finisce in `notes` come `PARTICIPANTS_NOT_PUBLISHED`; allo stesso modo una sezione senza numero di giornata resta `matchday=null` con il diagnostic `match_section_label_unparsed`.

**HOLD CSI operativo:** nuove acquisizioni **Web/HTML** sospese (Cloudflare osservato sulla superficie Web). I micro-test reali delle **sole API mobile** sono autorizzati B1/A4-M dopo guard PG globale e preflight, con una GET alla volta, ≥1s/default1s, nessun tetto numerico per campagna, cache privata e STOP persistente; fuori da questo perimetro nessuna richiesta reale. Le suite ordinarie restano offline e usano client iniettati o catture locali.

**Protezioni incorporate nel client (`src/acquire/client.ts`):**

- **nessun retry automatico**, su nessuno stato: un `429`, un `403`, un `5xx` o un `Retry-After` chiudono il tentativo;
- **circuit breaker di campagna**: al primo segnale di restrizione (`403`/`429`, `Retry-After` su qualunque stato, pagina di blocco/challenge anche con `HTTP 200`, errore di trasporto, contenuto inatteso, corpo vuoto) la campagna si ferma e **ogni acquisizione successiva viene rifiutata senza rete** (`campaign_stopped`), anche verso URL diversi e validi;
- il **registro dei tentativi HTTP effettivi**, non le pagine: una URL rifiutata dalla policy o un nome che non risolve non consumano budget, una richiesta che parte sì;
- il report espone `stop` e il gap `CAMPAIGN_STOPPED` con exit code 2: una campagna interrotta non viene mai arrotondata a "meno gironi pubblicati".

**Acquisizione Web/HTML:** la modalità live dell'audit è disabilitata mentre vale l'HOLD owner. Non riabilitarla in base alle sole protezioni di rate limit; l'eventuale riapertura deve essere esplicita e aggiornata nella documentazione operativa. Le API mobile seguono il perimetro autorizzato distinto di B1/A4-M.

Altre regole incorporate: allowlist HTTPS e guard DNS pubblico, redirect 0, timeout 25 s, cap 2 MB, token bucket `--rpm` (tetto tecnico 30, nessun default), budget hard `--max-requests`, cache e ripresa idempotente in `fixtures/csi-real-local/discovery-audit/` (git-ignored). Un comitato `unavailable` non viene mai conteggiato come "nessun Calcio a 5": i conteggi "vuoti" valgono solo per pagine realmente lette. I report e le catture restano locali e non vanno ridistribuiti.

## Fonti di riferimento

- [Proposta e decisioni CSI storiche — archivio non normativo](../../docs/archive/pre-refactor-platform/CSI-INTEGRATION.md). I requisiti di prodotto vigenti devono essere riconfermati dall'owner.
- [Stato/checkpoint del progetto](../../docs/STATUS.md) — le voci storiche sono datate, non un insieme di gate correnti
- Specifiche sicurezza e rilascio: documento non presente in questo checkout; usare le fonti canoniche del repository Infra/release quando disponibili.
- Vecchia specifica S9B e dettagli dei profili: documento storico non presente in questo checkout.
