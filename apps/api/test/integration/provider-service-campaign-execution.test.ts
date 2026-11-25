import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { CSI_MOBILE_PROVIDER_ID, encodeCsiMobileRef, type ProviderAdapter } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { ProviderService, type ProviderRegistryPort } from "../../src/platform/providers/provider-service.js";
import type { CsiMobileCampaignPolicy } from "../../src/platform/csi-mobile-campaign.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

const now = new Date("2026-11-23T12:00:00.000Z");
const groupRef = encodeCsiMobileRef({
  kind: "group",
  code: "F",
  parent: {
    kind: "competition",
    code: "203",
    parent: {
      kind: "sport",
      code: "MAS",
      parent: { kind: "committee", code: "024" },
    },
  },
});
const activeCampaign: CsiMobileCampaignPolicy = {
  enabled: true,
  campaignId: "offline-sync-execution-test",
  scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
  operations: ["discover", "snapshot"],
  expiresAt: "2030-11-22T13:00:00.000Z",
  automaticSync: false,
};
const expiredCampaign: CsiMobileCampaignPolicy = {
  ...activeCampaign,
  expiresAt: "2026-11-23T11:59:59.999Z",
};

function registry(calls: { snapshots: number }): ProviderRegistryPort {
  const adapter: ProviderAdapter = {
    id: CSI_MOBILE_PROVIDER_ID,
    capabilities: () => ({ discoveryKinds: ["group"], categories: ["league"], attributes: ["matchday_facts"] }),
    async discover() {
      return { providerId: CSI_MOBILE_PROVIDER_ID, items: [], stale: false, diagnostics: [] };
    },
    async snapshot() {
      calls.snapshots += 1;
      throw new Error("expired execution must not invoke the adapter");
    },
  };
  return {
    list: () => [adapter],
    resolve: (providerId) => {
      if (providerId !== adapter.id) throw new Error("provider_not_found");
      return adapter;
    },
  };
}

test("a CSI campaign authorizes sync-now but is rechecked before execution", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `provider_campaign_exec_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    const seasonId = randomUUID();
    const competitionId = randomUUID();
    const bindingId = randomUUID();
    await pool.query(
      "INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI campaign execution','2026-07-01','2027-06-30')",
      [seasonId],
    );
    await pool.query(
      "INSERT INTO competitions(id,name,category,is_official,season_id) VALUES($1,'CSI campaign league','league',true,$2)",
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO provider_bindings
        (id, competition_id, provider_id, source_ref, our_external_participant_ref,
         bound_at_utc, cutoff_at_utc, actor_subject, request_id)
       VALUES($1,$2,$3,$4::jsonb,'team-a',now(),now(),'admin:test',$5)`,
      [bindingId, competitionId, CSI_MOBILE_PROVIDER_ID, JSON.stringify({ ref: groupRef }), randomUUID()],
    );

    const calls = { snapshots: 0 };
    const registryPort = registry(calls);
    const activeService = new ProviderService(
      pool,
      registryPort,
      { networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: activeCampaign },
      () => now,
    );
    const queued = await activeService.syncNow(
      { subject: "admin:test" },
      competitionId,
      { requestId: randomUUID() },
    );
    assert.equal(queued.state, "pending", "an exact active campaign may queue a manual run without enabling the global network flag");

    const expiredService = new ProviderService(
      pool,
      registryPort,
      { networkEnabled: false, offlineProviderIds: new Set(), csiMobileCampaignPolicy: expiredCampaign },
      () => now,
    );
    const failed = await expiredService.executeSyncRun("admin:test", queued.runId);
    assert.equal(failed.state, "failed");
    assert.equal(failed.diagnosticsCode, "provider_access_hold");
    assert.equal(calls.snapshots, 0, "execution must stop before the adapter when the campaign expired after queueing");
  } finally {
    await pool?.end().catch(() => undefined);
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
});

