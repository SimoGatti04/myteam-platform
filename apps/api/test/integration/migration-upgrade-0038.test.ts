import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") {
  throw new Error("TEST_DATABASE_URL is required");
}

test("migration 0038 preserves a populated 0037 schema and leaves existing LIVE sessions without an inferred deadline", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname), "TEST_DATABASE_URL must use loopback");
  assert.ok(url.pathname.endsWith("_test"), "TEST_DATABASE_URL database name must end in _test");

  const migrations = expectedMigrationNames();
  const timeoutMigration = "0038-live-session-auto-close.sql";
  const timeoutIndex = migrations.indexOf(timeoutMigration);
  assert.ok(timeoutIndex > 0, `${timeoutMigration} must be present`);
  assert.equal(migrations[timeoutIndex - 1], "0037-live-session-lifecycle-transfer-custody.sql");

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `upgrade_0038_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 1 });
  const migrationDirectory = await mkdtemp(join(fileURLToPath(new URL(".", import.meta.url)), ".migration-upgrade-0038-"));

  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const sourceDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
    for (const name of migrations.slice(0, timeoutIndex)) {
      await symlink(join(sourceDirectory, name), join(migrationDirectory, name));
    }

    assert.deepEqual(await applyMigrations(pool, migrationDirectory), migrations.slice(0, timeoutIndex));

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    const sessionId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES ($1,'2026-27','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents(id,name) VALUES ($1,'Upgrade fixture opponent')", [opponentId]);
    await pool.query(
      `INSERT INTO matches(id,season_id,opponent_id,is_official,scheduled_at,status)
       VALUES ($1,$2,$3,true,'2026-11-22T10:00:00Z','scheduled')`,
      [matchId, seasonId, opponentId],
    );
    await pool.query(
      `INSERT INTO live_sessions(id,match_id,owner_subject,client_id,possession_proof_hash,state,started_at)
       VALUES ($1,$2,'upgrade-test-owner','upgrade-test-client',$3,'active','2026-11-22T10:00:00Z')`,
      [sessionId, matchId, "a".repeat(64)],
    );

    assert.equal(
      (await pool.query("SELECT count(*)::int AS count FROM schema_migrations")).rows[0]?.count,
      timeoutIndex,
      "the fixture must represent the schema immediately before migration 0038",
    );
    assert.equal(
      (await pool.query("SELECT to_regclass('live_timeout_policy') IS NULL AS missing")).rows[0]?.missing,
      true,
      "the timeout policy must not exist before migration 0038",
    );

    // Isolate 0038 itself: later migrations must not be part of this assertion.
    await symlink(join(sourceDirectory, timeoutMigration), join(migrationDirectory, timeoutMigration));
    assert.deepEqual(await applyMigrations(pool, migrationDirectory), [timeoutMigration]);

    const upgradedSession = (await pool.query<{
      state: string;
      termination: string | null;
      auto_close_at: Date | null;
      started_at: Date;
    }>("SELECT state,termination,auto_close_at,started_at FROM live_sessions WHERE id=$1", [sessionId])).rows[0];
    assert.deepEqual(upgradedSession, {
      state: "active",
      termination: null,
      auto_close_at: null,
      started_at: new Date("2026-11-22T10:00:00Z"),
    }, "the pre-existing active LIVE session must remain active without a fabricated deadline");

    const policy = (await pool.query<{ id: number; max_session_duration_seconds: number | null; revision: string; updated_by: string }>(
      "SELECT id,max_session_duration_seconds,revision::text,updated_by FROM live_timeout_policy",
    )).rows;
    assert.deepEqual(policy, [{ id: 1, max_session_duration_seconds: null, revision: "1", updated_by: "system:migration" }]);
    for (const name of migrations.slice(timeoutIndex + 1)) {
      await symlink(join(sourceDirectory, name), join(migrationDirectory, name));
    }
    assert.deepEqual(
      await applyMigrations(pool, migrationDirectory),
      migrations.slice(timeoutIndex + 1),
      "migrations after 0038 apply normally on the upgraded schema",
    );
    assert.deepEqual(await applyMigrations(pool), [], "the upgraded schema must not reapply any migration");
  } finally {
    await pool.end();
    try {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await adminPool.end();
      await rm(migrationDirectory, { recursive: true, force: true });
    }
  }
});
