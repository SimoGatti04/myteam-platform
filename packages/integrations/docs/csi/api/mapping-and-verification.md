# CSI mobile — mappatura per MyTeam e verifiche

**Dossier di evidenze e piano di verifica CSI mobile.** Osservazioni 18–19 novembre; **decisione owner B1 aggiornata 21/11**: parser/discovery/client e adapter generic con boot HOLD esistenti, Core SQL0034 offline; mapping gare terze/snapshot partecipanti e guard mobile del boot da completare. **Micro-test reali delle sole API mobile autorizzati dopo preflight**: una richiesta globale per volta, min1s/default1s, nessun tetto numerico per campagna, salvare risposta lecita privata e analizzare offline, STOP su blocco/anomalia. HTML/Web resta senza nuove acquisizioni, nessun crawler/retry/bypass. La decisione non prova ancora la fonte reale.

## Obiettivo e confini architetturali

Un solo provider logico `csi`, sorgenti interne `web-html` e `mobile-api`, con **provenienza distinta**. Il modulo `packages/integrations` è responsabile di acquisizione/parsing/mapping puro; il Core applica binding, precedenze, idempotenza, persistenza, audit e pubblicazione. Non creare un secondo provider, non aggiungere route CSI-specifiche permanenti al Core e non dipendere dal funzionamento di menu, profili o banner dell'app.

Il vecchio `CsiSnapshot` e `CoreCsiSnapshotV1` sono documentati nel [tipo legacy](../../../src/types.ts) e nel [mapping legacy](../../../src/csi/core-mapping.ts). **Il modello mobile corrente ha già `sourceSurface:"mobile-api"`**, reference `csi-mobile-api:incontro_list:<...>` e `provider-adapter.ts`; l'import Core generic richiede `normalizedData` W10 per TUTTE le gare del girone. Non unificare namespace Web/mobile senza prova.

## Risorse richieste dal servizio

Questa matrice registra **candidati di mapping**, non capacità già implementate. `P0` = necessaria per la prima acquisizione strutturata, `P1` = approfondimento condizionato a evidenze.

| Risorsa MyTeam | Sorgente/forma candidata | Campi utili osservati | Stato / blocco | Priorità |
| --- | --- | --- | --- | --- |
| Discovery comitati, discipline, campionati e gironi | E20 + E04/E09–E11, `filtri` | `TACSICodiceComitato`, `idUMComitato`, `CODGRUPPO`, `GIRONE`, liste `Text` | Gerarchia, chiavi delle liste e selettori da attestare; non hardcodare | P0 |
| Identità squadra | E05, E06, metadati E03 | `CODICE_SQUADRA`, `CodiceSquadra`, `CODICE`, nomi, logo, società | Namespace e uguaglianza tra codici da validare; non usare il solo nome | P0 |
| Calendario / giornate | E02 | `giornate_list` con 22 chiavi dinamiche | Deep shape non disponibile: limite inspector 64 KiB; non mappabile ora | P0 |
| Gara / partecipanti | E03, E05.`incontri_list` | `INCONTRO`, `SQUADRA1`/`SQUADRA2` e nomi/loghi | Identificativi da legare ai codici squadra; stati sconosciuti | P0 |
| Data, ora e luogo gara | E03, E05 | `DATA_CALENDARIO`, `DATA_EFFETTIVA`, `ORA_EFFETTIVA`, `CG_NOME`, indirizzo/coordinate | Formati, fuso, validità e differenza effettiva/programmazione da provare | P0 |
| Classifica | E06 | Punti, vittorie, pareggi, sconfitte, gol, gare (come stringhe) | Validare numeri; **rank assente** nel report; `CoreCsiSnapshotV1.standings.rows.rank` richiesto, quindi HOLD del mapping completo | P0 |
| Punteggi e stato partita | Campi non classificati E03/E05 oppure strutture E02 | **Nessun campo punteggio/stato attestato** dal report sanitizzato | Non inventare score, 0-0, `completed` o `official` | P0 per disponibilità dei risultati, attualmente HOLD |
| Informazioni squadra aggiuntive | E05.`tabella_info` | Coppie `label`/`value` | Significato dei label/value non noto | P1 |
| Eventi di gara, marcatori, cartellini | Nessuna evidenza diretta verificata | — | Non dichiarare supportati; estendere soltanto se realmente pubblicati | P1 |
| Menu, profilo, banner | E07, E12–E16 | Dati di presentazione/autenticazione | Non necessari nel mapping sportivo corrente senza prova contraria | Fuori scope iniziale |

## Sequenza di lavoro

### F0 — Catalogo versionato e gap analysis (avviata)

