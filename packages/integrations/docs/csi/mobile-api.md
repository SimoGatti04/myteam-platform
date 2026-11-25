# CSI — ricognizione offline della superficie mobile

**Inventario tecnico operativo corrente:** [sezione API CSI](api/README.md), [richieste e risposte](api/contracts.md), [mappatura e verifiche](api/mapping-and-verification.md). Questa pagina rimane la sintesi del reverse engineering; le nuove evidenze devono aggiornare la sezione API senza duplicare contratti divergenti.

**Stato tecnico/decisionale aggiornato 24/11 (decisione B1 21/11):** parser E02/E03/E05/E06 e client mobile read-only fail-closed già presenti; primo verticale legacy preview calendario con provenienza `mobile-api`, classifiche `null` se rank non attestato. **Owner B1 autorizza micro-test reali delle sole API mobile**, con guard PostgreSQL una GET globale alla volta, almeno 1s/default1s, piccoli lotti (iniziale max8) e analisi offline da cache privata, **dopo** preflight del nuovo adapter generic. Nessuna nuova acquisizione Web/HTML, nessuna chiamata non guardata o retry/challenge bypass. Il runtime generic resta attualmente su trasporto HOLD, perciò la decisione non equivale a un test già eseguito.** Il report disponibile è sanitizzato e descrive traffico osservato sull’host `ws.mycsi.it`. Non sono stati aperti payload/catture né riprodotte richieste per preparare questo documento. I nomi di path e parametri qui riportati sono evidenza di osservazione, non contratto API.

## Inventario aggregato osservato

Il primo inventario dell’archivio riporta 78 richieste, 77 risposte e nove raggruppamenti di host; per `ws.mycsi.it` sono state identificate **60 risposte JSON HTTP 200**. La versione aggiornata e paginata dell'ispettore raggruppa **tutte e 60 le risposte in 20 forme E01–E20**: **43 GET `/risultati.php`**, **10 POST `/risultati.php`** e **7 POST `/api2023.php`**. La prima ispezione aveva mostrato soltanto 13 forme per 46 risposte, omettendone altre per limiti di output; **quel raggruppamento e i relativi ID sono superati** e non vanno mescolati con E01–E20 del report attuale.

Nella prima versione dell'estrattore i percorsi erano oscurati come `/{param}`; l'ispezione successiva ha identificato i **due nomi statici di script** `/risultati.php` e `/api2023.php`. Restano deliberatamente oscurati i **valori dei parametri** (compreso `action`) e non è stata verificata la relazione completa fra selettori, operazioni e schermate dell’app. Per questo il report non basta ancora a costruire un client HTTP riproducibile e autorizzato.

## Forme e campi documentati dal report sanitizzato

