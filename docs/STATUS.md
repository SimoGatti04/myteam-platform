# Stato — backend MAPI

**Stato:** repository locale separato; nessun rilascio eseguito.

- `main` contiene l'integrazione locale API/Core/CSI S11. Le sorgenti API CSI e la migrazione provenance 0008 sono state confrontate byte-per-byte con il candidato S11; l'intero checkout backend non è stato ricostruito o testato in questo passaggio.
- Verifiche precedenti del candidato S11 (non ripetute nel checkout separato): PostgreSQL 16 integration 22/22 e test unit CSI 31/31 PASS. Non equivalgono a una certificazione della build autonoma backend.
- In questo turno non sono stati eseguiti test o build backend. `main` è locale, 47 commit avanti al tracking locale `origin/main`; nessun push/merge/deploy effettuato.
- I vecchi report di stato sotto questa intestazione erano snapshot storici e non descrivono più il codice S11.

**Prossimo gate:** verificare/risolvere la build autonoma del backend e controllare gli artefatti di deploy prima di qualsiasi richiesta di rilascio.
