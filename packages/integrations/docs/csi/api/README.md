# CSI mobile — inventario API osservata

**Stato delle osservazioni 19 novembre 2026, autorizzazione owner mobile aggiornata 21 novembre: inventario inizialmente OFFLINE, non contratto pubblico o stabile; esistono il client mobile read-only fail-closed, i parser E02/E03/E05/E06 e un primo verticale runtime — preview calendario `mobile-api` → piano → apply idempotente sulle route admin esistenti, con provenienza `server_acquired`/`mobile-api`, classifiche deliberate a `null` e nessun punteggio o stato ufficiale senza marker esplicito della fonte.** La preview mobile richiede un binding admin abilitato sulla stessa coppia stagione/competizione; il riferimento canonico `csi-mobile-api:incontro_list:<comitato>/<campionato>/<gruppo>/<girone>` è identico fra binding, snapshot e apply, quindi nessun gruppo non approvato può essere importato. Questo è il punto di riferimento tecnico per endpoint, operazioni, richieste, parametri, risposte e mapping nel **provider logico unico `csi`**. Le superfici `web-html` e `mobile-api` restano distinte nella provenienza, non diventano due provider.

## Come usare il dossier

- [Contratti di richieste e risposte](contracts.md): matrice dei parametri, shape dei JSON, limiti e indizi di sessione.
- [Mappatura verso MyTeam e piano di verifica](mapping-and-verification.md): risorse richieste dal servizio, prove offline, test simulati, eventuali prove live autorizzate.
- [Ricognizione mobile precedente](../mobile-api.md): contesto e limiti di reverse engineering, con rimando a questo inventario operativo.
- [Indice CSI](../README.md) e [superficie Web](../web-html.md); piano approfondito dello scraper Web in [CSI-CALCIO5-SCRAPER-PLAN.md](../../../CSI-CALCIO5-SCRAPER-PLAN.md).
- Tipi legacy e mapping: [`types.ts`](../../../src/types.ts), [`core-mapping.ts`](../../../src/csi/core-mapping.ts), [`ids.ts`](../../../src/csi/ids.ts). Il modulo `src/csi/mobile/` contiene parser E02/E03/E05/E06, discovery/partecipanti, costruttori e client GET read-only fail-closed con sourceSurface mobile. **Il Core generic ha già persistenza/import/sync SQL0034 e la porta `csi-mobile` registrata con trasporto HOLD**: manca il trasporto reale autorizzato, il mapping normalizzato completo W10 per gare terze, il summary partecipanti e la verifica su CSI. Non riutilizzare lo snapshot legacy own-team-only come nuovo import provider-neutral. Le micro-GET mobile sono ora approvate B1 soltanto con guard globale (min1s/default1s, micro-lotto fino a 8, cache/STOP), ma il runtime generic resta ancora HOLD fino al cablaggio. Il lavoro Web/HTML resta conservato senza nuove acquisizioni.

I dati derivano **soltanto da riepiloghi sanitizzati** di una navigazione ordinaria dell'app. Non sono state esportate qui catture, corpi integrali, cookie, token, valori dei parametri o dati identificativi di squadre/persone. Endpoint interni osservati non equivalgono ad API ufficialmente documentate o autorizzate all'utilizzo automatizzato.

## Fonte e copertura

- Host osservato: `ws.mycsi.it`, attribuito a un gruppo DNS coerente (`H01`) mediante hostname, Host e SNI.
- Archivio complessivo: 78 richieste, 77 risposte, nove gruppi di host; **60 risposte JSON HTTP 200** dell'host CSI attribuito.
- L'ispettore paginato ha identificato **20 forme distinte E01–E20 che coprono esattamente le 60 risposte**.
- Operazioni HTTP: **43 GET `/risultati.php`, 10 POST `/risultati.php`, 7 POST `/api2023.php`**. Soltanto due percorsi di script statici, ma più operazioni applicative selezionate da parametri ancora parzialmente sconosciuti.
- Gli identificatori E sono riferimenti **al presente inventario, alla versione dell'ispettore e alla cattura**: non identificatori di API garantiti né stabili dopo nuove catture/normalizzazioni.
- Tutte le risposte osservate sono HTTP 200, ma il codice HTTP **non dimostra** che contenuto, autorizzazioni, filtri o risultati siano semanticamente validi.

## Inventario delle 20 forme

La colonna *stato* distingue evidenza della struttura dal significato applicativo; la corrispondenza con una schermata è ancora ipotesi dove non verificata.

