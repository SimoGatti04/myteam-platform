# Backend — archivio delle fonti tecniche superate (20/11/2026)

Documenti conservati integralmente per provenienza, **non istruzioni correnti**:

- `CORE-C2-MATCH-RESULTS-EVENTS-SLICE.md`: contratto/implementazione C2 su vecchia base; verificare le route attuali in `../../API.md`.
- `CORE-LINEUPS-ELIGIBILITY-L1.md` e `CORE-LINEUPS-L2-ADMIN-ROUTES.md`: decisioni e test delle prime distinte; L2 diceva che le rotte non erano registrate, ma `apps/api/src/app.ts` le registra nel codice corrente.
- `CORE-READINESS-R3-RECONSTRUCTION.md`: ricostruzione storica di branch non equivalenti alla main.
- `API-pre-current-only-cleanup.md`: precedente catalogo API che mescolava endpoint implementati e requisiti LIVE futuri; stato corrente separato fra `../../API.md`, `../../STATUS.md` e `../../ROADMAP.md`.
- `csi-s1-feasibility-2026-10-31.md`: spike pubblico precedente alla selezione CSI **solo mobile**, non autorizza accesso HTML o polling massivo.
- `ios-adr-reference/`: vecchie copie degli ADR di un altro repository; **ADR-0008 è superseded** per merge di referti ufficiosi, polling CSI e esclusione delle statistiche LIVE.

**Fonti correnti portabili:** `../../ARCHITECTURE.md`, `../../API.md`, `../../OPERATIONS.md`, `../../TESTING.md`, `../../STATUS.md` e `../../ROADMAP.md`. Non trasferire i documenti storici in un nuovo incarico senza ragione. Le decisioni ancora valide vanno applicate dalla fonte corrente, non direttamente da questo archivio.
