# Backend — ADR vigenti e provenienza

- [ADR-0001 — stack iniziale](ADR-0001-c0-stack.md): decisione iniziale da interpretare insieme all'architettura effettiva corrente in `../ARCHITECTURE.md`.
- [ADR-0002 — persistenza PostgreSQL](ADR-0002-postgresql-persistence.md): vincoli del Core.

Le **copie degli ADR del client iOS** non governano più il Core e sono conservate in `../archive/2026-11-20-current-source-reconciliation/ios-adr-reference/`, fuori dalla navigazione corrente. In particolare l'ADR-0008 del 27/10/2026 conteneva una gerarchia a quattro fonti, il polling CSI e statistiche escludenti LIVE **sostituiti da decisioni successive**. La gerarchia e i confini del Core attuali si ricostruiscono dal codice, da `../ARCHITECTURE.md`, `../API.md`, `../STATUS.md` e dai contratti approvati della release, non dall'ADR storico.
