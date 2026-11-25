# CSI mobile — richieste, parametri e schemi di risposta

**Contratti da osservazioni 18–19 novembre, non API pubblica/stabile. Stato/decisione owner 21/11, cooldown aggiornato 24/11:** parser E02/E03/E05/E06 e client read-only locale esistono; Core registra adapter con trasporto **ancora HOLD** fino a integrazione guard PG. **Owner autorizza micro-test reali delle sole API mobile** con limiti B1/A4-M (una GET globale per volta, ≥1s/default1s, fino a 8 per primo lotto, STOP/cache); restano da verificare accessibilità/permessi, completezza e semantica dei campi. **Nessuna nuova acquisizione Web/HTML**; le sezioni originarie sono evidenze storiche di forma, non garanzia di accessibilità attuale. [Inventario E01–E20](README.md).

## Trasporto e selezione delle operazioni

| Proprietà | Evidenza | Limite |
| --- | --- | --- |
| Host | `ws.mycsi.it` | Host dell'app osservato, non garanzia di API pubblica |
| Endpoint sportivo | `GET /risultati.php` | 43 risposte; più operazioni distinte sullo stesso script |
| Endpoint sportivo ausiliario | `POST /risultati.php` | 10 risposte; semantica delle singole operazioni non ricostruita |
| Endpoint applicativo/utente | `POST /api2023.php` | 7 risposte; non necessario presumere che sia parte dell'ingestione sportiva |
| Risposte | `application/json`, HTTP 200 in tutte le 60 | La riuscita HTTP non dimostra la riuscita semantica |
| Selettore | nome query `action` nelle GET sportive | **Etichette statiche osservate e già usate nel builder**: `classifica`, `incontro_list`, `incontro_singolo`, `squadra`, `filtri_list`. Non sono autorizzazione all'uso esterno né prova che una GET anonima sia lecita/funzionante |
| Altri dati query | nomi registrati sotto, valori non riportati | Nomi oscurati/omessi potrebbero avere ruolo tecnico o di sessione |

Le quattro forme sportive avevano nei rispettivi campioni i nomi query `action`, `AppVersion`, `CODGRUPPO`, `CODICE_CAMPIONATO`, `GIRONE`, `TACSICodiceComitato`; la discovery parziale omette livelli non scelti. Le etichette statiche `action` sono state in seguito attestate offline e modellate in `src/csi/mobile/params.ts`, ma **obbligatorietà, valori di contesto, eventuale parametro personale non copiato e reale anonimato** non sono automaticamente dimostrati dall'osservazione.

| Forma | Richieste | Parametri aggiuntivi osservati | Parametri con nome oscurato | Corpo richiesta |
| --- | ---: | --- | ---: | --- |
| **E02, giornate** | 4 | `CODICE_SEGRETERIA` in 3/4 | 4 occorrenze | GET, nessun form o corpo JSON con chiavi osservate |
| **E03, incontro** | 4 | `INCONTRO` in 4/4 | 4 occorrenze | GET, nessun form o corpo JSON con chiavi osservate |
| **E05, squadra** | 2 | `CODICE_SEGRETERIA` e `CODICE_SQUADRA` in 2/2 | 2 occorrenze | GET, nessun form o corpo JSON con chiavi osservate |
| **E06, classifica** | 1 | Nessuno oltre ai sei nomi comuni | 1 occorrenza | GET, nessun form o corpo JSON con chiavi osservate |

I conteggi oscurati sono aggregati e **non** forniscono i nomi dei campi. Non è verificato che corrispondano allo stesso parametro in tutte le richieste. Nessun valore deve essere ricostruito per tentativi, indovinato o pubblicato nella repository.

## Schema: E02, calendario / giornate

