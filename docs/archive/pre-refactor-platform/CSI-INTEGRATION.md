# Integrazione CSI — strategia e gate

**Aggiornato:** 7 novembre 2026. **Stato:** architettura APPROVATA; integrazione in I7 NON IMPLEMENTATA e accesso live NON VALIDATO. Nessuna richiesta CSI è stata eseguita per questa decisione. L’approvazione qui registrata riguarda la policy di progetto: non attesta autorizzazioni del gestore, conformità dei termini né accessibilità corrente.


## Binding Core/Admin — contratto e limiti (7 novembre 2026)

Il parser HTML recuperato da S9A e il DTO Core sono due contratti distinti; non vanno collegati per somiglianza nominale. Il parser S9A espone `runCsiSync().snapshot` con `sourceId`, `locator.url`, `parserProfile`, `fetchedAt`, `CsiMatch.resultStatus/statusHints` e `standingsStatus`. Il contratto Core richiede `sourceId: "csi"`, `parserVersion`, `sourceReference`, `observedAt`, `seasonId`, `competitionId`, `teams`, `matches` e `standings`.

Prima di implementare un adapter occorrono binding espliciti e testati: `locator.url` può essere la provenienza (`sourceReference`) e `fetchedAt` il tempo di osservazione (`observedAt`), mentre `parserProfile` può essere tradotto in `parserVersion` solo dopo averne fissato la semantica/versione; season e competition richiedono una configurazione/associazione amministrativa esplicita, perché non sono ricavabili dai campi elencati del parser. La conversione di `resultStatus/statusHints` e `standingsStatus` in `official`, `provisional`, `unmarked` o `unknown`, nonché di stato/data/identità di ciascuna gara e squadra, resta da definire a partire dalle definizioni effettive S9A e da fixture verificabili. Non promuovere mai `unmarked`/`unknown` a ufficiale. Nessun adapter o fetch live è incluso in questa slice.

Il binding Core/Admin presente accetta un payload client per la sola preview manuale. `sourceId`, `parserVersion`, `sourceReference`, `observedAt`, ID esterni e stati `official`/`provisional` sono dichiarazioni non verificate: un token con scope generale `platform:admin` non prova provenienza CSI. La preview è sempre `manualReviewOnly: true` e `applicable: false`; `/apply` risponde `409 csi_trusted_adapter_required` senza scrivere identità, squadre, gare, risultati, standings, provenance o audit CSI. Restano utilizzabili gli ingressi manuali Core già esistenti, sotto la loro semantica e audit admin; non sono promossi a fonte CSI. `unmarked`/`unknown` non sono ufficiali.

La preview rifiuta `observedAt` più vecchio di 24 ore o oltre 5 minuti nel futuro (limiti di plausibilità, non frequenza di sincronizzazione) e scade dopo 15 minuti; nessuno scheduler è implementato. In assenza di adapter verificato non esiste un percorso CSI di auto-creazione e quindi non c'è race CSI-vs-manual né attribuzione di `matches.is_official` derivata da `calendarStatus`. Quando un adapter sarà autorizzato, dovrà derivare l'ufficialità di gara dalla competizione/Core, senza usare il livello di verifica del calendario come proxy; match esistenti, conflitti/alias ambigui e override prioritari dovranno essere gestiti in review. Nessuna scrittura alle proiezioni pubbliche e nessuna deduzione di presenze/minuti.

## Decisione approvata

In produzione, acquisire dati CSI con richieste HTTP dirette, sporadiche e solo quando necessarie, alle pagine HTML Live pubblicamente accessibili; analizzarle con il parser HTML già esistente e passare i risultati ai servizi Core per sincronizzazione automatica controllata. La pipeline e le evidenze di S2–S3C/S3D sono la base da recuperare e completare, non un progetto da rifare da zero.

Sono esclusi parsing/import di PDF e ulteriori ricerche di API, JSON, PHP o AJAX, salvo nuova evidenza tecnica concreta, verificabile e documentata. Un’eventuale API ufficiale più robusta potrà sostituire l’HTML solo dopo averne verificato disponibilità e idoneità; non è prerequisito per procedere con i gate HTML.

