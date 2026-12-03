import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { expectedMigrationNames, migrationsDirectory } from "../helpers/expected-migrations.js";

test("expected migrations mirror the ordered on-disk migration chain", () => {
  const names = expectedMigrationNames();
  const onDisk = readdirSync(migrationsDirectory)
    .filter((name) => /^\d{4}-[a-z0-9-]+\.sql$/.test(name))
    .sort();

  assert.deepEqual(names, onDisk, "expectations must never drift from db/migrations");
  assert.equal(new Set(names).size, names.length, "migration numbers must be unique");
  assert.deepEqual(
    names.map((name) => Number(name.slice(0, 4))),
    Array.from({ length: names.length }, (_, index) => index + 1),
    "migration numbers must be contiguous from 0001 so no file is skipped",
  );
  assert.ok(names.includes("0009-csi-assets-and-details.sql"));
  assert.ok(names.includes("0010-remove-admin-color-palette.sql"), "the approved palette removal stays part of the chain");
});