- [x] Archiviare i metadati sanitizzati di 60 risposte in 20 forme e distinguere i due script.
- [x] Associare E02/E03/E05/E06 alle principali categorie di dati.
- [x] Inventariare i nomi dei parametri sportivi osservati.
- [ ] Completare le operazioni POST utili alla discovery (non assumere che siano necessarie).
- [ ] Documentare per ogni operazione un contratto di campi richiesti/optional, tipi/nullabilità, errori, eventuale paginazione e revisione della fonte.
- [ ] Associare una prova leggibile a ciascuna conclusione, senza pubblicare dati grezzi.

### F1 — Chiusura dei contratti offline dalla cattura esistente

Le analisi devono essere eseguite in locale e sotto controllo dell'operatore, **senza inviare nuove richieste, senza replay e senza esportare la cattura grezza**.

- [x] Recuperare il **valore del selettore `action`** associato a ciascuna risorsa: sono etichette statiche di funzione (`classifica`, `incontro_list`, `incontro_singolo`, `squadra`, `filtri_list`), non credenziali, ricavate dalla cattura invariata con uno strumento locale offline che stampa solo nomi di parametri e classificazioni.
- [x] Classificare i nomi di query aggiuntivi: nelle 43 GET sportive non risultano header in uscita di sessione/autorizzazione, ma **ogni richiesta capturata include un parametro di identificazione personale**. Il client implementato lo esclude sempre e rifiuta di inviare credenziali; la prova live anonima è descritta sotto.
- [x] Ottenere uno schema profondo di `giornate_list` con l'opzione locale `--large-json`: oggetto a 22 chiavi dinamiche; ogni voce contiene `DATA_CALENDARIO`, `INCONTRO_AR` e `incontri_list[]` di gare con gli stessi campi osservati in E03 (identità, nomi, loghi, data/ora, campionato, girone, comitato), più campi non classificati. Le chiavi dinamiche restano opache e non vengono interpretate come numeri di giornata.
- [ ] Classificare i campi occultati del dettaglio gara/squadra: tipo, semantica sportiva, eventuale punteggio/stato, nullabilità.
- [ ] Verificare localmente correlazioni referenziali tra ID di comitato/competizione/girone/squadra/incontro, senza esportare gli identificatori.
- [ ] Separare errore di rete, JSON valido ma applicativamente fallito, risultato vuoto e dato mancante.

**Evoluzione F1:** l'ispettore locale supporta `--large-json` e `--show-action-label`; il checkpoint iniziale del 18/11 (63 test sintetici) precede l'estrazione offline successiva: le cinque etichette statiche `action` e la shape fondamentale E02 sono **già documentate** e usate in `mobile/params.ts`/`parse.ts`. Rimangono classificazioni di altri parametri e campi mancanti, condizioni d'uso e verifica reale; non ripetere una vecchia fase come se non fosse stata completata. Lo schema profondo di E02 è stato attestato e non è stata fatta alcuna richiesta provider.

**Gate F1:** contratto sufficientemente completo di almeno un'operazione P0 per costruirne fixture, selector e validazioni **senza inventare valori né ignorare campi tecnici sconosciuti**.

#### Matrice del gate F1 — evidenza → fixture → parser/test