- Richiesta osservata: GET `/risultati.php`, quattro risposte.
- Risposta: `filtri`, `giornate_list`, `login_error` e ulteriori campi oscurati. `giornate_list` è un oggetto con **22 chiavi dinamiche**; ciascuna è associata a un oggetto.
- **Limite della prima ispezione (storico, superato in parte):** tutte e quattro le risposte E02 superarono il limite iniziale 64 KiB; l'analisi offline successiva ha ricostruito la struttura delle 22 chiavi di giornata, ciascuna con `DATA_CALENDARIO`, `INCONTRO_AR` e `incontri_list[]`. `parseMobileMatchdays` è ora implementato. Restano ignote la semantica completa di alcune chiavi, la copertura integrale dello scope e l'ufficialità; non attribuire alla prima limitazione l'assenza di dati nella fonte.
- Le **22 chiavi dinamiche rimangono opache** (non necessariamente numeri di giornata); l'annidamento giornate→`incontri_list[]` è conosciuto e parsato, ma completezza, paginazione e interpretazione temporale richiedono ancora evidenze di scope/campo. La presenza di risultati nel parser richiede comunque marker esplicito, non una deduzione dai titoli.
- **Gate residuo:** su evidenza offline lecita verificare semantica/completezza dello scope, ID univoci e provenienza delle date; la struttura fondamentale E02 è stata ricostruita offline e implementata in `mobile/parse.ts`, non va rifatta. Restano non dimostrati contenuti sportivi non classificati e qualità per tutti i comitati/gironi. nuova osservazione locale.

## Schema: E03, dettaglio incontro

- Richiesta osservata: GET `/risultati.php` con nome query `INCONTRO`, quattro risposte.
- Oggetto `incontro`: `CAMPIONATO`, `CG_INDIRIZZO`, `CG_Latitudine`, `CG_Longitudine`, `CG_NOME`, `DATA_CALENDARIO`, `DATA_EFFETTIVA`, `DATA_EFFETTIVA_TEXT`, `ESERCIZIO`, `Girone`, `ICO_FISCHIETTO`, `ICO_VARIAZIONE`, `INCONTRO`, `INCONTRO_AR`, `LINK`, `ORA_EFFETTIVA`, `SQUADRA1`, `SQUADRA1_LOGO`, `SQUADRA1_NOME`, `SQUADRA2`, `SQUADRA2_LOGO`, `SQUADRA2_NOME`, `idUMComitato`.
- Tipi osservati per i campi nominati: prevalentemente stringhe; `ESERCIZIO` e `idUMComitato` numeri.
- La **prima** analisi ometteva 13 chiavi E03 (5 numeriche/8 stringhe). La successiva mappatura di `mobile/parse.ts` riconosce `Risultato_finale_squadra1`, `Risultato_finale_squadra2` e `_RisultatoUfficialeInserito` per un `officialResult` condizionato. **Non** dedurre da ciò che i marcatori, i cartellini, l'intero referto o la semantica server dell'omologazione siano completamente verificati.
- È inoltre visibile un oggetto di metadati con `CodiceSocieta`, `CodiceSport`, `CodiceSquadra`, `Girone`, `LogoSquadra`, `NomeCampionato`, `NomeComitato`, `NomeGirone`, `NomeSocieta`, `NomeSport`, `NomeSquadra`, `TACSICodiceComitato`, tutti stringhe. Utile come indizio di collegamento tra risorse, non come prova di equivalenza con gli ID del sito.
- Date/orari: formati, fuso e differenza fra programmato/effettivo **non verificati sui valori**. Non convertire in timestamp o normalizzare senza test.

## Schema: E05, dettaglio squadra

- Richiesta osservata: GET `/risultati.php` con `CODICE_SQUADRA` e `CODICE_SEGRETERIA`, due risposte.
- `squadra` contiene `LOGO` e `NOME` (stringhe).
- `squadra.incontri_list[]`: elementi con `DATA_CALENDARIO`, `DATA_EFFETTIVA`, `ORA_EFFETTIVA`, `ICO_FISCHIETTO`, `ICO_VARIAZIONE`, `INCONTRO`, `INCONTRO_AR` e ID/nomi/loghi `SQUADRA1`/`SQUADRA2`. Ulteriori **10 chiavi oscurate** per elemento osservato: 3 numeriche, 7 stringhe.
- `squadra.tabella_info[]`: elementi con `label` e `value`, entrambi stringhe. Non attribuire semantica ai valori non acquisiti.
- Gate: verificare identità opache, eventuali punteggi/status per incontro, copertura e nullabilità prima di mappare a `CsiTeamDetail`.

