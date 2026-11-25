# CSI Live — piano tecnico scraper Calcio a 5

**NOTA DI PRECEDENZA, 21/11/2026 — STORICO:** i risultati e l'HOLD totale riportati sotto descrivono lo stato e le decisioni al 16/11. L'owner ha ora approvato **micro-test controllati solo sulle API mobile CSI**; **nessuna nuova acquisizione Web/HTML**, ma preservare il lavoro precedente nello stesso provider CSI. Per la regola attiva seguire `AGENTS.md`, `docs/csi/README.md` e il contratto A4-M del supervisore (min1s/default1s, una GET globale alla volta, piccolo lotto, cache privata, STOP senza retry/bypass). Le sezioni storiche sotto restano inalterate come fonte delle evidenze originali.

**Data iniziale:** 14 novembre 2026. **Stato aggiornato:** S0/S1, S2 e **S2bis completate/verificate per il perimetro minimo Lombardia 2026/27**, con controllo aggiuntivo Piemonte 2026/27; **S2ter completata il 16 novembre 2026: discovery nazionale Calcio a 5 2026/27 verificata su 15 regioni, 62 comitati e 309/309 gironi pubblicati** (vedi «Esito S2ter»); S3 (ufficialità) e S4–S5 (contratto/infrastruttura) restano da fare. **HOLD accesso Web/HTML dal 16/11/2026** (blocco osservato sulla superficie Web): nessuna nuova acquisizione Web/HTML; i micro-test delle API mobile sono separati e autorizzati solo nei limiti B1/A4-M — vedi «Protezioni anti-abuso e HOLD accesso». Tutto il lavoro rimane isolato e senza autorizzazione a merge reale o deploy.

**Ambito:** modulo CSI del pacchetto `@myteam/integrations`. Il documento è una guida tecnica, non una seconda specifica funzionale. Le nuove decisioni di prodotto richiedono approvazione dell'owner.

> **Indice documentale:** la sintesi corrente e il reverse engineering per superficie sono raccolti in [`docs/csi/README.md`](docs/csi/README.md), [`web-html.md`](docs/csi/web-html.md) e [`mobile-api.md`](docs/csi/mobile-api.md). Questo piano resta il registro storico/dettagliato delle fasi web Calcio a 5; non duplicare qui la ricognizione mobile: il runtime generic resta HOLD, mentre i micro-test mobile sono autorizzati B1/A4-M e non eseguiti.

## Confini architetturali

- **Il Core non conosce CSI né nessun altro provider.** Il modulo CSI contiene HTTP/impit, discovery, parser, manifest e mapping puro. Solo il Core generico esegue matching, applicazione delle precedenze, persistenza, audit e API comuni. Il provider non scrive direttamente nel database.
- **Soltanto Calcio a 5 in fase 1.** Non introdurre supporto agli altri sport. Non fissare nel codice stagioni, regioni, comitati, tornei, categorie, gruppi, gironi o squadre.
- **Discovery guidata dalla fonte:** percorrere selettori e link realmente pubblicati, preservando gli URL di girone completi e token opachi `?j`. Scoprire stagioni, comitati, campionati e gruppi senza fabbricare ID.
- **Scraper completo nei limiti dei dati pubblicati:** calendario, partite, risultati, classifiche, squadre, dettagli gara (data, orario, campo, identità) e ogni evento/attributo presente nella fonte, inclusi eventualmente marcatori e cartellini. Non inventare eventi, minuti né capacità del provider assenti dai documenti.
- **Acquisizione controllata:** riutilizzare il trasporto CSI HTTP/impit con policy HTTPS/host, limiti, timeout e diagnostica. Nessun crawler indiscriminato sull'intero portale; il recupero approfondito segue la selezione amministrativa.
- **Ufficialità:** il provider può offrire dati ufficiosi, ma questi non vanno riconciliati; `unmarked` e `unknown` non devono diventare `official` per supposizione. Serve prova su referti reali della regola di omologazione per singola partita.
- **Protezione da degradazione:** non interpretare fallimenti HTTP, pagine incomplete o cambiamento di markup come **zero eventi**. La semantica «categoria supportata ma campo vuoto/assente = zero» riguarda solo referti ufficiali correttamente acquisiti e interpretati. Il gate tecnico va testato prima di qualsiasi merge.
- **Debito attuale:** `apps/api/src/platform/csi-*.ts` include logiche e route CSI-specifiche preesistenti. Non estenderle come contratto futuro del Core; la migrazione a controller generici appartiene a una fase separata.

## Strumenti autorizzati di ispezione CSI (owner, 14/11/2026)

L'agente incaricato può usare **Computer Use, Chrome, Chrome for Developers e Chrome DevTools**, oltre all'acquisizione HTTP/impit già presente. Non è obbligatorio usare una sola modalità: i browser visuali servono a osservare le pagine reali, verificare ciò che l'utente vede e capire **come** vengono caricati i dati.