| Forma | Metodo/path osservato | Campi/struttura osservati | Ignoto importante |
| --- | --- | --- | --- |
| `giornate_list` | GET `risultati.php`, 4 risposte | Oggetto con 22 chiavi dinamiche; ogni voce contiene `DATA_CALENDARIO`, `INCONTRO_AR` e `incontri_list[]` di gare con identità/nomi/loghi, date e ora, campionato, girone e comitato. | Alcuni campi non classificati restano non interpretati; chiavi dinamiche opache. Nessun punteggio, stato o ufficialità viene inferito. |
| `incontro` | GET `risultati.php`, 4 | `CAMPIONATO`, `CG_INDIRIZZO`, `CG_Latitudine`, `CG_Longitudine`, `CG_NOME`, `DATA_CALENDARIO`, `DATA_EFFETTIVA`, `DATA_EFFETTIVA_TEXT`, `ESERCIZIO`, `Girone`, `ICO_FISCHIETTO`, `ICO_VARIAZIONE`, `INCONTRO`, `INCONTRO_AR`, `LINK`, `ORA_EFFETTIVA`, `SQUADRA1`, `SQUADRA1_LOGO`, `SQUADRA1_NOME`, `SQUADRA2`, `SQUADRA2_LOGO`, `SQUADRA2_NOME`, `idUMComitato`. Un oggetto annidato espone anche codici e nomi di società, sport, squadra, campionato, comitato e girone. | `DATA_EFFETTIVA` è la data effettiva della gara e prevale su `DATA_CALENDARIO`, che può essere la data della giornata; `ORA_EFFETTIVA` è l’orario effettivo `HH:MM`. Se manca la data effettiva si usa la data di giornata, senza inventare un orario o una mezzanotte. Altri 13 campi radice (cinque numerici e otto stringhe) sono stati redatti: non si attribuiscono loro punteggio o stato. Significato/ambito degli ID resta da provare. |
| `squadra` | GET `risultati.php`, 2 | `LOGO`, `NOME`, `incontri_list[]` con date, ora, icone, ID/nome/logo delle due squadre; `tabella_info[]` con elementi `{label,value}`. | Dieci campi dell’incontro annidato non sono visibili; non è provato che l’ID gara o squadra coincida con quello HTML. |
| `classifica_list` | GET `risultati.php`, 1 | Oggetti con `CODICE`, `GIOCATE`, `GOLFATTI`, `GOLSUBITI`, `LOGO`, `NOME`, `PAREGG`, `PERSE`, `PUNTI`, `SOCIETA`, `VINTE`; tutti i valori descritti come stringhe. | Nessuna posizione esplicita osservata; non inferire il rank dall’ordine senza prova. Semantica dei codici e schema dei loghi ignoti. |
| Liste filtro/discovery | GET `risultati.php` | Forme elencate per sport, società, campionato, girone e squadra, più `umcomitato_list` (POST). | Campi identificativi e relazioni gerarchiche non completi nel report. |
| Profilo/menu/categorie | POST `api2023.php`, 7 risposte complessive | Forme nominate per profilo utente, menu e categorie; nomi `umutente`, `idUMUtente`, `isAdmin` riportati nel report. | Non sono un contratto per la discovery pubblica; semantica, necessità di sessione e accessibilità non verificate. |
| Altre forme | GET `risultati.php` | `bpbanner` (24 risposte nel report); forma banner/login-error. | Nessuna inferenza funzionale. |
| Forme non risolte | POST `risultati.php`, 9 risposte | Tre forme aggiuntive. | Semantica non determinata. |

## Matrice dei parametri e indizi di sessione

Per le quattro forme `giornate_list`, `incontro`, `squadra` e `classifica_list`, i nomi query comuni osservati sono `action`, `AppVersion`, `CODGRUPPO`, `CODICE_CAMPIONATO`, `GIRONE`, `TACSICodiceComitato`. I valori non sono disponibili e il valore di `action` è ignoto. Inoltre:

- `giornate_list`: `CODICE_SEGRETERIA` compare in 3/4 richieste; quattro nomi query aggiuntivi sono redatti nell’aggregato;
- `incontro`: `INCONTRO` compare in 4/4; altri nomi query sono redatti;
- `squadra`: `CODICE_SQUADRA` e `CODICE_SEGRETERIA` compaiono in 2/2; altri nomi sono redatti;
- `classifica_list`: un nome query aggiuntivo è redatto.

Nei soli 11 GET selezionati non risultano header in uscita `Authorization`, `Cookie` o gli header denominati per API key/token/sessione nel report; `Set-Cookie` è presente in tutte le 11 risposte e compare un ulteriore nome query redatto per richiesta. Ciò **non prova** che login/sessione non servano: header, query, cookie e valori non sono stati correlati alla riuscita o al contenuto. Non includere valori, token o cookie nel repository.

## Mappature osservate, implementazioni offline e limite Core

