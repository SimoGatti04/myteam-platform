# Shared contracts

Core owns the shared TypeBox schemas and DTOs in this package. Export supported contracts from `src/index.ts`; consumers should not deep-import implementation files. Keep public and Admin shapes explicit, reject unknown request fields where appropriate, and preserve nullable source facts without inventing values.

Coordinate a shared contract change with the API, Web, iOS and relevant tests. Document the current shape in [`../../docs/API.md`](../../docs/API.md). Do not rely on old checkpoints or copies of removed contract files; Git history retains them.
