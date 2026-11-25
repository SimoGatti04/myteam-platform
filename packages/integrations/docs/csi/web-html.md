# CSI — superficie pubblica HTML

**Stato al 18 novembre 2026: provider HTML esistente; acquisizione live Web/HTML in HOLD.** Questa nota sintetizza il reverse engineering registrato nel [piano CSI](../../CSI-CALCIO5-SCRAPER-PLAN.md) e nello [studio S1](../../../../docs/archive/2026-11-20-current-source-reconciliation/csi-s1-feasibility-2026-10-31.md), senza sostituirli.

## Navigazione e identità osservate

Il portale osservato usa l’host `live.centrosportivoitaliano.it`. La discovery Calcio a 5 segue pagine e link pubblicati: indice della disciplina → regioni/comitati → categorie/fasi → link dei gironi → pagina del girone. I percorsi leggibili forniscono contesto di stagione, sport e territorio. Il parametro di query `j` è opaco: si conserva il link effettivamente pubblicato, non lo si interpreta o inventa; il pathname da solo può non identificare il girone.

Nella [profilazione corrente](../../src/csi/profile.ts), la discovery riconosce voci di menu e accordion, mentre i link di girone sono selezionati da `ul.list-gironi a[href]`. I nomi mostrati dalla pagina sono evidenza descrittiva, non chiavi stabili. La [gestione ID](../../src/csi/ids.ts) tratta gli ID di squadra/gara osservati come opachi; se non c’è ID sufficiente, la corrispondenza resta non risolta.

## Struttura HTML parsata

Il profilo `CSI_PROFILE_LIVE_V1` è calibrato su pagine pubbliche di girone e non incorpora identificativi di comitato, gruppo o squadra:

- intestazione/contesto competizione dalla hero del campionato;
- partecipanti dalla sezione “Squadre iscritte” quando presente;
- calendario a schede (`div.row-card`, link `a.btn-gara`), con data/orario e nomi squadra; la sede può provenire dall’attributo tooltip della scheda;
- classifica scelta fra le tabelle tramite intestazioni (fra cui squadra e punti), con statistiche mappate per etichetta;
- pagine dettaglio gara: squadre, stemmi se pubblicati, punteggio, data/ora, codice gara e campo;
- pagine squadra: identità e fatti etichettati/overview disponibili; righe non pubblicate restano nulle con diagnostica.

Il parser è in [`parse.ts`](../../src/csi/parse.ts), i profili in [`profile.ts`](../../src/csi/profile.ts), i dettagli in [`detail.ts`](../../src/csi/detail.ts). Gli URL immagine possono essere estratti come riferimenti ma il loro contenuto non è scaricato automaticamente; la presenza di un URL non attesta diritti di riuso o pubblicazione.

## Ufficialità: cosa dice la UI e cosa afferma il parser

Lo studio S1 riporta che la FAQ CSI descrive una convenzione visiva: rosso per risultato ufficioso e nero per omologato; nelle pagine è inoltre riportata un’avvertenza generale sui dati ufficiosi fino all’omologazione. È evidenza documentale/UI, **non** una prova di un campo API o di un criterio per ogni record.

Il profilo HTML corrente riconosce il marcatore CSS `text-danger` come provvisorio. Non ha un selettore indipendente di omologazione per gara: un punteggio senza marcatore resta `unmarked` (o `unknown` nelle rappresentazioni che non distinguono il punteggio), non `official`. La semantica colore da sola non chiude il gate S3; nessun risultato va promosso sulla base della presenza del punteggio o del colore non verificato nel dato acquisito. Vedi [`types.ts`](../../src/types.ts) e [`core-mapping.ts`](../../src/csi/core-mapping.ts).

## Copertura storica dichiarata e limiti

Il [registro S2ter](../../CSI-CALCIO5-SCRAPER-PLAN.md#esito-s2ter--16-novembre-2026) documenta per la stagione 2026/27: **15 regioni, 62 comitati linkati, 48 con sezione Calcio a 5, 309/309 gironi pubblicati, 115 categorie, 2.275 partecipanti censiti, 14.043 gare e 2.051 giornate identificabili**. Sono metriche del replay della campagna conclusa il 16 novembre, non una prova di accesso attuale. Il piano registra anche gironi senza lista completa delle partecipanti, sezioni senza numero giornata, lati placeholder e token dei link non stabili; vedere quel registro per le quantità e i criteri di completezza.

Lo studio S1 non ha individuato un contratto API pubblico, una specifica automatizzabile o una licenza che definisca caching/redistribuzione. Questo significa **non verificato nelle fonti consultate**, non che non esista alcun accordo o canale.

## HOLD operativo

Dopo un HTTP 403 e una pagina di blocco Cloudflare osservati il **16 novembre 2026**, le istruzioni del modulo hanno sospeso ogni nuova acquisizione Web/HTML (i micro-test API mobile sono separati e regolati da B1/A4-M). Un ulteriore accesso del **18 novembre 2026** ha restituito HTTP 403 in circa **0,04 s**; non se ne deducono causa o durata. Non effettuare probe, retry, crawl, fallback o test live sulla superficie Web/HTML. La campagna S2ter resta un’evidenza storica e le verifiche ordinarie sono offline. Vedi [istruzioni Integrations](../../AGENTS.md) e [protezione/HOLD nel piano](../../CSI-CALCIO5-SCRAPER-PLAN.md#vincolo-operativo-successivo-a-s2ter-test-offline-first-e-arresto-ai-segnali-di-blocco-16-novembre-2026).