1. **Navigazione visuale:** provare selettori di stagioni, comitati, competizioni, gruppi e gironi del Calcio a 5; ispezionare le pagine squadra, calendario e dettaglio gara. Verificare anche lo stato di ufficialità/omologazione così come viene mostrato all'utente, confrontando risultati provvisori e omologati.
2. **DevTools Elements/DOM:** confrontare markup HTML originario e **DOM dopo il rendering**, attributi CSS, elementi nascosti, script e link generati dinamicamente; osservare se le opzioni cambiano senza navigazione o richiedono codice client.
3. **DevTools Network:** esaminare le richieste effettivamente emesse dalle pagine (documenti, XHR/fetch, redirect, parametri, risposte, tipo di contenuto), identificando eventuali fonti strutturate. Se emerge un endpoint non documentato, **registrare l'evidenza e verificarne il ruolo e la stabilità**: non assumere che sia una API ufficiale o che possa sostituire lo scraper HTML.
4. **Riproducibilità:** collegare ogni campo estratto a URL/pagina, selettore o campo di risposta e stato HTTP osservato. Raccogliere campioni per più comitati/gironi e per stati di omologazione differenti. Le catture HTML/HAR e gli screenshot devono essere trattati come fixture private o sanitizzate; **mai pubblicare cookie, token, credenziali, sessioni o header Authorization**.
5. **Uso appropriato:** non aggirare CAPTCHA, autenticazione o blocchi espliciti. Limitare richieste e frequenza. Il browser non diventa una dipendenza di produzione: il modulo runtime continua a usare il trasporto idoneo verificato; l'esplorazione visiva serve a progettare e collaudare l'adapter.

Per S0/S1, preferire l'osservazione diretta di **almeno due navigazioni di comitati o gironi diversi** e confrontarle con i profili parser esistenti, se le pagine sono accessibili. Riportare chiaramente quando l'ambiente dell'agente non dispone del browser o quando una pagina non è stata osservabile.

## Codice riutilizzabile

| Ambito | File esistenti | Obiettivo |
| --- | --- | --- |
| HTTP | `src/acquire/client.ts`, `src/acquire/impit-transport.ts` | Recupero con limiti, errori e replay |
| Discovery | `src/csi/discovery.ts`, `src/csi/selection.ts` | Navigazione dinamica multi-comitato per Calcio a 5 |
| Profili | `src/csi/profile.ts` | Selettori riutilizzabili fra competizioni |
| Girone | `src/csi/parse.ts`, `src/csi/pipeline.ts` | Calendario, classifica, squadre, snapshot e diagnostiche |
| Dettaglio | `src/csi/detail.ts` | Dati per gara e squadra; valutazione eventi individuali effettivamente pubblicati |
| Mapping | `src/csi/core-mapping.ts`, `src/types.ts` | Dati CSI -> schema provider-agnostic e manifest |
| Prove | `test/csi-*.test.ts`, `fixtures/csi-live/` | Sintetici e replay reali distinguendo PASS/SKIP/NOT RUN |

## Checkpoint tecnico dell'agente — 14 novembre 2026

- L'agente **Provider CSI** ha completato il proprio turno S0/S1 nel repository `backend` su `main` senza commit o push, riferendo modifiche **solo** a `src/csi/discovery.ts` e `test/discovery.test.ts`; modifiche preesistenti preservate.
- La discovery restituisce ora **titolo/contesto e comitato dal profilo**, oltre alla categoria e al girone della pagina corrente soltanto se riconosciuti confrontando **l'URL completo** pubblicato, mantenendo opaco `?j`. Non deduce artificiosamente campionato/fase dal nome di categoria.
- Verifica registrata dall'agente: **build, typecheck e test del pacchetto con codice di uscita 0**. Il test mirato di discovery aggiornato è risultato PASS. **Fixture CSI reali private assenti** nel checkout (`fixtures/csi-real-local/manifest.json`), quindi i replay reali disponibili soltanto come test definito non dimostrano una copertura corrente completa.
- La prova su indice pubblico CSI Calcio a 5 ha restituito HTTP 200 e il parser ha individuato **7 stagioni e 20 gruppi** nella pagina osservata; questo non certifica l'intera navigazione su più comitati o tutte le informazioni di dettaglio.
- **Ancora da verificare:** copertura multi-comitato completa, deep capture di pagine dettaglio, eventi individuali, omologazione ufficiale per partita e manifest effettivo. Non considerare questi obiettivi completati per effetto della sola prima slice.
- La revisione della supervisione non ha individuato modifiche fuori dal pacchetto in questa attività. Il lavoro S0/S1 ha comportato molte letture ripetute: nelle prossime iterazioni minimizzare esplorazioni duplicate e privilegiare implementazione incrementale con prove.

## Checkpoint tecnico S2 — 14 novembre 2026

**Fonte:** verifica dei log del turno completato dell'agente persistente `Provider CSI`, con modello DeepSeek V4.1 Flash (Medium); non è un test E2E indipendente del Core.

