# Integrations — guida tecnica del pacchetto

**CURRENT, candidato S11.** Il pacchetto `@myteam/integrations` fa parte del workspace pnpm ed è usato dall'API Core per l'acquisizione e il mapping CSI. Non applicare le istruzioni storiche C0 che descrivono il package manifest come assente o l'integrazione come non collegata.

- Il provider è proprietario di parser, acquisizione con policy e mapping puro; non scrive nel database, non pubblica proiezioni e non scavalca i servizi di dominio.
- La conferma admin, il binding persistente e la riconciliazione transazionale appartengono a `apps/api/src/platform/csi-*.ts` e ai relativi contratti e test.
- Dati `official` solo se esplicitamente attribuiti dalla fonte; stato `unmarked` o `unknown` non diventa ufficiale. Mantenere provenienza e gerarchia di override admin.
- Le richieste pubbliche CSI autorizzate dall'owner devono mantenere guardrail HTTPS/host/redirect/timeout/size/rate; non aggirare login/challenge o blocchi.
- **Stato corrente e lacune:** `README.md` qui e `docs/platform/CSI-INTEGRATION.md`; evidenze storiche in `docs/history/INTEGRATIONS-S9B-PROTOTYPE-README.md`.
