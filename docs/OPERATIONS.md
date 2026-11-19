# Operatività

## Sviluppo locale

1. Installare dal lockfile con `pnpm install --frozen-lockfile`; copiare `.env.example` in `.env` e compilare solo valori locali non sensibili.
2. `pnpm db:up` avvia `postgres:16-alpine`, solo su `127.0.0.1:54329`; il volume persiste anche dopo `pnpm db:down`.
3. `pnpm db:migrate` applica le migrazioni. L'API non le applica automaticamente.
4. `pnpm dev` parte con `DATABASE_URL`; `HOST` e `PORT` sono configurabili. `/health` controlla solo la liveness del processo; `/ready` verifica la disponibilità di PostgreSQL (query `SELECT 1` con timeout limitato) e risponde `503` in caso di errore, timeout, pool assente o non inizializzato.
5. Le applicazioni consumatrici, ove usate nei test, sono esterne al backend e devono interagire soltanto con le API locali autorizzate; non impongono autenticazione, dominio o dipendenze applicative al servizio.

Il database di test è separato (`myteam_platform_test`). Non usare `docker compose down --volumes` se si vuole conservare i dati di sviluppo. Le credenziali d'esempio sono solo locali e non devono essere riutilizzate in produzione.

## Autenticazione

**Configurazione legacy del codice, non contratto funzionale:** le variabili attualmente denominate `LOGTO_ISSUER`, `LOGTO_AUDIENCE`, `LOGTO_JWKS_URL` e `LOGTO_ADMIN_SCOPE` configurano la validazione dei token nell'implementazione esistente. Il discovery OIDC recupera il `jwks_uri` quando non è definito esplicitamente e ne controlla l'issuer; lo scope d'esempio `platform:admin` non è una scelta di prodotto. Se la configurazione richiesta manca, le rotte admin devono fallire chiuse. **Target architetturale D2:** sostituire la dipendenza nominale con configurazione di provider **OIDC/OAuth2 generico** e garantire controlli backend su letture e scritture amministrative. La migrazione delle variabili e il collaudo sono ancora da eseguire.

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