- **Campioni reali:** 12 pagine pubbliche acquisite in fixture locali ignorate da Git (**2 indici, 2 pagine girone, 4 dettagli gara, 4 pagine squadra**), dai contesti **Lombardia/Bergamo** e **Piemonte/Alessandria** per il solo Calcio a 5; tutte le risposte campionate erano HTTP 200. La copertura non dimostra automaticamente il funzionamento su tutti i comitati/stagioni.
- **Calendari e classifiche:** nei due gironi campionati il parser ha letto rispettivamente **45 gare/10 squadre** e **10 gare/5 squadre**, con stati `scheduled` e `unmarked`. La varietà delle fonti ha permesso di intercettare campi assenti e formati locali senza inventare valori.
- **Parsing migliorato:** identificatori gara CSI con formati differenti (inclusa forma corta), dettaglio squadra e società, logo/crest distinto da immagine di copertina, dati di squadra facoltativi, impianti a volte assenti, valori numerici con virgola decimale; diagnostiche di assenza pubblicata. Alcune pagine non pubblicano un **identificativo stabile della squadra**: il mapping rimane fail-closed, non deduce un ID dal nome.
- **Eventi individuali:** nei dettagli campionati sono state osservate righe temporali con minuto/punteggio, **non nomi verificati di marcatori/cartellini**. Non dichiarare supportate categorie/attributi personali non effettivamente pubblicati. I risultati `unmarked` rimangono non ufficiali.
- **Validazione registrata dall'agente:** `build` e `typecheck` del pacchetto PASS; **171 test: 170 PASS, 0 FAIL, 1 SKIP**; `git diff --check` PASS. L'unico SKIP riguarda la copertura più ampia non disponibile (non è un PASS). Le modifiche attribuite a S2 riguardano `packages/integrations/**`; altre modifiche preesistenti nel checkout non appartengono a questa slice.
- **Limiti per S3:** nessuna evidenza sufficiente di omologazione per singola gara; categorie personali non dimostrate; alcuni comitati non espongono codici delle squadre. Non abilitare merge/import dei risultati finché ufficialità e gate di validità non sono testati. Per uso pubblico dei dati acquisiti, verificare anche le condizioni di riutilizzo indicate dalla fonte, senza dedurre un'autorizzazione dalla sola accessibilità delle pagine.
- **Nota di accuratezza handoff:** il log del turno registra una sessione di acquisizione reale di queste pagine: la frase finale dell'agente «nessuna richiesta di rete in questo turno» non descrive l'intera attività S2. Valgono le evidenze del log, non la frase inesatta.

## Slice incrementali

### S0 — Ricognizione e baseline
Inventariare i campi già estratti, distinguendo dato **non pubblicato** da dato **pubblicato ma non parsato**. Eseguire i test esistenti e annotare fixture reali mancanti come SKIPPED, mai PASS. Non alterare le funzioni Core.

### S1 — Discovery completa Calcio a 5
Partire dagli indici e dalle opzioni pubblicate per ricostruire stagione → sport (Calcio a 5) → comitato → campionato/categoria/fase → gruppo/girone. Verificare più comitati e gironi distinti; usare ID e link osservati, senza indirizzi di squadra/torneo costanti. Prima implementazione possibile **solo nel package integrations**.

### S2 — Estrazione approfondita
Per il girone selezionato recuperare l'insieme completo dei match pubblicati, classifica, squadre e le pagine di dettaglio collegate. Estrarre ogni campo disponibile, preservando fonte, orario di acquisizione, versione del parser, digest e diagnostiche; acquisizioni reali in fixture private/ignorate da Git.

### S2bis — Gate obbligatorio: discovery completa del Calcio a 5 (priorità owner 14/11/2026)

**Ordine vincolante:** verificare discovery reale e replay end-to-end **prima di S3 sull'ufficialità dei risultati**. S0/S1 hanno dimostrato solo una slice iniziale, S2 ha acquisito campioni di due comitati: **non sono evidenza di discovery completa**. Questa attività continua nel solo `packages/integrations/**`.

**Ambito:** scoprire dinamicamente dal portale pubblico CSI Live tutti i comitati/territori effettivamente navigabili per il **Calcio a 5**, con criterio minimo di accettazione **tutti i comitati della Lombardia pubblicati nella fonte e accessibili**, non un elenco predefinito. Per ciascun comitato selezionato seguire tutti i rami pubblicati del relativo albero: stagioni pertinenti, eventuali categorie/campionati/fasi, gruppi/gironi e **tutte le giornate**, calendario gare e squadre partecipanti. Se un livello non esiste, registrare la variante reale; non fabbricare dati/identificativi né dichiarare un ramo completo per inferenza. La priorità è coprire **il perimetro lombardo interamente** e annotare separatamente la copertura degli altri comitati: l'obiettivo esteso è tutta la discovery disponibile, nei limiti pratici e delle politiche della fonte.