test("a general sync fills a missing own-team venue through the explicit match detail", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `provider_venue_sync_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);

    const seasonId = randomUUID();
    const competitionId = randomUUID();
    const bindingId = randomUUID();
    const ourParticipantId = randomUUID();
    const opponentId = randomUUID();
    const thirdAId = randomUUID();
    const thirdBId = randomUUID();
    const ownMatchId = randomUUID();
    const thirdMatchId = randomUUID();
    await pool.query(
      "INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'Venue sync','2026-07-01','2027-06-30')",
      [seasonId],
    );
    await pool.query(
      "INSERT INTO competitions(id,name,category,is_official,season_id) VALUES($1,'Venue sync league','league',true,$2)",
      [competitionId, seasonId],
    );
    await pool.query(
      `INSERT INTO competition_participants(id,competition_id,display_name)
       VALUES($1,$5,'MIA'),($2,$5,'Loro'),($3,$5,'Terzi A'),($4,$5,'Terzi B')`,
      [ourParticipantId, opponentId, thirdAId, thirdBId, competitionId],
    );
    await pool.query("UPDATE competitions SET our_participant_id=$2 WHERE id=$1", [competitionId, ourParticipantId]);
    await pool.query(
      `INSERT INTO matches
        (id,season_id,competition_id,home_participant_id,away_participant_id,is_official,status,
         scheduled_date,scheduled_time,venue)
       VALUES($1,$2,$3,$4,$5,true,'scheduled','2026-11-25','20:30',NULL),
             ($6,$2,$3,$7,$8,true,'scheduled','2026-11-25','21:00',NULL)`,
      [ownMatchId, seasonId, competitionId, ourParticipantId, opponentId, thirdMatchId, thirdAId, thirdBId],
    );
    await pool.query(
      `INSERT INTO provider_bindings
        (id,competition_id,provider_id,source_ref,our_external_participant_ref,
         bound_at_utc,cutoff_at_utc,actor_subject,request_id)
       VALUES($1,$2,'csi-mobile',$3::jsonb,'team-a',now(),now(),'admin:test',$4)`,
      [bindingId, competitionId, JSON.stringify({ ref: "group-1" }), randomUUID()],
    );
    const link = (ref: string, internalId: string) => pool!.query(
      `INSERT INTO provider_external_links
        (id,binding_id,entity_kind,external_ref,internal_id,status,confidence)
       VALUES($1,$2,'match',$3,$4,'confirmed',1)`,
      [randomUUID(), bindingId, ref, internalId],
    );
    await link("own-ref", ownMatchId);
    await link("third-ref", thirdMatchId);

    let snapshotFinishedAt = 0;
    let refreshStartedAt = 0;
    const detailRefs: string[] = [];
    const snapshotBase = {
      providerId: CSI_MOBILE_PROVIDER_ID,
      externalReferences: ["group-1"],
      acquiredAt: now.toISOString(),
      status: "available" as const,
      diagnostics: [],
      validAcquisition: true,
      officiality: "confirmed" as const,
      categories: ["league" as const],
      attributes: ["matchday_facts" as const],
    };
    const adapter: ProviderAdapter = {
      id: CSI_MOBILE_PROVIDER_ID,
      capabilities: () => ({ discoveryKinds: ["group"], categories: ["league"], attributes: ["matchday_facts"] }),
      async discover() {
        return { providerId: CSI_MOBILE_PROVIDER_ID, items: [], stale: false, diagnostics: [] };
      },
      async snapshot() {
        const result = {
          ...snapshotBase,
          normalizedData: {
            participants: [],
            matches: [],
            facts: [
              { matchRef: "own-ref", status: "scheduled" },
              { matchRef: "third-ref", status: "scheduled" },
            ],
          },
        };
        snapshotFinishedAt = Date.now();
        return result;
      },
      async refreshMatch(_context, request) {
        refreshStartedAt = Date.now();
        detailRefs.push(request.matchRef);
        return {
          ...snapshotBase,
          normalizedData: {
            participants: [],
            matches: [],
            facts: [{ matchRef: request.matchRef, venue: "Palestra Nuova" }],
          },
        };
      },
    };
    const service = new ProviderService(
      pool,
      {
        list: () => [adapter],
        resolve: (providerId) => {
          if (providerId !== adapter.id) throw new Error("provider_not_found");
          return adapter;
        },
      },
      { networkEnabled: true, offlineProviderIds: new Set(), csiMobileCooldownSeconds: 1 },
      () => now,
    );
    const queued = await service.syncNow(
      { subject: "admin:test" },
      competitionId,
      { requestId: randomUUID() },
    );
    const completed = await service.executeSyncRun("admin:test", queued.runId);

    assert.equal(completed.state, "completed");
    assert.equal(completed.appliedCount, 1);
    assert.deepEqual(detailRefs, ["own-ref"], "only the own-team match with a missing venue needs E03");
    assert.ok(refreshStartedAt - snapshotFinishedAt >= 1_000,
      "the follow-up E03 must respect the same global cooldown as the general snapshot");
    const venues = await pool.query<{ id: string; venue: string | null; schedule_revision: number }>(
      "SELECT id, venue, schedule_revision FROM matches WHERE id = ANY($1::uuid[]) ORDER BY id",
      [[ownMatchId, thirdMatchId]],
    );
    assert.deepEqual(venues.rows.find((row) => row.id === ownMatchId), {
      id: ownMatchId, venue: "Palestra Nuova", schedule_revision: 1,
    });
    assert.deepEqual(venues.rows.find((row) => row.id === thirdMatchId), {
      id: thirdMatchId, venue: null, schedule_revision: 0,
    });
  } finally {
    await pool?.end().catch(() => undefined);
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
});