| Area | Evidenza disponibile (sanitizzata) | Evidenza da verificare localmente | Fixture/test ammessi dopo verifica | Criterio di chiusura |
| --- | --- | --- | --- | --- |
| E02 `giornate_list` | Quattro risposte, oggetto con 22 chiavi opache; struttura `DATA_CALENDARIO`, `INCONTRO_AR`, `incontri_list[]` **già ricostruita offline e parsata**. | Verificare **completezza dello scope, ID stabili, nullabilità e significato dei campi non classificati**, senza cattura raw o nuovi GET; non inventare un numero giornata dal nome della chiave. | Fixture **sintetica** derivata soltanto dallo schema verificato; test per struttura valida, campi mancanti/null, forma malformata e collezione vuota esplicitamente osservata. Un errore o schema incompleto deve fallire, non produrre una lista vuota. Parser E02 implementato (F2-B) sullo schema profondo attestato offline: forma invalida, chiavi duplicate o gare duplicate fermano l'import. | Schema sufficiente a distinguere risposta completa, vuota e invalida e a collegare le gare senza inferenze; test offline riproducibili. F1 resta HOLD per valori/selettori non documentati e per qualunque dato non attestato. |
| Selettore `action` e query | Etichette statiche attestate per le cinque operazioni GET read-only; un parametro di identificazione personale è presente in tutte le richieste capturate e viene escluso dal client. Sono osservati nomi di parametri comuni e nomi aggiuntivi redatti, senza semantica/obbligatorietà verificata. Gli header in uscita osservati non dimostrano che l'accesso anonimo sia sufficiente. | Per ogni forma candidata, classificare localmente il selettore come etichetta statica o dato sensibile; chiarire i nomi query redatti e i requisiti di sessione senza esporre valori o segreti. L'associazione operazione→selettore deve essere verificabile sulla cattura, non ricostruita per tentativi. | Non aggiungere fixture con valori reali. Una volta approvato uno schema condivisibile, usare descrittori sintetici con placeholder e testare che selettore/parametri mancanti o non classificati blocchino la costruzione della richiesta. Il client mobile read-only esiste offline; l'accesso runtime resta HOLD fuori dai limiti B1/A4-M. | Valori/uso sufficientemente classificati e condivisibili oppure custoditi fuori dal repository pubblico con approvazione operativa; requisiti dei parametri noti; test offline del contratto. Nessuna chiamata runtime è autorizzata da questo gate fuori da B1/A4-M. |
| E03 `incontro`, E05 `squadra`, E06 `classifica_list` | Parser E03/E05/E06 e partecipanti E06 già presenti; `mobile/parse.ts` riconosce punteggio ufficiale **solo con marker `_RisultatoUfficialeInserito=1`** e numeri validi. | Chiarire la validità reale del marker, scope e ID; **nessun rank** da E06, marcatori/cartellini non attestati, non dedurre altro status/ufficialità. | Mantenere i test sintetici esistenti; ampliare solo quando una nuova evidenza sanitizzata giustifica il campo e la semantica. | Il PASS F2-A dimostra il comportamento del parser sintetico, non chiude F1 né autorizza trasporto, runtime o mapping Core. |

### F2 — Riproduzione simulata e parser puro, nessuna rete

- Preparare **fixture JSON sintetiche** che riproducano forme/tipi/nullabilità osservati, non copiate dalla cattura privata. Correlare identificatori fittizi coerenti tra risorse.
- **F2-A/F2-B implementati:** parser E02/E03/E05/E06, client HTTP read-only fail-closed, action label statiche osservate e conversione parziale verso lo snapshot legacy. La shape dei parametri personali, l'accesso realmente anonimo, alcuni campi/officiality e la copertura di gruppo **restano incompleti**; il gate F1 non è certificazione esterna.
- Le successive estensioni F2 devono limitarsi a risorse con shape verificata e restare isolate dall'acquisizione HTTP e dal parser HTML. Sono ammesse porzioni incrementali (per esempio metadati squadra/luogo prima del calendario completo), ma mai proiezioni incomplete promosse a dato verificato.
- Usare uno **stub HTTP** o una server simulation locale per controllare costruzione della richiesta, parametri, parsing, errori e caching. Per testare l'autenticazione usare **credenziali artificiali solo nel mock**, senza inviarle a CSI.
- Testare errori: stringhe numeriche valide/invalide, date e zone non interpretabili, ID mancanti/collidenti, record duplicati, array vuoti, body grande, chiavi dinamiche, schema drift, errore applicativo in HTTP 200, `null`, risultato ufficioso, evidenze di omologazione assenti, priorità degli override admin.
- Nessuna richiesta di rete e nessuna dichiarazione di conformità live solo perché i test su fixture passano.

**Gate F2:** parser deterministici, copertura test e mapping attestato delle sole informazioni esposte; per i campi P0 ancora sconosciuti lo stato resta HOLD.

### F3 — Verifica reale controllata API mobile (autorizzata B1, ancora da eseguire)

La restrizione totale del 16/11 era una precauzione successiva al 403 del **sito Web**; **decisione owner B1 del 21/11, cooldown aggiornato il 24/11** autorizza ora esclusivamente micro-test GET delle **API mobile** per discovery e dati di competizioni/squadre/partite d'interesse, rispettando l'accesso consentito. **Nessuna nuova richiesta Web/HTML**. Prima del primo GET collegare e collaudare la guardia PG globale su TUTTI i percorsi, verificare hostname/operazione e campo non personale, scope scelto, limiti HTTPS/redirect/size e nessun tetto per campagna, ≥1s/default1s, zero concorrenti/retry. Il Web storico resta nel provider CSI unico. Se il servizio blocca o richiede credenziali non consentite, stop e BLOCKED senza aggiramenti.

Una volta superati i gate, proporre un test in lettura, **seriale e con numero/intervallo di chiamate prefissati**: una singola operazione sportiva alla volta, senza concorrenza, retry automatici, scansioni o fallback nascosti. Prima prova legittima **senza cookie o login**, con risposta valutata per contenuto oltre che HTTP; successivamente solo i casi ammessi esplicitamente. Arresto immediato su 401/403/429, rate-limit, challenge, `Retry-After`, redirect anomalo, errore applicativo o segnale che occorra autenticazione. Non aggirare blocchi, non impersonare sessioni e non usare token inventati contro il server reale.