**Test di completezza riproducibili, non solo smoke:**
1. **Inventario dinamico** dei comitati e rami scoperti dal sito/DOM/network, con URL osservati (compresi token opachi), identificativi e conteggi delle opzioni realmente pubblicate, senza liste hardcoded nel parser.
2. **Cammino completo per ogni girone**: attraversare eventuali paginazioni/selettori/giornate; estrarre **tutti i match pubblicati**, date/ora facoltative, identità casa/trasferta, giornata, stadi/luoghi quando presenti e insieme delle partecipanti; dove applicabile classifica. Controllare che non vi siano mancanti o duplicati (URL/id stabile/struttura).
3. **Cross-check fonte ↔ estrazione** per comitato, stagione, competizione, girone e giornata: conteggi e link/record, team referenziate da ogni partita, coerenza del totale giornate e calendario, varianti, assenza di orari/squadre e anomalie dichiarate; non inventare dati per soddisfare un count.
4. **Replay locale riproducibile** su fixture reali in directory ignorata da Git più eventuali fixture sintetiche sanitizzate e test negativi. I test verificano traversal e completezza sulla fonte campionata, guardrail, idempotenza e assenza di hardcoding, senza usare servizi Core/API/DB.
5. **Report di copertura per ciascun ramo** con esito `PASS` / `FAIL` / `BLOCKED` / `NOT RUN`, motivazione e fonte verificabile; evidenziare esplicitamente **quali comitati lombardi sono stati scoperti e verificati e quali restano non verificati**. Un giro parziale non è un successo esaustivo. Non promuovere `SKIP` a `PASS`.

**Protezione fonte e perimetro:** solo pagine pubbliche senza login/challenge, niente bypass, nessuna pubblicazione/redistribuzione del materiale acquisito; catture private/git-ignored; richieste moderate e limitate rispettando rate, robots/termini e carico; fermarsi e documentare eventuali blocchi o condizioni d'uso incompatibili. Strumenti di osservazione/browser/DevTools autorizzati come sopra; non introdurre servizi persistenti o crawler non controllati.

**Criterio di completamento S2bis:** prova riproducibile di **copertura completa di tutti i comitati lombardi accessibili individuati dalla fonte**, e di **tutti i loro gironi/giornate/calendari/partecipanti**. Se un segmento non è accessibile/validabile, dichiarare il gate ancora aperto e descrivere ostacolo e prossima azione minima. **S3 ufficialità del referto e manifest eventi soltanto dopo questo gate**, non in questa slice. Nessuna modifica a Core, API, DB, altri sport, produzione o pubblicazioni.

#### Esito S2bis — 16 novembre 2026

Attuazione: `scripts/csi-discovery-audit.mts` (indice regione → link comitati → sezione accordion della disciplina → gironi → pagine girone), client guarded `createCsiDocumentClient` (allowlist HTTPS, guard DNS pubblico, timeout 25 s, cap 2 MB, redirect 0, rate limit, budget hard), cache e report in `fixtures/csi-real-local/discovery-audit/` (git-ignored). Nessun elenco di comitati, categorie o gironi è nel codice: le identità sono solo quelle linkate dalla pagina precedente e il token `?j` non è mai decodificato o inventato.

| Bersaglio | Comitati | Categorie | Gironi pubblicati/acquisiti | Squadre | Gare | Giornate | Esito |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026/27 Lombardia (primario) | 12 (8 con Calcio a 5) | 15 | 33/33 | 304 | 2.596 | 284 | PASS |
| 2026/27 Piemonte (secondo territorio) | 6 (5 con Calcio a 5) | 11 | 13/13 | 92 | 244 | 83 | PASS |
| 2025/26 Lombardia (campione storico) | 12 (8 con Calcio a 5) | 18 | 71 pubblicati / 9 acquisiti | 93 | 911 | 101 | PARZIALE |

- Tutti e 12 i comitati lombardi pubblicati sono verificati; 4 (Milano, Como, Sondrio, Vallecamonica) **non pubblicano** una sezione Calcio a 5 e non vanno letti come "zero dati". Ogni comitato espone 7 stagioni (2026/27 → 2020/21), enumerate dalle sue stesse tendine.
- Invarianti verificate su ogni girone acquisito: card di calendario = gare parsate (0 scarti), 0 chiavi gara duplicate, ogni lato di gara appartiene alle partecipanti pubblicate, ogni gara ha una giornata quando la pagina stampa sezioni, nessun `calendar_incomplete` (calendario coerente con i punti di classifica) → nessuna paginazione o troncamento osservato.
- Varianti reali registrate: girone con sole fasi finali e gironi giovanili senza classifica (7 squadre/4 gare, ecc.) leggono le partecipanti dal blocco "Squadre iscritte"; 2 gironi (Crema "Gir Unico", Mantova "Tutti in Gioco") sono linkati con token diverso da quello della propria pagina → il token non è identità stabile, l'identità resta path+URL osservato.
- 2025/26 resta un campione dichiarato: 62 gironi non acquisiti per budget esplicito e 1 errore di trasporto (`ENOTFOUND`), nessun 403/challenge incontrato. Piemonte è stato completato dopo il primo giro parziale.
- Ufficialità: nessuna pagina espone un marker per-gara; il disclaimer pubblico recita "ufficiosi sino ad avvenuta omologazione". È evidenza per S3, non una decisione: ogni stato resta `unknown`/`unmarked`.

