# Backend checks

## Offline build and test suite

From the backend workspace root:

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` builds the packages, typechecks source and tests, then runs the pure stats, injected-provider, API unit and contract/API checks. It does not require PostgreSQL or contact CSI.

After changing shared schemas, build contracts before running a narrower API command:

```sh
pnpm --filter @myteam/contracts build
pnpm --filter @myteam/api typecheck
pnpm --filter @myteam/api test
```

## PostgreSQL integration

The integration suite requires PostgreSQL 16 and an isolated local database whose name ends in `_test`:

```sh
TEST_DATABASE_URL=postgresql://localhost/myteam_platform_test pnpm test:integration
```

The test guard rejects non-loopback hosts and databases without the `_test` suffix. Confirm the target is disposable before running the suite. Never use `DATABASE_URL` as a fallback and never point tests at a preview, development or production database.

Integration coverage includes fresh migration, populated upgrades, transactions, concurrent writes, rollback, visibility and scheduler behavior. A source-level migration test does not replace applying the chain to PostgreSQL.

## Provider and consumer boundary

Provider tests inject the HTTP transport and use local fixtures. They must not call CSI or replay private captures. Web browser tests belong to the separate Web repository; deployment tests belong to the infrastructure repository. A local unit pass does not certify OIDC against a real tenant, a browser session, a device or a deployed release.
