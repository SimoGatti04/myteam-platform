# Core — distinte e idoneità POTM/POM (L1)

**Stato:** IMPLEMENTATO e TESTATO localmente su branch isolato `core/lineups-l1-20261105`, base `core/voting-foundation` @ `3be200a2f5bb7213affa97658f26a2a8e0929ff0`. Nessuna rotta registrata, nessun push, merge o deploy.

**Perimetro:** migrazione additiva `db/migrations/0004-match-lineups.sql`, contratti `packages/contracts/src/lineups.ts`, helper `apps/api/src/platform/lineups.ts`, test unitari e integrazione PostgreSQL 16. I file P1 `app.ts`, `service.ts`, `routes.ts` e `polls.ts` non sono stati modificati. Nessuna modifica ad `apps/web/`.

## Perché una distinta separata

La distinta è un fatto persistente e autonomo: elenca i giocatori selezionati per **una specifica partita**. Non è la rosa stagionale, non è una presenza e non è un ingresso in campo. La sola presenza in distinta non produce presenze, minuti o altre statistiche; i dati di partecipazione restano un fatto distinto da registrare quando disponibile.

La distinta non dipende dall'appartenenza stagionale: un ex giocatore o un giocatore rientrato mantiene l'identità permanente (`players.id`) nelle distinte storiche. La rosa attiva resta un aiuto di selezione per l'admin, non un vincolo di persistenza.

## Modello dati (0004, additivo)

| Tabella | Ruolo |
| --- | --- |
| `match_lineups` | Revisione immutabile della distinta per una partita: `match_id`, `revision`, `source_kind`, `recorded_by`, `reason`, `created_at`. La distinta corrente è la revisione con `revision` massima. |
| `match_lineup_entries` | Righe partita+giocatore della revisione, con `sort_order`. Chiave primaria `(lineup_id, player_id)`; FK composta `(match_id, lineup_id)` verso la testata. |

Vincoli dichiarativi: revisione positiva e unica per partita, `source_kind` ammesso, nessun duplicato giocatore nella stessa revisione, nessun ordine duplicato, appartenenza della riga alla stessa partita della testata. Le revisioni precedenti e le relative righe sono conservate.

`source_kind` usa gli stessi valori di `audit_events`: `admin_entry`, `admin_correction`, `external_official`, `external_unofficial`, `ios`.

## Scrittura e audit

`replaceMatchLineup(pool, input)`:

1. normalizza e rifiuta elenchi vuoti o con identità duplicate;
2. blocca la riga `matches` (`FOR UPDATE`) per serializzare le revisioni concorrenti;
3. verifica che partita e giocatori esistano;
4. inserisce una nuova revisione e le righe ordinate;
5. scrive un evento `audit_events` con `entity_type = 'match_lineup'`, operazione `match_lineup_create` o `match_lineup_replace`, `source_kind`, attore, motivo e snapshot `playerIds` prima/dopo.

Nessuna cancellazione o sovrascrittura: la storia resta consultabile. `getMatchLineup` restituisce solo la revisione corrente.

## Idoneità

### POTM

`getPotmLineupEligibility(pool, matchId)` restituisce l'unione dei giocatori della **distinta corrente della specifica partita**.

- Solo partite ufficiali: `matches.is_official = true` e, se esiste una competizione, `competitions.is_official = true`. Un'eventuale incoerenza fallisce chiusa.
- Una partita annullata non è idonea (`409 poll_match_cancelled`).
- Una partita non ufficiale non è idonea (`409 poll_match_not_official`).
- Se la distinta manca, l'insieme è vuoto e `missingLineupMatchIds` contiene la partita: nessun fallback alla rosa e nessun candidato inventato.
- Una partita futura/pianificata è ammessa se la distinta esiste; l'idoneità non richiede il completamento della gara.

### Player of the Month

`getPlayerOfMonthLineupEligibility(pool, periodStart, periodEnd)` restituisce l'unione deduplicata per `players.id` delle distinte correnti delle partite ufficiali comprese nell'intervallo esplicito, estremi inclusi.

- Competizioni ufficiali: stessa regola del POTM; le amichevoli sono escluse.
- Sono considerate le partite con data effettiva (`matches.scheduled_at`) nell'intervallo e stato `scheduled` o `completed`. Le partite `cancelled`, `postponed` e `to_be_scheduled` non contribuiscono; una gara rinviata non ancora disputata non ha una data effettiva e non produce candidati. Quando viene recuperata, la data effettiva aggiornata in `scheduled_at` la colloca nel periodo corretto; la data originaria resta nello storico della partita.
- Le partite future/pianificate nell'intervallo sono incluse se hanno già una distinta.
- `eligiblePlayers` deriva esclusivamente da distinte persistenti. `missingLineupMatchIds` e `complete` sono diagnostica **admin-only**: permettono di completare le distinte mancanti prima dell'apertura. Se non esiste alcuna distinta pertinente, l'insieme è vuoto.
- La selezione dei candidati è manuale. `validateManualCandidateSelection` non aggiunge, ordina o sceglie candidati: verifica soltanto che gli id scelti dall'admin siano un sottoinsieme non vuoto degli idonei. `assertLineupCoverageComplete` è la guardia esplicita per l'apertura: se una distinta pertinente manca, l'apertura fallisce chiusa con `409 poll_eligibility_incomplete` finché i dati non sono completati.

### Fuso orario — punto di merge

Il modello non memorizza ancora una data locale o un fuso per la singola gara. In questa slice la data effettiva è derivata da `matches.scheduled_at` in **UTC**. Prima dell'integrazione con il flusso POTM/POM reale va deciso se introdurre una data locale esplicita o un fuso della gara; fino ad allora gare a cavallo della mezzanotte possono ricadere nel giorno UTC adiacente.

## Contratti e privacy

`packages/contracts/src/lineups.ts` definisce DTO e richieste **solo amministrative**. Non esistono proiezioni pubbliche di distinte, revisioni, provenienza, completezza o diagnostica delle distinte mancanti. Il file non è collegato a rotte in questa slice.

## Test eseguiti

- Unit: normalizzazione, duplicati, periodo invertito o impossibile, selezione manuale, fail-closed senza idonei.
- Integrazione PostgreSQL 16 effimero (schema `test_*` su database `*_test`):
  - revisioni immutabili, distinta corrente, storico e audit;
  - POTM: partita ufficiale, amichevole, annullata, competizione incoerente, distinta mancante, gara futura;
  - POM: unione multi-competizione, dedup, ex giocatore, rientro, amichevoli escluse, fuori periodo, annullata, rinviata, data da definire, gara futura, distinta mancante, periodo senza partite, periodo senza distinte;
  - selezione manuale limitata agli idonei.

Comandi: `pnpm check`; `TEST_DATABASE_URL=... pnpm --filter @myteam/api test:integration`.

## Merge gate

Questa slice **non** sblocca ancora POTM/POM nell'API: `service.ts` continua a fallire chiuso finché un intervento coordinato non collega la selezione candidati a questi helper. Prima del merge:

1. collegare `validatePollCreateRequest`/selezione candidati al risultato di idoneità, mantenendo il fail-closed e senza auto-selezione;
2. aggiungere le rotte admin per lettura/scrittura distinta e diagnostica `missingLineupMatchIds`, senza esporle al pubblico;
3. formalizzare la data locale/effettiva della gara e il trattamento di `postponed` con nuova data nota;
4. verificare che nessuna statistica di presenza o minuto venga derivata dalle distinte;
5. rieseguire `pnpm check` e l'integrazione PostgreSQL 16 sul commit integrato.