Replay offline: `test/csi-discovery-coverage.test.ts` ricostruisce l'inventario dei gironi dalle pagine comitato reali, riconfronta i conteggi con i report e ri-analizza tutte le 55 pagine girone acquisite (3.751 card = 3.751 gare). Suite pacchetto: 180 test, 179 PASS, 1 SKIP (`MULTI_SEASON_AND_SECOND_DISCIPLINE_NOT_CAPTURED`, gate del vecchio set di catture, fuori perimetro S2bis che è solo Calcio a 5).

### S2ter — Estensione alla discovery Calcio a 5 2026/27 di tutti i territori (richiesta owner 16/11/2026)

**Obiettivo:** superare il solo campione di due regioni e censire **tutti i gironi pubblicati ed effettivamente accessibili** della stagione **2026/27** di Calcio a 5 sull'intero portale CSI Live, compresi **tutti i comitati** e i loro campionati/categorie/fasi, **tutte le giornate, le gare dei calendari e le partecipanti**. Le 46 acquisizioni complete S2bis (33 Lombardia + 13 Piemonte) sono la baseline riutilizzabile, non una prova di copertura degli altri territori. **S3 ufficialità ancora esclusa dall'incarico**.

**Inventario guidato dalla fonte:** individuare territori/regioni e link dei comitati **esclusivamente dagli indici/link/controlli realmente pubblicati dal portale**, senza hardcodare una lista di regioni, comitati, tornei o squadre. Se manca un indice nazionale, documentare il problema e derivare la copertura solo dai collegamenti verificabili; distinguere territori confermati/solo ipotizzati. La stessa struttura può variare da comitato a comitato: non fabbricare un percorso per semplicità.

**Traversata controllata e testabile per 2026/27:** per ogni territorio scoperto registrare la lista dei comitati con evidenza, la presenza/assenza di una **sezione Calcio a 5** effettivamente pubblicata, i gironi con URL/link opachi osservati (mai decodificare `?j` o assumere stabilità del token), la lettura di **tutte le giornate e tutte le gare** di ogni girone, le partecipanti, e dove presenti date/orari/campi e classifiche. Gestire paginazioni/filtri/varianti come da HTML/DOM reale. Validare tramite confronti `card calendario = gare parsate`, `gare senza duplicati`, `partecipanti coerenti`, `giornate complete rispetto alla pagina`, e confronti fra inventario comitati/gironi effettivamente pubblicato e acquisito. Usare **replay offline** dei contenuti catturati in fixture gitignored e test negativi di incompletezza/dati mancanti.

**Budget e sicurezza:** estendere lo script esistente `scripts/csi-discovery-audit.mts` e relativi test, **solo nel package `packages/integrations/**`**, con fetch guarded HTTPS/host/IP e redirect, limite richieste/timeouts/byte/rate, piccoli batch con progress report e ripresa da cache **senza duplicare richieste alla fonte**. Non superare i limiti pubblicati/robots/termini, non aggirare blocchi o CAPTCHA, non trasferire sul repository pubblico HTML/catture/token/cookie, e non avviare un crawler indefinito. Se il censimento esteso richiede più batch o non è lecito/praticabile, **fermarsi al budget e riportare il residuo**, senza affermare copertura completa.

**Report obbligatorio:** matrice `territorio → comitato → campionato/categoria → girone → giornate → gare → partecipanti` con fonte e conteggi, per **ciascun ramo** esito `PASS` / `FAIL` / `BLOCKED` / `NOT RUN`. Esporre copertura percentuale/quantità rispetto ai rami **effettivamente enumerati**, non rispetto a una lista nazionale immaginata, e criticità osservate. Un comitato che non pubblica Calcio a 5 è una **assenza verificata**, non un fallimento né prova che i comitati di un territorio non verificato siano vuoti. Riconciliare alla fine le quantità già approvate di Lombardia e Piemonte senza ricatturarle inutilmente.

**Gate S2ter:** solo con una scoperta attendibile dell'insieme dei territori e **acquisizione completa di tutti i gironi 2026/27 pubblicati/accessibili**, si potrà chiamare la copertura dell'intera stagione «completa»; altrimenti il report dichiara chiaramente i rami mancanti e si prosegue per successive tranche autorizzate. **Nessun intervento su Core, apps/api, database, pubblicazione, configurazione di autenticazione o S3 referti.**

### Vincolo operativo successivo a S2ter: test offline-first e arresto ai segnali di blocco (16/11/2026)

**Decisione owner del 16/11/2026, storicamente in vigore per la superficie Web/HTML; non è un cambiamento già implementato o collaudato nello scraper.** Dopo la campagna nazionale S2ter, una richiesta `curl` alla homepage CSI ha restituito `403` e il browser ha mostrato la pagina di blocco Cloudflare. Il motivo preciso e la durata della restrizione non sono verificati. **Ogni nuova richiesta Web/HTML è sospesa (HOLD)**; i micro-test delle API mobile restano separati e regolati da B1/A4-M; S3 resta non avviata, senza autorizzazione implicita a riprovare.