| Forma | Metodo e script | Risposte | Indicazione del JSON osservata | Classificazione |
| --- | --- | ---: | --- | --- |
| E01 | GET `/risultati.php` | 3 | `count`, `filtri`, `login_error`, un oggetto oscurato | Ricerca/conteggio, operazione da identificare |
| E02 | GET `/risultati.php` | 4 | `giornate_list` con 22 chiavi dinamiche; ogni voce ha `DATA_CALENDARIO`, `INCONTRO_AR` e `incontri_list[]` di gare | Calendario/giornate, schema profondo attestato offline (`--large-json`) |
| E03 | GET `/risultati.php` | 4 | `incontro`, `filtri` e metadati di squadra/competizione | Dettaglio incontro, parziale |
| E04 | GET `/risultati.php` | 1 | Liste di sport, società, campionato e girone | Filtri/discovery |
| E05 | GET `/risultati.php` | 2 | `squadra`, `incontri_list[]`, `tabella_info[]` | Dettaglio squadra, parziale |
| E06 | GET `/risultati.php` | 1 | `classifica_list[]` e statistiche squadra | Classifica, parziale |
| E07 | GET `/risultati.php` | 24 | `bpbanner`, `login_error` | Banner; non necessario presumibilmente all'ingestione sportiva |
| E08 | GET `/risultati.php` | 1 | `count`, filtri con valori nulli | Ricerca/conteggio, da identificare |
| E09 | GET `/risultati.php` | 1 | Filtri sport/società; campionato e girone vuoti | Discovery a selezione parziale |
| E10 | GET `/risultati.php` | 1 | Filtri sport/società/campionato; girone vuoto | Discovery a selezione parziale |
| E11 | GET `/risultati.php` | 1 | Filtri sport/società/campionato/girone | Discovery a selezione parziale |
| E12 | POST `/api2023.php` | 1 | `login_error` più array con nome oscurato | Operazione non identificata |
| E13 | POST `/api2023.php` | 2 | `idUMUtente` più campo numerico oscurato | Identità/sessione possibile, non attestata |
| E14 | POST `/api2023.php` | 1 | `umutente`, `CodiceControllo`, `LivelloAccesso`, `isAdmin` | Profilo/accesso, fuori dal perimetro sportivo iniziale |
| E15 | POST `/api2023.php` | 2 | `avvisi`, `menu`, `profilo`, `title` | Menu/configurazione applicativa |
| E16 | POST `/api2023.php` | 1 | `categorie` | Categorie/configurazione |
| E17 | POST `/risultati.php` | 7 | `login_error` e booleano con chiave oscurata | Operazione da identificare |
| E18 | POST `/risultati.php` | 1 | `login_error` e oggetto con chiave oscurata | Operazione da identificare |
| E19 | POST `/risultati.php` | 1 | Due array con chiavi oscurate | Operazione da identificare |
| E20 | POST `/risultati.php` | 1 | `umcomitato_list[]`, `messaggio` | Elenco comitati, parziale |
| **Totale** | | **60** | | |

### Stato della conoscenza

**Osservato:** metodi, script, conteggi, principali chiavi/tipi delle risposte, nomi dei parametri e — dalla cattura invariata — le **etichette statiche** del selettore `action` per le cinque operazioni read-only e lo schema profondo di `giornate_list`. **Non ancora osservato:** formati/date concreti normalizzati, punteggi/stati ufficiali, identità comuni fra Web/mobile, semantica delle operazioni POST, dipendenza di autenticazione.

**Implementato offline:** parser `mobile-api` E02/E03/E05/E06, GET request builder (cinque azioni osservate), client fail-closed, preview calendario legacy `POST /api/v1/admin/integrations/csi/mobile/sync-preview` e Core **generico** con registrazione adapter HOLD, SQL0034 binding/snapshot/import/sync e matcher/apply. **Ancora mancante:** mappa CSI mobile→`normalizedData` completo (anche gare terze), scelta partecipante validata nel snapshot summary, trasporto mobile reale **autorizzato per micro-test B1 ma non ancora cablato/validato** nella porta generica, con guard globale e STOP; non autorizza HTML né sync esteso. Non interpretare i test offline come accesso alla fonte. Non introdurre fallback fra superfici, classifiche con `rank` o qualunque dato la cui ufficialità non sia attestata dalla fonte. Qualunque estensione futura richiede fixture sintetiche e verifiche coerenti col gate F1; il normale percorso di acquisizione Web resta soggetto all'HOLD vigente.

## Principio di aggiornamento documentale

Per ogni scoperta aggiungere **evidenza, data/metodo di acquisizione, livello di confidenza, copertura, limiti e impatto sul mapping**. Aggiornare lo stato della forma esistente anziché duplicare una verità corrente. Conservare la ricognizione precedente come cronologia; revocare esplicitamente conclusioni superate. Mai inserire valori reali, cookie, identificativi utente o una trascrizione integrale della cattura in questa repository pubblica.
