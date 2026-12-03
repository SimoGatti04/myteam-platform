# Backend Core — stato corrente

Aggiornato il 3 dicembre 2026. Questa pagina registra il comportamento del codice e le verifiche eseguite sul checkout corrente. La baseline di produzione non è dichiarata da questa guida.

## Comportamento presente

- Il Core Fastify/PostgreSQL espone API pubbliche e amministrative, OIDC, audit, risultati, partecipazioni, statistiche e sessione LIVE autorevole.
- Le letture partita Admin e Public condividono lo stato Core: durante una sessione LIVE attiva, entrambi i DTO restituiscono `in_progress`; `isLive` resta un segnale operativo Public per il tabellone.
- Il tabellino Public espone clock ed eventi aggiornabili; i cambi LIVE persistono il minuto corrente. Per i cambi LIVE storici senza minuto, il DTO pubblico ricava il minuto dall’intervallo di partecipazione auditato senza modificare i dati salvati.
- Il clock LIVE è crescente e senza arresto automatico alla durata nominale. Pausa/ripresa e cambio periodo sono espliciti; un timeout è gestito come pausa manuale.
- Dopo una correzione all'indietro del clock, il read model limita la durata derivata di ogni presenza al tempo totale corrente. Non modifica gli intervalli o gli eventi persistiti; li conserva come cronologia.
- L’Admin con prova LIVE può modificare il tempo di un cambio o di un’espulsione già registrati. Il Core aggiorna gli intervalli, ricalcola le presenze dalle nuove posizioni e conserva la correzione nell’audit.
- CSI usa l’adapter mobile registrato come provider. I risultati numerici validi sono applicati automaticamente con officiality conservata come provenienza; binding e cronologia sync restano. Gli slot giornalieri hanno default 23:00 Europe/Rome.
- Il vecchio import CSI con preview/conferma e i workflow sportivi di conflitto sono rimossi. I DTO statistici pubblici non espongono coverage, marker missing, categorie incomplete o warning. Valori ignoti restano null/assenti.
- I gol sono accreditati alla squadra beneficiaria. Per un autogol l'autrice è la squadra opposta, mentre punteggio, statistiche di squadra e posizione pubblica restano sul lato accreditato; correggere il tipo non sposta il risultato. Rigori e autogol non ammettono assist.
- L’Admin corregge i dati Core con le API normali. Restano i controlli di identità, autorizzazione, proprietà LIVE, validazione, revisione, transazione, idempotenza, privacy e audit.

## Verifiche correnti

- `pnpm check`: ultimo PASS completo il 2 dicembre, con build/typecheck, 245 test API unit e 5 test health. Il 3 dicembre il test API mirato `match-events.test.ts` passa **7/7**. La suite API unit completa passa 238/247: 9 test non riescono ad aprire listener loopback (`EPERM`) nell'ambiente di verifica.
- Ricompilati i contratti e poi typecheck API sorgente e test: **PASS** il 3 dicembre. Il typecheck Web passa; i test mirati Admin/LIVE passano **37/37**. La suite Web completa è **394/409**, con 15 fallimenti in altri flussi (LIVE close, visibilità, inbox, calendario, classifiche e riconoscimenti).
- La suite API unit completa è 238/247: 9 test non riescono ad aprire listener loopback (`EPERM`) nell'ambiente di verifica. Il test mirato agli eventi passa 7/7.
- Test d’integrazione PostgreSQL: **NOT RUN**; non è configurato `TEST_DATABASE_URL` dedicato. Preview e produzione non sono stati usati per i test.
- Migrazioni sorgente: 0001–0056. Secondo l'HANDOFF, produzione è alla `0055`; la `0056` resta sorgente e non è stata applicata a database persistenti. Questa verifica non ha applicato migrazioni.
- Nessuna richiesta CSI reale, migrazione, configurazione runtime o deploy è stata eseguita.

## Verifiche residue

- Eseguire i test d’integrazione e l’upgrade da zero/schemi popolati soltanto su PostgreSQL dedicato _test.
- Verificare slot, deduplica, history e riavvio multi-processo del job con trasporto stub.
- La policy CSI locale resta attiva fino a disabilitazione esplicita. Un binding senza orari non esegue sync automatiche. Dieci test mirati su PostgreSQL 16 temporaneo con trasporto simulato hanno verificato scheduler, riattivazione, scope e guardia.

Contratti e API sono in [API.md](API.md); componenti in [ARCHITECTURE.md](ARCHITECTURE.md); comandi di verifica in [TESTING.md](TESTING.md).