## Schema: E06, classifica

- Richiesta osservata: GET `/risultati.php`, una risposta.
- `classifica_list[]`: `CODICE`, `GIOCATE`, `GOLFATTI`, `GOLSUBITI`, `LOGO`, `NOME`, `PAREGG`, `PERSE`, `PUNTI`, `SOCIETA`, `VINTE`.
- **Tutti i campi nominati risultano di tipo JSON `string`**, comprese le statistiche numeriche: ogni conversione deve validare formato, range, valori mancanti e stringhe non numeriche.
- Nessun campo di posizione esplicita osservato nella lista. Non assegnare `rank` semplicemente per ordine né creare zero per statistiche mancanti. Un eventuale oggetto dinamico radice riporta statistiche stringa, ma non chiarisce la posizione.
- Identità: `CODICE` e `SOCIETA` non equivalgono automaticamente a namespace HTML.

## Filtri, comitati e risposte secondarie

Gli oggetti `filtri` comprendono nomi `CODGRUPPO`, `CODICE_SQUADRA`, `GIRONE`, `TACSICodiceComitato` e `idUMComitato`; alcuni possono essere `null` nelle selezioni parziali. Liste filtrate di sport, società, campionati e gironi sono state osservate in E04/E09–E11, con elementi che includono `Text` e una chiave oscurata. E20 (POST `/risultati.php`) comprende `umcomitato_list[]` con `TACSICodiceComitato`, `Text` e `Type`, più campi oscurati. Non risulta un contratto verificato completo per la discovery combinata e non si deve hardcodare una gerarchia inesistente.

E07 (`bpbanner`, 24 risposte) e E12–E19 non sono stati qualificati come necessari per le risorse sportive iniziali. Alcune forme sono associate a menu/identità; non copiarne automaticamente logica di autenticazione o sessione nella libreria CSI.

## Indizi sull'autenticazione, NON verifica di anonimato

Per i soli **11 GET E02/E03/E05/E06**, l'analizzatore segnala zero richieste con header `Authorization`, `Cookie`, API-key header, auth-token header o session-header. Tutte le **11 risposte presentano `Set-Cookie`**. È presente almeno un nome query oscurato per richiesta nei rispettivi riepiloghi. Il campo `login_error` compare in più risposte, ma il suo valore/semantica non sono noti.

Ne consegue unicamente che **l'analisi di questi header non ha identificato credenziali in uscita nelle categorie cercate**. Non prova che l'endpoint sia pubblico, che i parametri non contengano credenziali, che l'app non usi identità applicativa o che una richiesta nuova senza sessione riceva contenuto valido. Nessun token/cookie deve essere esposto o falsificato.

Per la verifica con `auth fittizia`, usare esclusivamente **mock o transport stub offline**: non inviare credenziali inventate, impersonazioni o tentativi di bypass al servizio esterno.

## Checklist per completare il contratto

- [x] Associare le cinque etichette statiche del selettore `action` alle forme sportive, con inventario sanitizzato e implementazione builder in `src/csi/mobile/params.ts`; **non è un test di accesso reale**.
- [ ] Classificare, **senza rivelarli**, i nomi dei parametri oscurati per dipendenze tecniche, identificatori e possibili credenziali.
- [ ] Definire obbligatorietà, nullabilità, tipi e vincoli delle query per ciascuna operazione; nessun campo inventato.
- [x] Completare offline la struttura E02 `giornate_list` sufficiente al parser (`sourceSurface`, chiavi giornata opache, `DATA_CALENDARIO`, `INCONTRO_AR`, `incontri_list[]`) e fixture sintetiche; rimangono chiavi/semantiche non classificate, completezza dello scope e ufficialità non attestate.
- [ ] Chiarire i campi ancora oscurati di `incontro`/`incontri_list`: risultati, status, eventi solo se verificati.
- [ ] Verificare mapping di ID per sport/comitato/campionato/girone/squadra/incontro e stagioni.
- [ ] Verificare il contratto con fixture sintetiche e poi, **solo se autorizzata**, una singola prova live senza sessione, con stop immediato su controllo di accesso.