Per la ripresa eventualmente autorizzata, adeguare **prima** i test e il client di acquisizione con le seguenti condizioni:

1. **Zero rete nel ciclo di test ordinario:** replay di fixture già disponibili, casi sintetici, mock di errore HTTP/WAF e validazione deterministica; non invocare gli script di capture in `check`, CI, prove continue o test di regressione.
2. **Micro-test reali soltanto se leciti e esplicitamente autorizzati:** definire elenco preciso di URL, scopo, numero massimo di richieste complessive, finestra e limite di frequenza più prudente rispetto a S2ter. Il vecchio dato storico **6 richieste/minuto, batch 45** non rappresenta un default futuro. Riutilizzare cache senza ridownload, non ampliare automaticamente ai link scoperti e mai avviare un censimento nazionale per validare una piccola modifica.
3. **Stop al primo segnale:** `403`, `429`, `Retry-After`, pagine challenge o blocklist anche con `200`, redirect inatteso, struttura della risposta anomala, errori TLS/DNS, timeout o `5xx` interrompono la campagna e producono stato esplicito `BLOCKED` o `FAILED/UNAVAILABLE` secondo evidenza. Registrare solo codice/causa/timestamp/contesto minimo, senza cookie, token, HTML sensibile o IP personali. Non interpretare un fallimento come `0` gare/eventi.
4. **Niente bypass o riavvio automatico:** nessun retry ciclico o fallback che cambia indirizzo IP, user agent per mascherarsi, rete, proxy/VPN o identità; una singola limitazione interrompe tutte le richieste verso quella fonte fino a verifica del permesso e nuova autorizzazione. Segnalare immediatamente il problema al supervisor/owner e preservare evidenze e cache precedenti.

**Gap osservati nel codice (ispezione statica 16/11/2026; NON ancora corretti):** `src/acquire/client.ts` imposta `RETRYABLE_STATUS = {429, 502, 503, 504}` e `MAX_RETRIES = 2`, quindi un `429` può provocare altri tentativi invece di interrompere la fonte. `scripts/csi-discovery-audit.mts` usa ancora come valori predefiniti `--max-requests=60` e `--rpm=6`; il contatore `used` viene incrementato per invocazione del client, non necessariamente per singolo tentativo di rete. Nel blocco `catch` di `fetchPage` registra `BLOCKED` e restituisce `null`, ma i cicli esterni possono proseguire su ulteriori comitati/gironi. Non risulta un circuit breaker globale per la campagna né un controllo specifico della pagina di blocco Cloudflare restituita con `200`. Non ripetere i test su CSI per confermare questi gap: sono da affrontare con test offline e implementazione separata **soltanto dopo autorizzazione**.

Questa policy **prevale sulle precedenti istruzioni S2/S2bis/S2ter di acquisizione per ogni attività futura**; i resoconti di completamento già registrati rimangono riferimenti storici al corpus disponibile e non vengono riscritti. Nessun test di rete o modifica al runtime è stato eseguito per introdurre questa regola.

### S3 — Gate ufficialità + manifest

**GATE ANCORA APERTO al termine di S2:** sono state osservate pagine e timeline con risultato, ma **non** è disponibile una prova valida per promuovere `unmarked`/`unknown` a `official`. Una pagina contiene avvertenze sull'ufficialità da verificare; nessun risultato provvisorio può essere riconciliato. Necessarie catture esemplificative con evidenza esplicita di referto omologato e confronto con uno ufficioso, senza dedurre lo stato dall'esistenza del punteggio. La copertura reale di nominativi/marcatori/cartellini per le varie competizioni non è ancora dimostrata; solo il contenuto osservato può essere dichiarato supportato dal manifest.

Calibrare su esempi realmente ufficiosi e omologati. Dichiarare categorie e attributi supportati solo dove l'evidenza li dimostra, anche con profili di copertura per contesti sportivi. Testare markup cambiato, pagine parziali e assenza di dati per non generare falsi zeri.

### S4 — Contratto generico
Produrre snapshot e manifest nel formato provider-agnostic senza introdurre CSI nel Core. Interfacce e versione da concordare col progetto di matching, che procede in parallelo sui casi sintetici. Testare almeno un provider fittizio oltre a CSI.

### S5 — Integrazione successiva
API admin generiche per discovery, binding, preview/importazione e casi ambigui; test con referto CSI reale e LIVE sintetico, poi E2E con DB/audit/idempotenza. Il merge reale non è autorizzato dalla sola preparazione dello scraper.

## Criteri di completamento