**Importante:** `auth fittizia` è un concetto valido per F2 (mock locale), **non** un metodo di accesso al server CSI. Un 200 ottenuto nella vecchia cattura con un possibile parametro di sessione non prova che una nuova chiamata anonima riuscirà.

### F4 — Integrazione nel provider `csi`

**Codice già presente:** Core provider-neutral SQL0034 con registry/boot `createCsiMobileHoldTransport()`, binding, matching e apply official-only. **DA FARE:** normalizer mobile→`normalizedData` dell'intero girone incluse gare terze, partecipanti nel summary/selector D2, fix FK home/away, trasporto API mobile che riusa il guard PG globale già presente, stubs offline e **micro-test reali B1 autorizzati** dopo preflight, con capture lecita privata/manifest/diff offline. Non reintrodurre Web HTML come fallback o secondo provider. Pubblicare risultati solo con ufficialità e categoria supportata realmente attestata.

## Evidenze e criteri di completamento

Per ogni operazione registrare: ID di inventario, nome logico, metodo/path, nomi dei parametri e loro status di obbligatorietà, eventuale necessità di sessione, condizioni HTTP e di errore applicativo, JSON schema e mapping campo per campo, fixture/test associati, verifica no-auth se autorizzata, budget/provenienza dell'ultima prova, gate PASS/HOLD. I dati grezzi e i valori di sessione non devono mai essere necessari per leggere questa documentazione pubblica.

I risultati dei test sintetici non chiudono automaticamente i gate di accesso esterno o ufficialità della fonte.

### Checkpoint F2-A — parser mobile puro (18 novembre 2026)

Implementazione isolata e **solo offline** per le forme sintetiche E03 `incontro`, E05 `squadra` ed E06 `classifica_list`: nessun client/HTTP, replay o integrazione Core. I test verificano campi mancanti/null/invalidi, numeri non validi, duplicati e limiti di array; liste con righe malformate o ID duplicati falliscono senza sembrare liste vuote. Punteggi, stato ufficiale e rank non vengono inferiti. Identità `mobile-team-code` resta confinata al modulo mobile.

Esito corrente: parser mobile e conversione snapshot coperti da test sintetici offline (suite mobile 36/36 PASS, suite package 230 PASS / 0 FAIL / 1 SKIP il 19 novembre 2026), typecheck e build del package PASS. I test attestano solo comportamenti sintetici, non i contratti live. **F1 e F4 restano HOLD; F3 è autorizzata B1/A4-M ma NON RUN.**

### Checkpoint F1/F2 — client mobile read-only (19 novembre 2026)

- **Selettori:** le 43 GET `/risultati.php` della cattura invariata si raggruppano per etichetta `action` in cinque operazioni read-only (`classifica`, `incontro_list`, `incontro_singolo`, `squadra`, `filtri_list`). Sono nomi di funzione del provider, non credenziali.
- **E02 `giornate_list`:** schema profondo attestato offline. L'oggetto esterno ha chiavi dinamiche conservate come opache; ogni voce porta `DATA_CALENDARIO`, `INCONTRO_AR` e una lista di gare con identità/nomi/loghi delle squadre, date/ora e riferimenti di campionato/girone/comitato. Restano ignoti alcuni campi numerici e stringa non classificati: il parser non li interpreta. Il punteggio viene mappato solo con il marker esplicito `_RisultatoUfficialeInserito = 1` e valori interi validi; `calendarStatus` resta `unmarked` e la classifica resta `null` perché la fonte non pubblica il rank.
- **Anonimato:** nelle richieste capturate non compaiono header di cookie/autorizzazione/sessione, ma è presente un parametro di identificazione personale. Il client non lo costruisce mai, non invia cookie né header di autorizzazione, e non accetta input di sessione.
- **Prova live autorizzata:** una GET anonima dell'operazione di classifica verso l'host mobile osservato ha restituito HTTP 200 `application/json` (2 903 byte, ~0,5 s) con le chiavi attese (`classifica_list`, `filtri`, `login_error`, intestazioni di competizione), `login_error` nullo e classifica non vuota. Una seconda operazione, seriale e oltre 60 s dopo, è stata inviata per validare la forma calendario; il suo esito sanitizzato non è stato registrato dall'esecutore, quindi **non viene dichiarato**. Nessun retry, nessuna credenziale, nessun parametro personale.
- **Gate aggiornato:** E02 non è più HOLD per lo schema. Restano aperti: mapping Core (rank/status/ufficialità non attestati), equivalenza d'identità Web/mobile, semantica dei campi non classificati e condizioni d'uso del servizio.
