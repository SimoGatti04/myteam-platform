# Operatività

## Sviluppo locale

1. Installare dal lockfile con `pnpm install --frozen-lockfile`; copiare `.env.example` in `.env` e compilare solo valori locali non sensibili.
2. `pnpm db:up` avvia `postgres:16-alpine`, solo su `127.0.0.1:54329`; il volume persiste anche dopo `pnpm db:down`.
3. `pnpm db:migrate` applica le migrazioni. L'API non le applica automaticamente.
4. `pnpm dev` parte con `DATABASE_URL`; `HOST` e `PORT` sono configurabili. `/health` controlla solo la liveness del processo; `/ready` verifica la disponibilità di PostgreSQL (query `SELECT 1` con timeout limitato) e risponde `503` in caso di errore, timeout, pool assente o non inizializzato.
5. Le applicazioni consumatrici, ove usate nei test, sono esterne al backend e devono interagire soltanto con le API locali autorizzate; non impongono autenticazione, dominio o dipendenze applicative al servizio.

Il database di test è separato (`myteam_platform_test`). Non usare `docker compose down --volumes` se si vuole conservare i dati di sviluppo. Le credenziali d'esempio sono solo locali e non devono essere riutilizzate in produzione.

## Autenticazione

Le variabili preferite sono `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL` e `OIDC_ADMIN_SCOPE`: configurano un provider **OIDC/OAuth2 generico** e la validazione backend di firma/JWKS, issuer, audience, scadenza e permesso amministrativo. Il discovery recupera il `jwks_uri` quando non è definito esplicitamente e verifica che l'issuer dichiarato coincida. I nomi legacy `LOGTO_*` restano accettati per compatibilità; se lo stesso valore compare in entrambe le forme con contenuti diversi, l'avvio fallisce chiuso. `OIDC_ADMIN_SCOPE` è obbligatorio di fatto per autorizzare gli admin e il valore d'esempio `platform:admin` non è una scelta di prodotto. Se issuer/audience mancano, le rotte admin rispondono `503 admin_auth_not_configured`. **La configurazione con un provider reale e la prova di un access token reale restano un gate ambiente, non automatizzabile nel repository.**

## Reverse proxy e identità del client

Dopo un reverse proxy (gateway/ingress) la connessione arriva sempre dallo stesso indirizzo, quindi `X-Forwarded-For` e `X-Forwarded-Proto` sono l'unica fonte dell'identità del client e dello schema originale. Il backend non si fida di questi header per default.

- `TRUST_PROXY` vuoto: nessun hop è fidato. Gli header `X-Forwarded-*` vengono **ignorati**, `request.ip` è il peer della socket e il cookie del votante **non** riceve `Secure`. È il default sicuro per un'esposizione diretta.
- `TRUST_PROXY` valorizzato: elenco separato da virgole di IP/CIDR del proxy immediato (es. il CIDR dei pod di `traefik-gateway`) oppure un conteggio di hop (`1`..`10`).
- Valori `true`, `*`, `all` e prefissi `/0` sono rifiutati all'avvio: non esiste una modalità "fidati di tutto". Un peer non compreso nell'elenco non può impersonare un client inviando `X-Forwarded-For`.

**Contratto di deployment (a carico di Infra):** se il servizio API è pubblicato dietro un gateway che termina TLS o che riscrive l'IP sorgente, `TRUST_PROXY` **deve** essere impostato al CIDR del proxy, altrimenti tutti i client condividono lo stesso bucket di rate limit e il cookie del votante viaggia senza `Secure` su un canale che è in realtà HTTPS. Con `TRUST_PROXY` configurato correttamente, `X-Forwarded-Proto: https` produce cookie `Secure` e `X-Forwarded-For` ripristina il rate limit per client. Finché Infra non imposta il valore, il comportamento resta quello sicuro ma degradato (bucket unico, cookie non `Secure`) descritto sopra: non viene attivato alcun trust implicito.

## Ambienti distribuiti

