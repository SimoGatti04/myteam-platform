import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { purgeExpiredLiveTransferInvitations } from "../../src/persistence/live-transfer-invitation-retention.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const databaseUrl = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(databaseUrl);

test("A3 retention purges only terminal invitations after recovery windows in bounded batches", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `live_invite_retention_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID(), opponentId = randomUUID(), matchId = randomUUID();
    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'Retention season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO opponents (id,name) VALUES ($1,'Retention opponent')", [opponentId]);
    await pool.query("INSERT INTO matches (id,season_id,opponent_id,is_official,scheduled_at,status) VALUES ($1,$2,$3,false,now(),'scheduled')", [matchId,seasonId,opponentId]);

    const ids = Object.fromEntries(["expired", "revoked", "pending", "cancelled", "acceptedActive", "acceptedEnded"].map((key) => [key, randomUUID()]));
    const sessions = { pending: randomUUID(), cancelled: randomUUID(), acceptedActive: "", acceptedEnded: randomUUID() };
    sessions.acceptedActive = sessions.pending;
    const proof = "a".repeat(64);
    await pool.query(`INSERT INTO live_sessions (id,match_id,owner_subject,client_id,possession_proof_hash,state,started_at,ended_at,ended_by,termination)
      VALUES ($1,$2,'owner','pending-client',$3,'active',now()-interval '30 days',NULL,NULL,NULL),
             ($4,$2,'owner','cancelled-client',$3,'terminated',now()-interval '30 days',now()-interval '8 days','owner','owner'),
             ($5,$2,'owner','accepted-ended-client',$3,'terminated',now()-interval '30 days',now()-interval '8 days','owner','owner')`,
      [sessions.pending,matchId,proof,sessions.cancelled,sessions.acceptedEnded]);

    const transferIds = Object.fromEntries(["pending", "cancelled", "acceptedActive", "acceptedEnded"].map((key) => [key, randomUUID()]));
    const transferInsert = async (key: keyof typeof transferIds, status: "pending"|"cancelled"|"accepted", sessionKey: keyof typeof sessions) => {
      await pool!.query(`INSERT INTO live_session_transfers
        (id,session_id,match_id,from_client_id,target_client_id,expected_queue_high_watermark,attested_pending_count,attested_in_flight_count,status,requested_by,requested_at,accepted_at,accepted_by,cancelled_at,cancelled_by)
        VALUES ($1,$2,$3,'source-client','target-client',0,0,0,$4,'owner',now()-interval '30 days',$5,$6,$7,$8)`,
        [transferIds[key], sessions[sessionKey], matchId, status,
          status === 'accepted' ? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) : null,
          status === 'accepted' ? 'recipient' : null,
          status === 'cancelled' ? new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) : null,
          status === 'cancelled' ? 'owner' : null]);
    };
    await transferInsert("pending","pending","pending");
    await transferInsert("cancelled","cancelled","cancelled");
    await transferInsert("acceptedActive","accepted","acceptedActive");
    await transferInsert("acceptedEnded","accepted","acceptedEnded");

    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const future = new Date(Date.now() + 60_000);
    const insertInvitation = async (key: keyof typeof ids, options: { expires?: Date; revoked?: Date; transfer?: keyof typeof transferIds }) => {
      await pool!.query(`INSERT INTO live_transfer_invitations
        (id,target_client_id,recipient_subject,recipient_device_proof_hash,code_digest,created_at,expires_at,used_at,revoked_at,bound_transfer_id,created_by,create_request_id,code_nonce)
        VALUES ($1,$2,'recipient',$3,$4,now()-interval '30 days',$5,$6,$7,$8,'recipient',$9,0)`,
        [ids[key],`client-${key}`,proof,randomUUID().replaceAll("-", "").padEnd(64,"0"),
          options.expires ?? old,
          options.transfer ? old : null,
          options.transfer ? null : options.revoked ?? null,
          options.transfer ? transferIds[options.transfer] : null,
          randomUUID()]);
    };
    await insertInvitation("expired", { expires: old });
    await insertInvitation("revoked", { expires: old, revoked: old });
    await insertInvitation("pending", { expires: old, transfer: "pending" });
    await insertInvitation("cancelled", { expires: old, transfer: "cancelled" });
    await insertInvitation("acceptedActive", { expires: old, transfer: "acceptedActive" });
    await insertInvitation("acceptedEnded", { expires: old, transfer: "acceptedEnded" });

    await pool.query(`INSERT INTO live_transfer_invite_resolve_counters (scope_kind,scope_key,window_started_at,attempt_count)
      VALUES ('actor','expired',now()-interval '25 hours',1),
             ('actor','boundary',now()-interval '24 hours 4 minutes',1),
             ('actor','recent',now()-interval '23 hours',1)`);
    await pool.query("INSERT INTO audit_events (id,entity_type,entity_id,operation,source_kind,actor_subject,changes) VALUES ($1,'live_transfer_invitation',$2,'created','admin_entry','recipient','{}'::jsonb)", [randomUUID(),ids.expired]);

    const first = await purgeExpiredLiveTransferInvitations(pool, 2);
    assert.equal(first.invitationsDeleted, 2);
    assert.equal(first.countersDeleted, 1);
    const afterFirst = await pool.query<{ id: string }>("SELECT id FROM live_transfer_invitations ORDER BY id");
    assert.equal(afterFirst.rows.length, 4, "the batch limit is honored");

    const second = await purgeExpiredLiveTransferInvitations(pool, 10);
    assert.equal(second.invitationsDeleted, 2);
    assert.equal(second.countersDeleted, 0);
    const remaining = await pool.query<{ id: string }>("SELECT id FROM live_transfer_invitations ORDER BY id");
    assert.deepEqual(new Set(remaining.rows.map((row) => row.id)), new Set([ids.pending, ids.acceptedActive]));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM live_session_transfers")).rows[0]?.n, 4);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_type='live_transfer_invitation'")).rows[0]?.n, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM live_transfer_invite_resolve_counters")).rows[0]?.n, 2);

    assert.deepEqual(await purgeExpiredLiveTransferInvitations(pool, 10), { invitationsDeleted: 0, countersDeleted: 0 }, "purge is idempotent");
    await assert.rejects(() => purgeExpiredLiveTransferInvitations(pool!, 0), RangeError);
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
