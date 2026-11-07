# Integrazione CSI — strategia e gate

**Aggiornato:** 7 novembre 2026. **Stato:** architettura APPROVATA; integrazione in I7 NON IMPLEMENTATA e accesso live NON VALIDATO. Nessuna richiesta CSI è stata eseguita per questa decisione. L’approvazione qui registrata riguarda la policy di progetto: non attesta autorizzazioni del gestore, conformità dei termini né accessibilità corrente.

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

La priorità per singolo campo è **override esplicito admin > CSI ufficiale/omologato > CSI ufficioso/provvisorio > app iOS**, coerente con [ADR-0008](../decisions/ios/ADR-0008-platform-sync-and-source-hierarchy.md). L’autorità locale/offline dell’app iOS per il lavoro sul campo resta distinta dalla riconciliazione dei dati condivisi nel backend. Gli inserimenti ordinari admin non sono override impliciti.

Ogni applicazione passa dai servizi di dominio condivisi: mai scrivere direttamente nelle proiezioni pubbliche. Richiedere idempotenza, matching su identità stabili con gestione esplicita delle ambiguità, provenienza e timestamp per dato, audit e revisioni concorrenti; nessuna fixture duplicata. Una sincronizzazione non pubblica automaticamente dati o modifiche se la policy di pubblicazione non lo consente.

Non dedurre presenze, partecipazione o minuti da distinta, convocazione o rosa CSI. Per una partita storica conclusa, l’admin può selezionare manualmente giocatori registrati anche successivamente: non bloccare la correzione per la data di registrazione. La distinta resta distinta dai fatti statistici.

## Stato e percorso di esecuzione

I7 non contiene un’integrazione CSI completata né una validazione live. Il prossimo percorso, senza modifiche a codice in questa fase documentale, è:

1. Recuperare e verificare la provenienza Git del checkpoint CSI-S3C `e7d259a36013d5c9becfc460a76c2b96fd03e0ac` e dei precedenti S2–S3D; lo snapshot S7 `300ab7633380fe89d77f6a6c0381bbc80fdc8f28` non è disponibile localmente. Preservare worktree e modifiche altrui; non ricostruire da copie manuali.
2. Solo dopo il gate di accesso: validare in modo completo e limitato le pagine HTML Live correnti e il parser già esistente; registrare esiti e limiti senza aggirare protezioni.
3. Integrare con Core/Admin: normalizzazione, matching, preview/revisione dei conflitti, apply controllato, audit e sincronizzazione automatica event-driven secondo questa policy.
4. Superare test PostgreSQL 16, autenticazione/autorizzazione, regressioni, idempotenza e flussi end-to-end; validare in staging con kill switch e osservabilità.
5. Abilitare in produzione soltanto dopo gate QA e autorizzazione operativa, iniziando dal flag disattivato e mantenendo un arresto immediato. Questa specifica non autorizza deploy o richieste live.

Fino al completamento dei gate, la policy resta APPROVATA ma l’integrazione NON IMPLEMENTATA e NON LIVE-VALIDATA.
