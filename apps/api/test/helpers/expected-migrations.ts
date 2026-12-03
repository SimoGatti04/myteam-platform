import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));

/**
 * Migrations that `applyMigrations` must report for a fresh schema, in lexical
 * order. Derived from `db/migrations/` so an approved new migration cannot leave
 * integration expectations stale; the assertion still compares the complete
 * ordered list, so a skipped or reordered migration keeps failing.
 */
export function expectedMigrationNames(): string[] {
  return readdirSync(migrationsDirectory)
    .filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name))
    .sort();
}