I manifest K3s e le procedure di deployment sono gestiti separatamente, non in questo repository pubblico. Il backend produce soltanto il proprio artefatto API. I consumatori esterni devono utilizzare contratti API compatibili con la versione del servizio, ma **non partecipano obbligatoriamente alla versione o al rilascio del backend generico**; SHA e digest sono metadati tecnici utili ma non richiedono un gate manuale duplicato. Nessun GitHub Actions o review AI obbligatoria fa parte di questa procedura. La preview usa sorgenti diretti con hot-reload; l'implementazione dell'interfaccia unificata è ancora in corso. La produzione della nuova piattaforma **non è stata rilasciata**. Esecuzione, credenziali, rete, TLS, backup/restore, migrazioni di deploy, readiness/HA e procedure di ripristino dipendono dall'infrastruttura dell'owner e dai relativi runbook operativi, che non fanno parte di questo repository pubblico: qui restano documentati solo i requisiti e il contratto delle probe.

Regole portabili da rispettare in qualsiasi ambiente:

- `/health` è la liveness probe; `/ready` è la readiness probe e richiede PostgreSQL raggiungibile.
- Le migrazioni non vengono applicate automaticamente: sono un passo di rilascio esplicito prima del rollout.
- Le credenziali arrivano solo da secret gestiti dall'ambiente; nessun segreto nel repository o nelle immagini.
- Non committare `.env` o segreti.

## Runbook preview — demo partita LIVE

Questa procedura vale **solo per un ambiente preview isolato**. Non abilitare l'acquisizione LIVE in produzione finché tutti i gate client e PG16 non sono chiusi.

1. Configurare l'API preview con `DATABASE_URL` del database preview e con i valori effettivi del provider OIDC/OAuth2: `OIDC_ISSUER` (issuer), `OIDC_AUDIENCE` (audience/API resource) e, quando usato, `OIDC_JWKS_URL`; `OIDC_ADMIN_SCOPE` deve corrispondere al permesso realmente assegnato al ruolo amministrativo. I nomi legacy `LOGTO_*` sono equivalenti finché non configurati in conflitto. Non usare token o claim forzati. Se la configurazione manca, le rotte admin devono fallire chiuse.
2. Verificare schema/migrazioni e backup/restore prima del riavvio: il bootstrap della versione con auto-close richiede `0038`, anche se acquire è disabilitato. L’API non applica le migrazioni all’avvio. Abilitare `LIVE_ACQUIRE_ENABLED=true` solo nell’ambiente di test autorizzato.
3. Ottenere un access token dal provider configurato per un utente con il ruolo/permesso amministrativo e usarlo come `Authorization: Bearer <access_token>`.
4. Selezionare la partita: `GET /api/v1/admin/matches?seasonId=<season_uuid>` e prendere l'`id` UUID esatto della partita `scheduled`. Gli stessi UUID `seasonId`, `matchId` e, per gli eventi, `playerId`/`assistPlayerId` sono i Core match/player ID da usare in iOS; non introdurre mapping alternativi lato client.
5. Acquisire il LIVE: `POST /api/v1/admin/live/acquire` con `{ "matchId": "...", "clientId": "ios-demo-device" }`. Conservare `sessionId`, `clientId` e `possessionProof` restituiti **solo in questa risposta**: la prova non è recuperabile in seguito.
6. Per le scritture sportive del match usare sempre gli header `X-Live-Session-Id`, `X-Live-Client-Id`, `X-Live-Possession-Proof` e lo stesso access token verificato. Usare `POST /api/v1/admin/live/commands/sport-clock` per il cronometro backend, con revisione e `commandId`, e le route eventi/punteggio documentate in [API.md](API.md). Il checkpoint `match-clock` in pausa è legacy e non è la fonte del tempo sportivo.
7. Verificare il read-after-write con `GET /api/v1/admin/live/state`: sessione, partita, `score`, `recordedResult`, eventi e stato e revisione del cronometro devono provenire dal database.
8. Concludere la partita con `PUT /api/v1/admin/matches/{matchId}/result` e gli stessi header LIVE: registra il risultato finale e porta la partita a `completed` senza riaprirla.
9. Chiudere il LIVE con `POST /api/v1/admin/live/close` usando `matchId`, `sessionId`, `clientId` e `possessionProof`. Un'altra richiesta di acquisizione sulla stessa partita conclusa deve restare rifiutata.
10. Arresto manuale: non lasciare sessioni attive tra demo diverse. In caso di problema usare `POST /api/v1/admin/live/emergency-terminate` con motivo non vuoto e utente D2 autorizzato; la prova precedente diventa inutilizzabile. La disconnessione non sblocca il LIVE; nella versione con `0038`, la policy D2 può terminare la singola sessione alla sua deadline senza concludere la partita. Verificare stato, score e tempo dopo restart; il solo health check non è una prova di recupero.
