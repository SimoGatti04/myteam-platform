import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const databaseUrl = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(databaseUrl);

test("migration 0039 preserves existing LIVE transfers and adds scoped invitation constraints", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `upgrade_0039_${randomUUID().replaceAll("-", "")}`;
  const migrationDirectory = await mkdtemp(join(fileURLToPath(new URL(".", import.meta.url)), ".migration-upgrade-0039-"));
  let pool: Pool | undefined;
  try {
    const all = expectedMigrationNames();
    const target = "0039-live-transfer-invitations.sql";
    const targetIndex = all.indexOf(target);
    assert.ok(targetIndex > 0, "migration 0039 must be present in the expected chain");
    assert.equal(all[targetIndex - 1], "0038-live-session-auto-close.sql");
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    const sourceDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
    for (const name of all.slice(0, targetIndex)) await symlink(join(sourceDirectory, name), join(migrationDirectory, name));
    assert.deepEqual(await applyMigrations(pool, migrationDirectory), all.slice(0, targetIndex));

    const seasonId = randomUUID();
    const opponentId = randomUUID();
    const matchId = randomUUID();
    const sessionId = randomUUID();
    const transferId = randomUUID();
    await pool.query("INSERT INTO seasons (id, label, starts_on, ends_on) VALUES ($1,'A3 upgrade','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents (id, name) VALUES ($1,'A3 opponent')", [opponentId]);
    await pool.query("INSERT INTO matches (id,season_id,opponent_id,is_official,scheduled_at,status) VALUES ($1,$2,$3,false,now(),'scheduled')", [matchId,seasonId,opponentId]);
    await pool.query(
      `INSERT INTO live_sessions (id,match_id,owner_subject,client_id,possession_proof_hash,state)
       VALUES ($1,$2,'a3-source','source-device',$3,'active')`, [sessionId,matchId,"a".repeat(64)],
    );
    await pool.query(
      `INSERT INTO live_session_transfers
       (id,session_id,match_id,from_client_id,target_client_id,expected_queue_high_watermark,attested_pending_count,attested_in_flight_count,status,requested_by)
       VALUES ($1,$2,$3,'source-device','target-device',0,0,0,'pending','a3-source')`, [transferId,sessionId,matchId],
    );

    for (const name of all.slice(targetIndex)) await symlink(join(sourceDirectory, name), join(migrationDirectory, name));
    assert.deepEqual(await applyMigrations(pool, migrationDirectory), all.slice(targetIndex));
    assert.deepEqual(await pool.query("SELECT id,status FROM live_session_transfers WHERE id=$1", [transferId]).then(({ rows }) => rows), [{ id: transferId, status: "pending" }]);
    assert.equal((await pool.query("SELECT max_session_duration_seconds FROM live_timeout_policy WHERE id=1")).rows[0]?.max_session_duration_seconds, null);
    assert.deepEqual((await pool.query("SELECT count(*)::int AS count FROM live_transfer_invitations")).rows[0], { count: 0 });
    assert.deepEqual((await pool.query("SELECT count(*)::int AS count FROM live_transfer_invite_resolve_counters")).rows[0], { count: 0 });
    await assert.rejects(pool.query(
      `INSERT INTO live_transfer_invitations
       (id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,expires_at,created_by,create_request_id)
       VALUES ($1,'target-device','recipient',$2,$3,clock_timestamp()+interval '5 minutes','recipient',$4)`,
      [randomUUID(),"b".repeat(64),"c".repeat(64),randomUUID()],
    ).then(() => pool!.query(
      `INSERT INTO live_transfer_invitations
       (id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,expires_at,created_by,create_request_id)
       VALUES ($1,'target-device','recipient',$2,$3,clock_timestamp()+interval '5 minutes','recipient',$4)`,
      [randomUUID(),"b".repeat(64),"d".repeat(64),randomUUID()],
    )), /live_transfer_invitations_one_unconsumed_idx/);
    assert.deepEqual(await applyMigrations(pool), []);
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    await rm(migrationDirectory, { recursive: true, force: true });
  }
});
