# Backend Core — roadmap corrente del solo codice residuo (portabile)

**Ricognizione 25/11/2026:** La catena di migrazioni `0001–0049` e il relativo codice sono integrati. Il piano superato è [archiviato](archive/2026-11-21-current-state-reconciliation/ROADMAP-before-0037-reconciliation.md). Per i contratti usare [API](API.md), per le prove [STATUS](STATUS.md), per le procedure [TESTING](TESTING.md).

| Capacità | Implementato / non ripetere | Lavoro residuo esatto |
|---|---|---|
| **Backend W4/W9/W10/W11** | 0016–0026, 0033, TypeBox/routes, PG16 mirati PASS riferiti | Eventuali compatibilità DTO nei consumer ed E2E; **provider import FK home/away già CORRETTA nel Core**, `providers.test.ts` PG16 1/1 PASS il 22/11 su gare proprie/terzi e readback; resta il test G6 sulla preview. |
| **D4/D5/live ownership** | Clock, eventi, intervalli, goal atomico, lifecycle/custody, cancel manuale e auto-close `0038` (upgrade, restart e race PG16 già provati localmente) | Provare tutte le ricevute `applied` prima del trasferimento, completare i consumer e verificare il percorso integrato. |
| **Stats e privacy** | Classifica derivata, API visibilità, `/player-statistics` e relativi consumer locali | D6: valore marcato `missing` visibile con avviso e `hidden` prioritario; test no-leak, regressione e readback |
| **D7 provider mobile CSI** | Adapter read-only, registry, import/binding/matcher, summary, fix FK e discovery guardata opt-in parziale | Snapshot mobile full-group importabile (anche gare terze), integrazione del trasporto snapshot e prove offline complete prima della verifica reale autorizzata; default fail-closed, nessun HTML o fallback |
| **Media** | 0035 current photo, API/storage/ETag and Web edit, E2E local PASS reported | Authorized preview G7, malformed file/403/404/delete/ETag and file/DB persist; no production without GO |
| **Environment and tests** | PG16 local test harness | Vedere STATUS per le capture CSI incomplete. Usare un DB di test loopback `*_test`, non un database persistente di esercizio; le prove reali dei consumer e il deployment sono separati |

**No-go:** niente catture grezze, credenziali, accesso CSI incontrollato/HTML, bypass, staging indiscriminato, deploy o migrazioni automatiche. Il prossimo numero libero è `0047` a questa revisione.

**Definition of done for Backend work:** TypeBox+route+transaction/ownership/DB migration (when required) in one consistent change, positive/negative and restart PG16 tests with exact revision + selective staging, portable docs/API update; **not** claim full MVP from local unit tests.
