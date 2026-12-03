# Provider integrations

`@myteam/integrations` contains the provider-neutral adapter contract and the active CSI mobile API adapter. The API owns bindings, scheduled syncs, durable history, transactional writes and authorization; this package acquires and normalizes provider facts without writing to the database.

## Active modules

- `contracts/provider.ts` and `provider-registry.ts` define the provider adapter interface and registry.
- `csi/mobile/` builds and reads the supported mobile API operations, parses their responses, and converts observed facts into provider data.
- `csi/provider-adapter.ts` exposes CSI mobile through the generic provider contract.
- `csi/crest.ts` validates source crest URLs before they can be used as images.
- `security/` and `acquire/` provide request-safety helpers and the injected HTTP transport.

The retired CSI HTML scraper and the old preview-and-confirm import flow are not supported or exported here. They are separate from the active provider sync API.

## Local checks

From the backend workspace:

```sh
pnpm --filter @myteam/integrations build
pnpm --filter @myteam/integrations typecheck
pnpm --filter @myteam/integrations test
```

Tests use injected transports and local fixtures. They do not contact CSI or any other provider.