1. **Discovery esaustiva testata per il perimetro richiesto S2bis**: inventario fonte dei comitati almeno lombardi, tutti i gironi, giornate, calendari, gare e partecipanti, con cross-check e risultati riproducibili, senza hardcode. Ogni segmento non verificato mantiene il gate aperto.
2. I dati estratti coincidono con i documenti di origine, incluse le omissioni esplicite, senza inventare categorie supportate.
3. Stato ufficioso, ufficiale, sconosciuto ed errore tecnico distinti affidabilmente.
4. Replay riproducibile e output deterministico; errori di scraping non provocano cancellazioni indirette.
5. Nessuna dipendenza provider-specifica introdotta nel Core.
6. Test reali e sintetici riportati distintamente con esiti effettivi; nessuna dichiarazione di «scraper completo» senza collaudo sui casi coperti.

**Prima attività tecnica consigliata:** S0 + S1, confinata al pacchetto `integrations` e ai relativi test. Nessuna modifica a database, API di produzione o infrastruttura.

#### Esito S2ter — 16 novembre 2026

**Copertura nazionale 2026/27 verificata: 15 regioni, 62 comitati, 309/309 gironi di Calcio a 5 pubblicati e acquisiti.** L'inventario non è scritto nel codice: `src/csi/inventory.ts` (`parseTerritoryInventory`) legge l'indice di disciplina pubblicato (`/26/Calcio-a-5/`) e riconosce un comitato solo da un'ancora con percorso `/<stagione>/<regione>/<comitato>/`; la deduplica è per **pathname**, perché lo stesso comitato compare più volte con `?j` diversi. Nessuna regione, comitato, categoria, girone o ID è hardcoded e il token `?j` non viene mai decodificato né usato come identità stabile.

| Regione | Comitati | con Calcio a 5 | Gironi pubbl./acquisiti | Partecipanti | Gare |
| --- | --- | --- | --- | --- | --- |
| Lombardia | 12 | 8 | 33/33 | 304 | 2.596 |
| Emilia Romagna | 11 | 11 | 76/76 | 566 | 3.423 |
| Piemonte | 6 | 5 | 13/13 | 92 | 244 |
| Lazio | 2 | 2 | 68/68 | 417 | 1.996 |
| Puglia | 4 | 4 | 23/23 | 143 | 798 |
| Campania | 4 | 2 | 17/17 | 150 | 1.172 |
| Sicilia | 4 | 3 | 17/17 | 103 | 574 |
| Veneto | 6 | 3 | 16/16 | 218 | 1.221 |
| Abruzzo | 3 | 1 | 14/14 | 20 | 144 |
| Sardegna | 2 | 2 | 13/13 | 84 | 313 |
| Basilicata | 2 | 2 | 8/8 | 72 | 563 |
| Marche | 3 | 3 | 4/4 | 48 | 534 |
| Umbria | 1 | 1 | 4/4 | 34 | 297 |
| Calabria | 1 | 1 | 3/3 | 24 | 168 |
| Trentino Alto Adige Südtirol | 1 | 0 | 0/0 | 0 | 0 |
| **Totale** | **62** | **48** | **309/309** | **2.275** | **14.043** |

