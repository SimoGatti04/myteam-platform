# Contributing

Ideas and fixes are welcome. Open an issue or pull request and briefly describe the problem and change. No special format is needed.

## Quick start

Use Node.js `>=22.12 <27` and pnpm `10.32.1`.

```sh
pnpm install --frozen-lockfile
```

Run `pnpm check` locally when useful; CI runs automatically for pull requests. For schema or persistence changes, also use PostgreSQL 16 with a disposable local database ending in `_test`.

## A few pointers

- Keep changes small and mention Web/iOS impact when changing a shared DTO.
- Add a new migration for schema changes; leave released migrations alone.
- Use offline fixtures for provider tests. Do not commit credentials, personal data or private payloads.
