# CSI — indice di reverse engineering e stato

**Evidenze storiche 18–19 novembre, stato decisionale aggiornato 21 novembre 2026.** Dossier tecnico subordinato alle istruzioni di modulo e alle decisioni owner vigenti fornite nell'handoff; per i micro-test autorizzati della sola API mobile si applicano le limitazioni B1/A4-M. Questo dossier separa osservazioni e ipotesi: non conferisce accesso a URL personali/endpoint non attestati.

## Decisione e stato

D7 prevede **un solo provider logico `csi`**, con superfici interne distinguibili (`web-html` e `mobile-api`), provenienza esplicita e Core provider-agnostic. Le superfici non sono intercambiabili e i loro identificatori non si equivalgono senza una corrispondenza dimostrata. Le correzioni amministrative mantengono precedenza; un’assenza o una risposta mobile incompleta non cancella dati già verificati. `official` richiede un’attestazione esplicita della fonte.

| Superficie | Stato documentato | Uso nel runtime |
| --- | --- | --- |
| `web-html` | Parser, profili, discovery e replay CSI Calcio a 5 esistenti; campagna storica 2026/27 conservata con identità e provenienza proprie. | **Nessuna nuova acquisizione Web/HTML** per decisione owner 21/11: mantenere codice/dati come lavoro storico del **medesimo provider CSI**, non separarlo o eliminarlo. Il 403/Cloudflare fu osservato su questa superficie. |
| `mobile-api` | Inventario E01–E20; parser E02/E03/E05/E06 e filtri, client GET fail-closed, bootstrap comitati datato, adapter nel Core provider-neutral. | **Owner autorizza micro-test reali mirati 21/11**, ma il boot `csi-mobile` è **ancora su trasporto HOLD** fino a integrazione guard PG, completamento normalizer+picker e preflight. Una volta pronto: richiesta seriale ≥30 s/default45 s, cache/manifest privati, stop immediato su restrizioni, no retry/crawl. |

**Gate mobile corrente:** l'autorizzazione owner ai micro-test **non** cambia automaticamente il runtime: l'adapter registrato continua a dare `503 provider_access_hold` fino al cablaggio sicuro. Il modello mobile `MobileCsiSnapshot` conserva `sourceSurface:"mobile-api"` e un riferimento distinto dal Web; `CoreCsiSnapshotV1` è compatibilità storica. La verifica reale deve coprire discovery→girone→squadre→gare/referti pertinenti prima di dichiarare la fonte `TESTED_CSI_MOBILE_CONTROLLED`; non dedurre accessibilità anonima, ufficialità o completezza dal solo parser.

## Documenti e codice

- [Reverse engineering del sito HTML](web-html.md)
- [Ricognizione offline della superficie mobile](mobile-api.md)
- [Inventario operativo API CSI mobile: endpoint, richieste, parametri, risposte e mapping](api/README.md) — riferimento tecnico corrente, con [contratti osservati](api/contracts.md) e [piano di verifica/incrementi](api/mapping-and-verification.md).
- [Piano CSI Calcio a 5 e registro delle fasi/prove](../../CSI-CALCIO5-SCRAPER-PLAN.md) — fonte **storica** delle acquisizioni Web S0–S2ter e della decisione HOLD 16/11, poi modificata dal nuovo B1 mobile del 21/11.
- [Studio di fattibilità S1 (archivio storico)](../../../../docs/archive/2026-11-20-current-source-reconciliation/csi-s1-feasibility-2026-10-31.md) — ricerca storica; non sostituisce lo stato operativo corrente.
- Codice provider: [profili HTML](../../src/csi/profile.ts), [discovery](../../src/csi/discovery.ts), [parser](../../src/csi/parse.ts), [dettagli](../../src/csi/detail.ts), [ID CSI](../../src/csi/ids.ts), [mapping](../../src/csi/core-mapping.ts), [pipeline](../../src/csi/pipeline.ts), [acquisizione](../../src/acquire/client.ts).
- Prove locali: [test parser HTML](../../test/csi-live-parse.test.ts), [test discovery](../../test/discovery.test.ts), [replay copertura web](../../test/csi-discovery-coverage.test.ts). Non eseguono richieste di rete.

## Regole di lettura

1. I conteggi S2ter sono **risultati storici registrati nel piano**, non una nuova verifica né prova che il servizio sia oggi accessibile.
2. Un endpoint JSON interno osservato nel traffico non è per questo API pubblica, stabile o autorizzata al riuso.
3. `unmarked`, `unknown`, errore, omissione e risposta incompleta restano distinti; non significano zero e non diventano ufficiali.
4. Catture e report che contengono payload, valori, URL opache o dati di sessione non sono pubblicati qui. Le note riportano solo elementi sanitizzati necessari alla valutazione tecnica.
5. Nessun dato CSI va applicato o pubblicato dal provider: mapping, autorizzazioni, precedenze, audit e persistenza spettano al Core generico.