Catene e invarianti verificate dal replay offline (`test/csi-discovery-coverage.test.ts`, che ricostruisce l'inventario dalle pagine comitato reali e lo confronta in entrambe le direzioni con il report nazionale):

- 115 categorie, 2.051 giornate, 2.008 righe di classifica. Ogni report girone è tracciato alla cattura esatta che lo ha prodotto (`key` = hash dell'URL richiesto): 309/309 tracciati.
- **Calendario integro**: 0 card perse e 0 chiavi gara duplicate su 309 gironi. Il fix di `matchKey` (fase `andata`/`ritorno` fa parte dell'identità) ha recuperato una gara reale del girone Roma "Girone A U14OC", dove andata e ritorno della stessa coppia cadevano sullo stesso numero di giornata e il ritorno veniva scartato come duplicato.
- **14 comitati non pubblicano Calcio a 5** (incluso l'unico comitato Trentino-Alto Adige e 4 lombardi): è un'assenza verificata sulla pagina, mai conteggiata come "zero dati".
- **11 gironi (tutti a Teramo, tornei estivi/"Contrade"/"Summer Cup")** pubblicano il calendario ma **non** il blocco partecipanti: 118 lati di gara non hanno riscontro nell'elenco iscritti. Sono dichiarati uno per uno in `notes` (`PARTICIPANTS_NOT_PUBLISHED`, totale `groupsWithoutParticipantCoverage=11`) e il test vieta di dichiararli completi: per quei gironi l'identità squadra può venire solo dal calendario.
- **9 sezioni senza numero di giornata** (`Supercoppa`, `Semifinali Cr U10/U11/U12/U14`, `FA Cup`, fasi finali): il parser non inventa una giornata, emette `match_section_label_unparsed` e il test lega l'assenza di giornata alla presenza del diagnostic.
- **16 lati "placeholder"** (Carpi, Serie B: la fonte stampa `1^ Andata`…`8^ Ritorno` al posto del nome squadra) sono contati a parte, non fusi nei partecipanti.
- **34 gironi con `SELF_LABEL_TOKEN_MISMATCH`** (Emilia Romagna, Lombardia, Veneto): la stessa etichetta è linkata con un `?j` diverso da quello acquisito. È la prova diretta che il token non è identità stabile; il girone resta identificato dal percorso + etichetta, e la cattura più recente vince in cache.

Trasporto e budget: client guarded invariato (allowlist HTTPS, guard DNS pubblico, redirect 0, timeout 25 s, cap 2 MB), **6 richieste/minuto** costanti, lotti hard da 45 richieste con cache e ripresa idempotente (`--reuse`); **0 risposte non-200, 0 retry dopo errore, nessun blocco**. Nessun accesso a login, API interne, PDF o endpoint AJAX.

Verifica: `typecheck` PASS, `build` PASS, suite pacchetto **185 test, 184 PASS, 1 SKIP** (`MULTI_SEASON_AND_SECOND_DISCIPLINE_NOT_CAPTURED`, gate del vecchio set di catture, fuori perimetro), replay di discovery PASS con `COMPLETE_RUN` per il 2026/27 e `SAMPLE_RUN` per il campione storico 2025/26 (9/71, volutamente non completato).

Limiti dichiarati: l'inventario prova "tutti i comitati che l'indice di disciplina pubblica" (62), non l'universo teorico del CSI; un comitato non linkato da quell'indice non è dimostrabile con questa fonte. Catture e report restano locali e git-ignored, non ridistribuibili. **S3 (ufficialità/marcatori/referti) resta non avviata**: qui nessun risultato è stato promosso a `official`, gli stati restano quelli marcati dalla fonte.

### Protezioni anti-abuso e HOLD accesso (16 novembre 2026)

**Stato:** S2ter resta **completata** (nessuna acquisizione nuova, nessun dato ritoccato). **S3 (ufficialità) non è avviata.** La superficie Web/HTML del dominio CSI è bloccata a monte (Cloudflare): **nessuna richiesta reale Web/HTML, nemmeno di probe**, fino a una riapertura esplicita dell'owner; i micro-test delle API mobile sono separati e regolati da B1/A4-M. Questa sezione descrive protezioni di codice, non un'autorizzazione ad acquisire.

**Modifiche minime (solo client/provider, script di discovery e test offline):**

| Protezione | Implementazione | Prova |
| --- | --- | --- |
| Nessun retry automatico | Rimossi `MAX_RETRIES`, `RETRYABLE_STATUS` e `fetchWithRetry`: un tentativo per hop, nessun backoff | `test/acquire.test.ts` — 5xx/429/403 con **una sola** chiamata, `clock.slept === 0` |
| Stop al primo segnale | `trip()` in `src/acquire/client.ts` per `http_status`, `retry_after`, `challenge_body`, `unexpected_content`, `empty_body`, `transport_error`; `Retry-After` valutato su **qualunque** stato | 403, 429+Retry-After, 200 con pagina di challenge, corpo vuoto, `application/json`, errore di rete |
| Circuit breaker | `DocumentClient.stopReason()` e rifiuto preventivo (`campaign_stopped`) di **ogni** acquisizione successiva, anche su URL diverso e valido | test "403 is terminal", "transport failure stops the campaign" — conteggio chiamate invariato |
| Budget = tentativi effettivi | `onRequest` spostato subito prima della `fetch`, dopo i guard: una URL rifiutata dalla policy o un nome non risolto **non** consumano budget; lo script conta lì | test "onRequest counts the attempts that really left" |
| Discovery non prosegue | Lo script interrompe gironi e comitati al primo stop, emette `CAMPAIGN_STOPPED` e esce con codice 2 | run offline su cache (nessuno stop atteso) |
| Offline di default | `--live` obbligatorio per la rete; senza, le pagine mancanti sono `OFFLINE_CACHE_MISS` e non vengono chieste | `test/csi-campaign-policy.test.ts`; suite intera senza rete |
| Cadenza non arbitraria | `resolveDiscoveryCampaignPolicy` rifiuta una run live senza `--max-requests`/`--rpm` espliciti (`configuration_invalid`); nessun default nel modulo | 4 test dedicati |

**Perché il `Retry-After` ferma invece di rallentare:** il valore è un'istruzione del gestore, e rispettarla significa smettere di chiedere, non aspettare il proprio turno e riprovare. Un `429` trattato come "riprova tra poco" trasforma un limite temporaneo in un blocco.

**Cadenza operativa (policy, non timer):** discovery **occasionale e sequenziale**, budget piccoli, stop al primo segnale; dopo il binding **una sola pagina di interesse alla volta**, poche volte al giorno o meno se i dati non cambiano. Nessuna frequenza è codificata: la scelta è dell'owner o un override per campagna, e va rivalutata se il gestore pubblica termini d'uso specifici.

**Nota di verifica:** tutte le prove di questo turno sono **offline** (client iniettati, catture locali, test unitari). Nessun `GET` è stato effettuato; il report `report-26-all-calendars.json` è stato rigenerato **dalla cache** con `budget.used = 0`. Lo stato delle acquisizioni resta quello di S2ter (309/309 gironi, 14.043 gare), non un risultato nuovo.