- `classifica_list` E06 alimenta già i parser `parseMobileStandingRows` e `parseMobileParticipantRows` con `CODICE`/nome/club. Il Core generic deve usare **l'elenco partecipanti verificato per lo scope**, non inventare una classifica rank; `CODICE` mobile non corrisponde automaticamente ai namespace Web/HTML.
- `incontro` E03 e gli incontri E02 alimentano già il parser `mobile/parse.ts` con ID gara, team casa/trasferta, date, orario e venue come campi `present|missing|null|invalid`. Il normalizzatore W10 usa `DATA_EFFETTIVA` come data di programmazione e `ORA_EFFETTIVA` come orario, con `DATA_CALENDARIO` di giornata solo come fallback; il cambio di normalizzazione deve invalidare le snapshot precedenti. Il parser promuove `officialResult` soltanto se sono presenti i due punteggi finali validi **e** il marker esplicito `_RisultatoUfficialeInserito=1`; altre chiavi e la semantica esterna dell'omologazione restano da verificare, e non si può ricostruire automaticamente il match state completo.
- `squadra` è candidata a `CsiTeamDetail`, ma la struttura dei record annidati è incompleta.
- `giornate_list` è parsabile per struttura e gare; resta non mappabile a rank/stato/ufficialità, che la fonte non attesta.

I tipi HTML correnti sono in [`types.ts`](../../src/types.ts); le identità osservate sul web sono trattate come opache da [`ids.ts`](../../src/csi/ids.ts). Non aggiungere `CODICE` a un namespace esistente per convenienza: serve una prova di equivalenza o una namespace mobile separata nel provider, conservando la superficie d’origine. Il modello mobile `MobileCsiSnapshot` e il mapping `mobile/to-snapshot.ts` marcano già `sourceSurface:"mobile-api"`; lo snapshot legacy non è il `normalizedData` completo del Core provider-neutral. Per W10 serve l'adapter che mappi **tutte** le gare e partecipanti del girone, non solo quelle della squadra propria, mantenendo le identità separate da `web-html`.

## Gate prima di una fixture-backed implementation

Occorre ottenere risultati **offline e sanitizzati**, facendo leggere l'archivio grezzo esclusivamente dallo strumento locale sotto controllo dell'operatore, senza copiarlo né condividerlo nel repository:

1. schema completo (chiavi, tipi, nullabilità/cardinalità) di tutte le forme, in particolare le 22 chiavi e le strutture annidate di `giornate_list`, `incontro` e `squadra` e i campi omessi;
2. relazione verificabile fra azione/selettori, path, filtri e risorsa restituita; paginazione, ripetibilità e variazioni di schema;
3. esempi strutturali con valori pseudonimizzati ma coerenti tra risposte, sufficienti a verificare ID di squadra/gara e gerarchia sport→comitato→campionato→girone;
4. semantica di score, date effettiva/programmate, stato e qualunque indicatore di omologazione; in assenza di attestazione esplicita, esito sempre `unknown`/`unmarked`;
5. chiarimento offline del comportamento sessione/cookie e delle condizioni di accesso, senza assumere che l’assenza di un header outgoing equivalga a endpoint anonimo.

**Stato riconsiderato al 21/11/2026:** `mobile/parse.ts` comprende E02/E03/E05/E06, `mobile/discovery.ts` classifica/partecipanti e filtri, `mobile/params.ts` selettori GET osservati, `mobile/client.ts` trasporto protetto e `provider-adapter.ts` connessione alla porta generica. Nel Core l'adapter è registrato **ancora col trasporto HOLD**: il micro-test reale mobile è **autorizzato ma NON RUN** finché il trasporto non usa lo stesso lease PG globale del legacy mobile. La normalizzazione generica W10 per tutte le gare, il summary dei partecipanti e la validazione della fonte CSI restano da completare. Le osservazioni storiche dei campi oscurati restano un limite: un parser non attesta tutti i dati, l'accessibilità o le condizioni d'uso. Nessuna nuova chiamata Web/HTML è autorizzata; le micro-GET mobile restano ammesse solo nei limiti B1/A4-M dopo guard PG e preflight.
