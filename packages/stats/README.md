# @myteam/stats — Modulo Statistiche Pure

Modulo TypeScript puro e isolato per l'aggregazione statistica di squadra e giocatori. Le precedenti specifiche di dominio (`docs/archive/pre-refactor-platform/PUBLIC-WEB.md`, `ADMIN-WEB.md`, `BACKEND-DATA.md`) sono ora **archivio storico non normativo**. L'implementazione e i suoi test descrivono lo stato del codice; le nuove decisioni di dominio devono essere esplicitamente approvate dall'owner prima di essere tradotte in modifiche al modulo.

## Caratteristiche e Regole di Dominio

- **Perimetro gare e status:** considerata solo la tipologia `completed`; gare in stato `scheduled`, `to_be_scheduled`, `postponed`, `cancelled` o LIVE non contribuiscono all'aggregato.
- **Ufficiali per default / Amichevoli con filtro esplicito (Opzione B):** per impostazione predefinita sono incluse solo le gare ufficiali (`isOfficial === true`). Le amichevoli sono conteggiate unicamente quando l'utente passa `includeFriendlies: true`.
- **Statistiche di squadra:**
  - Partite disputate, vittorie / pareggi / sconfitte (W/D/L).
  - Gol fatti (GF) e gol subiti (GS), differenza reti.
  - Percentuale di vittorie (`winRatePercentage`).
  - Andamento cronologico e serie (`streak`: `['W', 'D', 'L']`).
  - Forma recente degli ultimi cinque risultati (`recentForm`), con avversaria associata quando disponibile.
  - Posizione della squadra: inclusa solo se attendibile (`isReliable: true`); omessa se non verificata, senza mai dedurre la classifica generale dai soli incontri della squadra.
- **Presenze giocatori (Regola di Dominio):**
  - Una presenza scatta **SOLO se il giocatore è effettivamente sceso in campo** (titolare all'avvio, subentrato con minuto registrato, o attestato esplicitamente `playedInMatch: true` dall'admin).
  - La sola presenza in panchina (distinta senza ingresso) **NON** costituisce presenza.
  - Più ingressi e uscite nella stessa gara producono una sola presenza.
- **Gol e cartellini:**
  - Gol accreditati ai singoli giocatori della squadra.
  - Cartellini gialli e rossi tracciati per giocatore.
- **Premi ufficiali (POTM e Player of the Month):**
  - Solo gare/competizioni ufficiali generano o qualificano per POTM / Player of the Month; le amichevoli sono rigorosamente escluse da qualsiasi riconoscimento ufficiale.
  - Pari merito: assegnazione di +1 premio pieno a ciascun vincitore, annotando la vittoria condivisa.
  - Premi storici: inserimento da admin senza simulare schede di votazione fittizie, conteggiati tra i riconoscimenti vinti.
- **Copertura parziale delle partite storiche:**
  - Report di copertura (`CoverageReport`) che distingue partite con distinta completa, parziale o assente (`result_only`).
  - Previene il calcolo di medie fuorvianti su dati storici parziali, indicando `recordedAppearancesCount` ("Presenze registrate").
- **Interfacce Adattive e Tipi Neutri:**
  - Fornisce adapter (`adaptMatch`, `adaptMatchEvent`, `adaptRosterEntry`, `adaptAward`) per mappare sia payload API/DB (`camelCase` o `snake_case`) sia DTO parziali sui tipi di dominio neutri senza dipendere da migrazioni o moduli in lavorazione.

## Esecuzione Test

```bash
cd packages/stats
npx tsx --test 'test/**/*.test.ts'
```
