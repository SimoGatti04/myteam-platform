import assert from "node:assert/strict";
import { test } from "node:test";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

test("integration database target requires a PostgreSQL test URL", () => {
  assert.throws(() => assertSafeIntegrationDatabaseUrl(undefined), /TEST_DATABASE_URL is required/);
  assert.throws(() => assertSafeIntegrationDatabaseUrl("not a URL"), /valid PostgreSQL URL/);
  assert.throws(() => assertSafeIntegrationDatabaseUrl("https://localhost/team_test"), /PostgreSQL protocol/);
  assert.throws(() => assertSafeIntegrationDatabaseUrl("postgres://user:placeholder@localhost/team"), /end in _test/);
});

test("integration database target must be loopback and end in _test", () => {
  assert.throws(() => assertSafeIntegrationDatabaseUrl("postgres://user:placeholder@db.example/team_test"), /loopback host/);
  assert.doesNotThrow(() => assertSafeIntegrationDatabaseUrl("postgres://user:placeholder@localhost/team_test"));
  assert.doesNotThrow(() => assertSafeIntegrationDatabaseUrl("postgresql://user:placeholder@127.0.0.1/team_test"));
  assert.doesNotThrow(() => assertSafeIntegrationDatabaseUrl("postgresql://user:placeholder@[::1]/team_test"));
});
