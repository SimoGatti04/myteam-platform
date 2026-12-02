import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { encodeCsiMobileRef } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { ProviderScheduler } from "../../src/platform/providers/provider-scheduler.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("A4 scheduler runs once per Europe/Rome day from 23:00 and skips archived seasons", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `a4s_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    const activeSeason = randomUUID();
    const archivedSeason = randomUUID();
    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on,status,archived_at) VALUES ($1,'A','2026-09-01','2027-06-30','active',NULL)", [activeSeason]);
    await pool.query("INSERT INTO seasons (id,label,starts_on,ends_on,status,archived_at) VALUES ($1,'B','2025-09-01','2026-06-30','archived',clock_timestamp())", [archivedSeason]);

    const competition = randomUUID();
    await pool.query("INSERT INTO competitions (id,name,category,is_official,season_id) VALUES ($1,'Lega','league',true,$2)", [competition, activeSeason]);
    const archivedCompetition = randomUUID();
    await pool.query("INSERT INTO competitions (id,name,category,is_official,season_id) VALUES ($1,'Old','league',true,$2)", [archivedCompetition, archivedSeason]);

    for (const target of [competition, archivedCompetition]) {
      await pool.query(
        `INSERT INTO provider_bindings
          (id, competition_id, provider_id, source_ref, our_external_participant_ref,
           bound_at_utc, cutoff_at_utc, actor_subject, request_id)
         VALUES ($1, $2, 'stub-provider', '{}'::jsonb, 'us', transaction_timestamp(), transaction_timestamp(), 'admin', $3)`,
        [randomUUID(), target, randomUUID()],
      );
    }

    const csiCompetition = randomUUID();
    await pool.query("INSERT INTO competitions (id,name,category,is_official,season_id) VALUES ($1,'CSI','league',true,$2)", [csiCompetition, activeSeason]);
    const csiBinding = randomUUID();
    const scopedRef = encodeCsiMobileRef({
      kind: "group", code: "G1",
      parent: { kind: "competition", code: "L1",
        parent: { kind: "sport", code: "F5", parent: { kind: "committee", code: "MI" } } },
    });
    await pool.query(
      `INSERT INTO provider_bindings
        (id, competition_id, provider_id, source_ref, our_external_participant_ref,
         bound_at_utc, cutoff_at_utc, daily_sync_times, actor_subject, request_id)
       VALUES ($1, $2, 'csi-mobile', $3::jsonb, 'us', transaction_timestamp(), transaction_timestamp(),
               ARRAY['23:00','23:30'], 'admin', $4)`,
      [csiBinding, csiCompetition, JSON.stringify({ ref: scopedRef }), randomUUID()],
    );

    const hold = new ProviderScheduler(pool, { networkEnabled: false, offlineProviderIds: new Set() },
      () => new Date("2026-11-20T10:15:00.000Z"));
    assert.deepEqual(await hold.runOnce(), { hold: true, examined: 0, scheduled: 0, skipped: 0 });
    const afterHold = await pool.query("SELECT count(*)::int AS count FROM provider_sync_runs");
    assert.equal(afterHold.rows[0]!.count, 0);

    const campaignHold = new ProviderScheduler(pool, {
      networkEnabled: true,
      offlineProviderIds: new Set(),
      csiMobileCampaignPolicy: {
        enabled: true,
        campaignId: "manual-csi-campaign",
        scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" },
        operations: ["discover", "snapshot"],
        automaticSync: false,
      },
    }, () => new Date("2026-11-20T10:15:00.000Z"));
    assert.deepEqual(await campaignHold.runOnce(), { hold: true, examined: 0, scheduled: 0, skipped: 0 });
    const afterCampaignHold = await pool.query("SELECT count(*)::int AS count FROM provider_sync_runs");
    assert.equal(afterCampaignHold.rows[0]!.count, 0, "a manual campaign never schedules background runs");

    const live = new ProviderScheduler(pool, { networkEnabled: true, offlineProviderIds: new Set() },
      () => new Date("2026-11-20T21:59:00.000Z"));
    const before23 = await live.runOnce();
    assert.equal(before23.scheduled, 0,
      "Europe/Rome 22:59 must not start the daily sync");

    const at23 = new ProviderScheduler(pool, { networkEnabled: true, offlineProviderIds: new Set() },
      () => new Date("2026-11-20T22:00:00.000Z"));
    const first = await at23.runOnce();
    assert.equal(first.hold, false);
    assert.equal(first.examined, 2, "archived season bindings are never scheduled");
    assert.equal(first.scheduled, 1);
    assert.equal(first.skipped, 1, "the generic network opt-in never schedules CSI without its exact campaign");
    const second = await at23.runOnce();
    assert.equal(second.scheduled, 0);
    assert.equal(second.skipped, 2);
    const runs = await pool.query<{ trigger: string; state: string; binding_id: string }>(
      "SELECT trigger, state, binding_id FROM provider_sync_runs",
    );
    assert.equal(runs.rows.length, 1);
    assert.equal(runs.rows[0]!.trigger, "scheduled");
    assert.equal(runs.rows[0]!.state, "pending");

    const csiCampaignPolicy = {
      enabled: true as const,
      campaignId: "daily-csi-campaign",
      scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" },
      operations: ["snapshot"] as const,
      automaticSync: true,
    };
    const csiDaily = new ProviderScheduler(pool, {
      networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: csiCampaignPolicy,
    }, () => new Date("2026-11-20T22:00:00.000Z"));
    assert.equal((await csiDaily.runOnce()).scheduled, 1, "only the campaign's exact CSI binding is scheduled");
    assert.equal((await csiDaily.runOnce()).scheduled, 0, "the same CSI binding runs at most once that local day");
    const csiRuns = await pool.query<{ binding_id: string; dedup_key: string }>(
      "SELECT binding_id, dedup_key FROM provider_sync_runs WHERE binding_id=$1",
      [csiBinding],
    );
    assert.deepEqual(csiRuns.rows, [{ binding_id: csiBinding, dedup_key: "scheduled:2026-11-20:23:00" }]);

    const secondSlot = new ProviderScheduler(pool, {
      networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: csiCampaignPolicy,
    }, () => new Date("2026-11-20T22:30:00.000Z"));
    assert.equal((await secondSlot.runOnce()).scheduled, 0,
      "a pending run prevents overlapping execution for the same binding");
    await pool.query("UPDATE provider_sync_runs SET state='completed', completed_at=clock_timestamp() WHERE binding_id=$1", [csiBinding]);
    assert.equal((await secondSlot.runOnce()).scheduled, 1,
      "the second slot queues once the earlier run is complete");
    const slotRuns = await pool.query<{ dedup_key: string }>(
      "SELECT dedup_key FROM provider_sync_runs WHERE binding_id=$1 ORDER BY dedup_key",
      [csiBinding],
    );
    assert.deepEqual(slotRuns.rows, [
      { dedup_key: "scheduled:2026-11-20:23:00" },
      { dedup_key: "scheduled:2026-11-20:23:30" },
    ]);

    await pool.query("UPDATE provider_sync_runs SET state='completed', completed_at=clock_timestamp()");
    await pool.query("UPDATE provider_bindings SET daily_sync_times=ARRAY[]::text[] WHERE id=$1", [csiBinding]);
    const followingCsiDay = new ProviderScheduler(pool, {
      networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: csiCampaignPolicy,
    }, () => new Date("2031-11-20T22:00:00.000Z"));
    assert.equal((await followingCsiDay.runOnce()).scheduled, 0, "an empty schedule disables the binding");
    await pool.query("UPDATE provider_bindings SET daily_sync_times=ARRAY['23:00'] WHERE id=$1", [csiBinding]);
    assert.equal((await followingCsiDay.runOnce()).scheduled, 1, "an enabled schedule keeps working without campaign renewal");

    const laterSameDay = new ProviderScheduler(pool, { networkEnabled: true, offlineProviderIds: new Set() },
      () => new Date("2026-11-20T22:15:00.000Z"));
    assert.equal((await laterSameDay.runOnce()).scheduled, 0, "a completed run still deduplicates the same local day");

    const nextDay = new ProviderScheduler(pool, { networkEnabled: true, offlineProviderIds: new Set() },
      () => new Date("2026-11-21T22:00:00.000Z"));
    assert.equal((await nextDay.runOnce()).scheduled, 1, "the next local day gets one scheduled run");
  } finally {
    await pool?.end().catch(() => undefined);
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
});
