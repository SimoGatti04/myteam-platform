# Core — rotte admin distinte L2

**Stato:** IMPLEMENTATO e TESTATO localmente su worktree/branch isolato derivato da L1. Plugin **non registrato** in `app.ts`: nessuna modifica ai file Core P1/R3, nessun push, merge o deploy.

**Base:** `core/lineups-l1-20261105` @ `3862b5e732ad99e3fdcc9d8ec779f32fd9f19279` (implementazione L1 `c65bf2a`).
**Perimetro:** nuovo file `apps/api/src/platform/lineups-routes.ts`, estensione contratti in `packages/contracts/src/lineups.ts`, test API PostgreSQL 16. Nessuna modifica a `routes.ts`, `service.ts`, `app.ts`, `config.ts`, `apps/web/`, statistiche, CSI, root `pnpm`/lock.

## Rotte (plugin admin-only)

Prefisso: `/api/v1/admin`.

| Metodo | Percorso | Esito |
| --- | --- | --- |
| `GET` | `/matches/:matchId/lineup` | revisione corrente della distinta, oppure `null` se la partita esiste ma non ha distinta; `404 match_not_found` se la partita non esiste |
| `PUT` | `/matches/:matchId/lineup` | salva una **nuova revisione** della distinta e restituisce la revisione corrente |
| `GET` | `/matches/:matchId/potm-eligibility` | anteprima read-only dell'idoneità POTM per la specifica gara |
| `GET` | `/player-of-the-month/eligibility?periodStart=YYYY-MM-DD&periodEnd=YYYY-MM-DD` | anteprima read-only dell'idoneità POM nell'intervallo esplicito |

Il `PUT` accetta solo `playerIds` e `reason`. Ogni salvataggio riuscito crea una revisione immutabile con audit; il `PUT` **non è idempotente**: un retry crea una nuova revisione.

## Autorizzazione e provenienza

- Autenticazione tramite lo stesso `AdminTokenVerifier` usato da `registerPlatformRoutes`: header `Authorization: Bearer <token>`, verifica firma/issuer/audience/scadenza/scope da parte del verifier reale.
- Errori coerenti: `401 authentication_required`, `401 invalid_access_token`, `403 insufficient_permissions`, `503 admin_auth_not_configured`.
- L'attore è esclusivamente il `subject` del token verificato. `recordedBy`, `sourceKind` e qualunque altro campo di provenienza sono **rifiutati** se inviati dal client (`400 lineup_provenance_not_client_controlled`). La rotta decide lato server `source_kind = admin_entry` per ogni salvataggio admin; `admin_correction` resta riservato a un futuro flusso esplicito di correzione, non dedotto dal numero di revisione.
- Nel test d'integrazione l'autenticazione usa un vero JWT RS256 firmato localmente, con JWKS HTTP locale; non è un semplice header finto.

## Distinta ≠ presenza

Le risposte contengono solo identità della distinta, revisione, provenienza e audit. Non espongono e non derivano presenze, titolarità, minuti o ingressi effettivi. La distinzione tra convocazione e ingresso in campo resta invariata: una distinta può contenere giocatori mai entrati in campo.

## Idoneità e selezione manuale

- `potm-eligibility` usa `getPotmLineupEligibility` di L1: distinta corrente della gara ufficiale, fail-closed se manca, `409 poll_match_not_official` / `409 poll_match_cancelled`.
- `player-of-the-month/eligibility` usa `getPlayerOfMonthLineupEligibility` di L1: unione deduplicata delle distinte delle gare ufficiali nell'intervallo, amichevoli escluse, `consideredMatchIds` / `missingLineupMatchIds` / `complete` per la diagnostica admin. Il perimetro approvato è il periodo esplicito, non la stagione: una gara ufficiale di un'altra stagione che cade nell'intervallo contribuisce, coerentemente con la regola «tutte le competizioni ufficiali» del periodo.
- Le anteprime non selezionano candidati. Non esiste alcun endpoint di selezione automatica o “seleziona tutti”. La selezione resta manuale e il backend generico/POTM resta gated finché il wiring delle candidature non viene integrato in modo coordinato.

## Install hook e merge gate

Il plugin si installa con:

```ts
registerLineupsRoutes(app, pool, verifyAdminToken);
```

da chiamare in `createApp` dopo `registerPlatformRoutes`, senza modificare la logica condivisa delle rotte esistenti. In questa slice **non** è stato aggiunto il call site in `app.ts`: il file è posseduto dal Core P1/R3 in corso.

Prima del merge:

1. aggiungere il call site in `app.ts` dopo la registrazione delle rotte platform;
2. verificare che l'app monti il plugin una sola volta e che il prefisso `/api/v1/admin` non entri in conflitto;
3. collegare la selezione candidati POTM/POM agli helper di idoneità, mantenendo selezione manuale e protezione delle candidature già fissate;
4. integrare la UI admin della scheda partita e delle votazioni;
5. rieseguire `pnpm check`, l'integrazione PostgreSQL 16 e una QA indipendente.

## Test

`apps/api/test/integration/lineups-routes.test.ts` copre:

- auth mancante, token invalido, audience errata, scope insufficiente, auth non configurata (503);
- `PUT` con provenienza/attore forgiato rifiutato;
- revisioni 1→2, distinta corrente, storico in `match_lineup_entries` e audit con attore dal token;
- assenza di distinta (`null`) e partita inesistente (`404`);
- nessuna esposizione pubblica della distinta (`404 route_not_found` sul percorso pubblico);
- POTM ufficiale, amichevole, competizione incoerente, annullata, distinta mancante;
- POM con estremi inclusivi, gara futura `scheduled`, gara di un'altra stagione ma ufficiale nell'intervallo, amichevoli e competizioni non ufficiali escluse, annullate/rinviate/da programmare escluse, dedup, distinta mancante e query non valide.

Comandi:

```bash
pnpm check
TEST_DATABASE_URL=postgres://.../myteam_platform_test pnpm --filter @myteam/api test:integration
```

## Riserve / gap noti

- Il plugin non è montato nell'app finché non viene risolto il merge gate su `app.ts`.
- Le rotte non sostituiscono il fail-closed del servizio votazioni: `POST/PUT` candidati POTM/POM restano invariati e gated.
- La data effettiva resta derivata da `scheduled_at` in UTC (limite L1); il fuso/data locale della gara va formalizzato prima dell'integrazione completa.
- L'officialità è memorizzata su partita/competizione, non su una relazione competizione-stagione; il periodo POM non applica quindi un filtro di stagione. Se in futuro l'officialità diventerà stagionale, il contratto e la query andranno aggiornati.
- Nessuna UI admin o Web R3 è stata modificata.