L’approvazione interna non sostituisce la verifica dei diritti di accesso e delle condizioni applicabili. Prima di qualunque accesso live occorre verificare che sia consentito e rispettare robots.txt, termini e limiti del servizio. Vietati aggiramenti di controlli d’accesso, challenge o misure anti-bot. Se accesso o conformità non sono verificabili, non effettuare richieste e fermare il gate live.

## Sincronizzazione guidata dagli eventi

- Alla configurazione di una competizione: sincronizzazione iniziale del calendario e delle informazioni approvate per le squadre iscritte/loghi, solo se il gate di accesso è superato.
- In seguito: controlli sporadici del calendario, senza polling frequente. Variazioni attendibili si applicano automaticamente tramite il dominio, con provenienza/storico e notifica agli amministratori; associazioni o variazioni ambigue richiedono revisione admin.
- Alla conclusione di una gara: attendere il minimo configurato, poi controllare in modo mirato quella partita. Un risultato non ufficiale va etichettato come provvisorio/ufficioso e può essere aggiornato; continuare i controlli fino a quando la fonte lo marca ufficiale/omologato, quindi interromperli.
- Se l’ufficialità non arriva entro il limite configurato di durata o tentativi, avvisare gli amministratori e fermarsi. In caso di errore di rete, usare backoff e limiti di retry; niente raffiche, overwrite o tentativi aggressivi.

Intervalli, attesa minima e limiti massimi sono soglie operative configurabili da finalizzare in base all’approvazione esistente. Non sono fissati valori numerici in questa specifica. Lo scheduler deve essere dietro feature flag e kill switch; ogni esecuzione deve essere limitata per timeout, dimensione della risposta e numero di richieste e deve lasciare log diagnostici senza esporre dati non necessari.

## Riconciliazione e invarianti

La priorità per singolo campo è **override esplicito admin > CSI ufficiale/omologato > CSI ufficioso/provvisorio > app iOS**, coerente con [ADR-0008](../../decisions/ios/ADR-0008-platform-sync-and-source-hierarchy.md). L’autorità locale/offline dell’app iOS per il lavoro sul campo resta distinta dalla riconciliazione dei dati condivisi nel backend. Gli inserimenti ordinari admin non sono override impliciti.

Ogni applicazione passa dai servizi di dominio condivisi: mai scrivere direttamente nelle proiezioni pubbliche. Richiedere idempotenza, matching su identità stabili con gestione esplicita delle ambiguità, provenienza e timestamp per dato, audit e revisioni concorrenti; nessuna fixture duplicata. Una sincronizzazione non pubblica automaticamente dati o modifiche se la policy di pubblicazione non lo consente.

Non dedurre presenze, partecipazione o minuti da distinta, convocazione o rosa CSI. Per una partita storica conclusa, l’admin può selezionare manualmente giocatori registrati anche successivamente: non bloccare la correzione per la data di registrazione. La distinta resta distinta dai fatti statistici.

## Stato e percorso di esecuzione

Il parser S3C è stato recuperato nel candidato S9A; il Core/Admin è presente in questo worktree candidato. I due non sono integrati: il DTO Core non viene riempito per supposizione e nessun fetch CSI live è stato eseguito.

1. Mantenere separati i candidati S9A parser e Core/Admin finché non sono definiti e verificati i binding descritti sopra; nessun merge dei candidati fa parte di questa slice.
2. Implementare in una slice successiva un adapter con fixture che leghi fonte, timestamp, parser version/profile, season/competition e identità normalizzate; status `unmarked`/`unknown` deve restare non ufficiale.
3. Superare test PostgreSQL 16, auth, rollback, idempotenza, revisioni e flussi end-to-end dell’adapter prima di considerare completata l’integrazione. Il candidato Core/Admin corrente ha superato `pnpm check` e la suite PostgreSQL 16 isolata; ciò non certifica l’adapter o l’intero flusso.
4. Eseguire il gate autorizzativo/accesso prima di qualunque richiesta live. Pianificazione event-driven, scheduler e fetch live sono esclusi dalla slice corrente.
5. Pubblicazione e deploy restano soggetti ai gate QA e alle autorizzazioni operative; questa specifica non autorizza deploy o richieste live.

La policy è APPROVATA. Il candidato Core/Admin è **IMPLEMENTATO E TESTATO localmente**; l’adapter parser-Core è **NON IMPLEMENTATO**, l’integrazione end-to-end **NON COMPLETATA** e l’accesso live **NON VALIDATO**.
