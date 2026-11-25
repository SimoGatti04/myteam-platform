import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createProviderRegistry, encodeCsiMobileRef, MobileCsiClient, type MobileFetchLike } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { createBootProviderRegistry } from "../../src/platform/providers/boot-registry.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

const scope = { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" };
const campaignId = `offline-provider-${randomUUID()}`;
const campaign = {
  enabled: true as const,
  campaignId,
  scope,
  operations: ["discover", "snapshot"] as const,
  expiresAt: "2030-11-22T13:00:00.000Z",
  automaticSync: false as const,
};
const adminHeaders = { authorization: "Bearer provider-admin" };

function fetchStub(calls: { count: number }): MobileFetchLike {
  return async (input) => {
    calls.count += 1;
    const url = new URL(input);
    const keys = ["TACSICodiceComitato", "CODGRUPPO", "CODICE_CAMPIONATO", "GIRONE"];
    const filtri = Object.fromEntries(keys.map((key) => [key, url.searchParams.get(key)]));
    return new Response(JSON.stringify({
      login_error: 0,
      list_sport: [{ ID: "MAS", Text: "Calcio a 5" }],
      list_campionato: [{ ID: "203", Text: "Campionato test" }],
      list_girone: [{ ID: "F", Text: "Girone F" }],
      filtri,
      testata_campionato: { NomeCampionato: "Campionato test" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

function verifier() {
  return async (header: string | undefined) => {
    if (header === "Bearer forbidden") throw new DomainError(403, "admin_authorization_required");
    if (header !== "Bearer provider-admin") throw new DomainError(401, "authentication_required");
    return { subject: "admin:provider-transport-test" };
  };
}

test("generic CSI mobile transport has no per-campaign request quota and keeps the shared guard", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI transport season','2026-07-01','2027-06-30')", [seasonId]);
  await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI transport league','league',true)", [competitionId]);
  await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES(1,'MyTeam',$1,now())", [seasonId]);

  const calls = { count: 0 };
  const legacyCalls = { count: 0 };
  const unlimitedCampaign = { ...campaign };
  const application = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    providerNetworkEnabled: false,
    csiMobileNetworkEnabled: true,
    csiMobileCampaignPolicy: unlimitedCampaign,
    csiMobileCooldownSeconds: 0,
    csiMobileClient: new MobileCsiClient({ maxRequests: 1, fetchImpl: async () => {
      legacyCalls.count += 1;
      return new Response(JSON.stringify({ giornate_list: {} }), { status: 200, headers: { "content-type": "application/json" } });
    } }),
    providerRegistry: createBootProviderRegistry({ pool, campaign: unlimitedCampaign, cooldownSeconds: 0, mobileFetch: fetchStub(calls) }),
    verifyAdminToken: verifier(),
  });
  try {
    const requestId = () => randomUUID();
    const parentRef = encodeCsiMobileRef({ kind: "committee", code: scope.committeeCode });
    const first = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
      headers: adminHeaders,
      payload: { parentRef, requestId: requestId() },
    });
    assert.equal(first.statusCode, 200, first.payload);
    assert.equal(first.json<{ page: { items: { ref: string; kind: string }[] } }>().page.items[0]?.kind, "sport");
    assert.equal(calls.count, 1);

    for (let attempt = 2; attempt <= 12; attempt += 1) {
      const response = await application.inject({
        method: "POST",
        url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
        headers: adminHeaders,
        payload: { parentRef, requestId: requestId() },
      });
      assert.equal(response.statusCode, 200, `attempt ${attempt}: ${response.payload}`);
      assert.equal(calls.count, attempt, "attempts remain allowed beyond the old campaign quota");
    }

    const binding = await application.inject({
      method: "PUT",
      url: `/api/v1/admin/integrations/csi/bindings/${seasonId}/${competitionId}`,
      headers: adminHeaders,
      payload: {
        seasonSegment: "26",
        mobileScope: { comitato: scope.committeeCode, campionato: scope.competitionCode, gruppo: scope.sportCode, girone: scope.groupCode },
        expectedStandingsRows: 2,
        ourTeam: { namespace: "mobile-team-code", value: "1001", confidence: "observed" },
        enabled: true,
      },
    });
    assert.equal(binding.statusCode, 200, binding.payload);
    const legacy = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/csi/mobile/sync-preview",
      headers: adminHeaders,
      payload: { seasonId, competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.notEqual(legacy.statusCode, 429, legacy.payload);
    assert.equal(calls.count, 12, "twelve generic acquisitions remain allowed");
    assert.equal(legacyCalls.count, 1, "the legacy route uses the same guard but is not blocked by a campaign quota");
  } finally {
    await application.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});



test("a durable STOP is scoped to its CSI campaign and remains sticky for that campaign", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_stop_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  const firstCampaign = { ...campaign, campaignId: `stopped-${randomUUID()}` };
  const nextCampaign = { ...campaign, campaignId: `reviewed-${randomUUID()}` };
  const failedCalls = { count: 0 };
  const stoppedApp = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: firstCampaign,
    csiMobileCooldownSeconds: 0,
    providerRegistry: createBootProviderRegistry({
      pool,
      campaign: firstCampaign,
      cooldownSeconds: 0,
      mobileFetch: async () => {
        failedCalls.count += 1;
        return new Response("denied", { status: 403 });
      },
    }),
    verifyAdminToken: verifier(),
  });
  const nextCalls = { count: 0 };
  const nextApp = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: nextCampaign,
    csiMobileCooldownSeconds: 0,
    providerRegistry: createBootProviderRegistry({
      pool,
      campaign: nextCampaign,
      cooldownSeconds: 0,
      mobileFetch: fetchStub(nextCalls),
    }),
    verifyAdminToken: verifier(),
  });
  const parentRef = encodeCsiMobileRef({ kind: "committee", code: scope.committeeCode });
  const post = (application: ReturnType<typeof createApp>) => application.inject({
    method: "POST",
    url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
    headers: adminHeaders,
    payload: { parentRef, requestId: randomUUID() },
  });

  try {
    const failure = await post(stoppedApp);
    assert.equal(failure.statusCode, 502, failure.payload);
    assert.equal(failedCalls.count, 1);
    await stoppedApp.close();

    const allowedNewCampaign = await post(nextApp);
    assert.equal(allowedNewCampaign.statusCode, 200, allowedNewCampaign.payload);
    assert.equal(nextCalls.count, 1, "a newly reviewed campaign has its own STOP identity");

    const stillAllowed = await post(nextApp);
    assert.equal(stillAllowed.statusCode, 200, stillAllowed.payload);
    assert.equal(nextCalls.count, 2, "successful attempts in a new campaign do not inherit an earlier STOP");

    await pool.query(
      `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
       VALUES($1,'csi_mobile_network','global','mobile_network_stopped','external_unofficial','legacy-test','legacy stop',$2::jsonb)`,
      [randomUUID(), JSON.stringify({ surface: "mobile-api", scope: "legacy", stop: true })],
    );
    const legacyStop = await post(nextApp);
    assert.equal(legacyStop.statusCode, 409, legacyStop.payload);
    assert.equal(legacyStop.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(nextCalls.count, 2, "an old STOP without campaign identity blocks acquisitions globally");

    const oldCampaignApp = createApp({
      logger: false,
      pool,
      providerNetworkEnabled: false,
      csiMobileCampaignPolicy: firstCampaign,
      csiMobileCooldownSeconds: 0,
      providerRegistry: createBootProviderRegistry({
        pool,
        campaign: firstCampaign,
        cooldownSeconds: 0,
        mobileFetch: fetchStub({ count: 0 }),
      }),
      verifyAdminToken: verifier(),
    });
    try {
      const remainsStopped = await post(oldCampaignApp);
      assert.equal(remainsStopped.statusCode, 409, remainsStopped.payload);
      assert.equal(remainsStopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    } finally {
      await oldCampaignApp.close();
    }
  } finally {
    await stoppedApp.close();
    await nextApp.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("generic CSI snapshots pass verified D2 identity and reject refs outside the active campaign", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_snapshot_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);

  const snapshotContexts: string[] = [];
  const discoveryContexts: string[] = [];
  const registry = createProviderRegistry([{
    id: "csi-mobile",
    capabilities: () => ({ discoveryKinds: ["committee", "sport", "competition", "group"], categories: [], attributes: [] }),
    discover: async (context) => {
      discoveryContexts.push(context.actorSubject ?? "");
      return { providerId: "csi-mobile", items: [], stale: false, diagnostics: [] };
    },
    snapshot: async (context) => {
      snapshotContexts.push(context.actorSubject ?? "");
      throw new DomainError(503, "provider_access_hold");
    },
  }]);
  const snapshotCampaign = {
    enabled: true as const,
    campaignId: `offline-snapshot-${randomUUID()}`,
    scope,
    operations: ["snapshot"] as const,
    expiresAt: "2030-11-22T13:00:00.000Z",
    automaticSync: false as const,
  };
  const application = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: snapshotCampaign,
    providerRegistry: registry,
    verifyAdminToken: verifier(),
  });
  const discoveryOnlyApplication = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: { ...snapshotCampaign, campaignId: `${snapshotCampaign.campaignId}-discovery-only`, operations: ["discover"] },
    providerRegistry: registry,
    verifyAdminToken: verifier(),
  });
  const groupRef = (groupCode: string) => encodeCsiMobileRef({
    kind: "group", code: groupCode,
    parent: { kind: "competition", code: scope.competitionCode,
      parent: { kind: "sport", code: scope.sportCode,
        parent: { kind: "committee", code: scope.committeeCode } } },
  });
  const postSnapshot = (scopeRef: string, authorization: string | null = adminHeaders.authorization) => application.inject({
    method: "POST",
    url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
    ...(authorization === null ? {} : { headers: { authorization } }),
    payload: { scopeRef, requestId: randomUUID() },
  });
  const postDiscovery = (authorization: string | null = adminHeaders.authorization) => application.inject({
    method: "POST",
    url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
    ...(authorization === null ? {} : { headers: { authorization } }),
    payload: { parentRef: encodeCsiMobileRef({ kind: "committee", code: scope.committeeCode }), requestId: randomUUID() },
  });
  const postSnapshotWithDiscoveryOnlyPolicy = () => discoveryOnlyApplication.inject({
    method: "POST",
    url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
    headers: adminHeaders,
    payload: { scopeRef: groupRef(scope.groupCode), requestId: randomUUID() },
  });

  try {
    const listing = await application.inject({ method: "GET", url: "/api/v1/admin/integrations/providers", headers: adminHeaders });
    assert.equal(listing.statusCode, 200, listing.payload);
    assert.equal(listing.json<{ providers: { id: string; enabled: boolean }[] }>().providers.find(({ id }) => id === "csi-mobile")?.enabled, false,
      "a snapshot-only campaign does not advertise discovery as enabled");

    const operationDenied = await postDiscovery();
    assert.equal(operationDenied.statusCode, 503, operationDenied.payload);
    assert.equal(operationDenied.json<{ error: string }>().error, "provider_access_hold");
    assert.deepEqual(discoveryContexts, [], "a snapshot-only campaign cannot authorize discovery or reach the adapter");

    const allowed = await postSnapshot(groupRef(scope.groupCode));
    assert.equal(allowed.statusCode, 503, allowed.payload);
    assert.deepEqual(snapshotContexts, ["admin:provider-transport-test"], "the verified D2 subject reaches the provider adapter");

    const forged = await postSnapshot(groupRef("other-group"));
    assert.equal(forged.statusCode, 503, forged.payload);
    assert.deepEqual(snapshotContexts, ["admin:provider-transport-test"], "an out-of-campaign scope is rejected before the adapter");

    const unauthenticated = await postSnapshot(groupRef(scope.groupCode), null);
    assert.equal(unauthenticated.statusCode, 401, unauthenticated.payload);
    assert.deepEqual(snapshotContexts, ["admin:provider-transport-test"], "unauthenticated requests never reach the adapter");

    const forbidden = await postSnapshot(groupRef(scope.groupCode), "Bearer forbidden");
    assert.equal(forbidden.statusCode, 403, forbidden.payload);
    assert.deepEqual(snapshotContexts, ["admin:provider-transport-test"], "D2-denied requests never reach the adapter");

    const snapshotDenied = await postSnapshotWithDiscoveryOnlyPolicy();
    assert.equal(snapshotDenied.statusCode, 503, snapshotDenied.payload);
    assert.equal(snapshotDenied.json<{ error: string }>().error, "provider_access_hold");
    assert.deepEqual(snapshotContexts, ["admin:provider-transport-test"], "a discover-only campaign cannot authorize snapshot or reach the adapter");
  } finally {
    await discoveryOnlyApplication.close();
    await application.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("generic CSI snapshot acquires calendar and participants under separate guarded leases", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_snapshot_data_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI snapshot season','2026-07-01','2027-06-30')", [seasonId]);
  await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI snapshot league','league',true)", [competitionId]);
  await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES(1,'MyTeam',$1,now())", [seasonId]);
  const snapshotCampaign = {
    ...campaign,
    campaignId: `snapshot-data-${randomUUID()}`,
    operations: ["snapshot"] as const,
  };
  const calls: string[] = [];
  const legacyCalls = { count: 0 };
  let participantMismatch = false;
  let releaseFirstFetch!: () => void;
  let markFirstFetchStarted!: () => void;
  const firstFetchGate = new Promise<void>((resolve) => { releaseFirstFetch = resolve; });
  const firstFetchStarted = new Promise<void>((resolve) => { markFirstFetchStarted = resolve; });
  const mobileFetch: MobileFetchLike = async (input) => {
    const url = new URL(input);
    const operation = url.searchParams.get("action") ?? "";
    calls.push(operation);
    if (calls.length === 1) {
      markFirstFetchStarted();
      await firstFetchGate;
    }
    const filtri = {
      TACSICodiceComitato: url.searchParams.get("TACSICodiceComitato"),
      CODGRUPPO: url.searchParams.get("CODGRUPPO"),
      CODICE_CAMPIONATO: url.searchParams.get("CODICE_CAMPIONATO"),
      GIRONE: url.searchParams.get("GIRONE"),
    };
    const body = operation === "incontro_list"
      ? {
          filtri,
          giornate_list: {
            "day-a": {
              INCONTRO_AR: "round-1",
              DATA_CALENDARIO: "04/10/2026",
              incontri_list: [{
                INCONTRO: "match-1",
                SQUADRA1: "team-1", SQUADRA1_NOME: "Home",
                SQUADRA2: "team-2", SQUADRA2_NOME: "Away",
                DATA_CALENDARIO: "04/10/2026", DATA_EFFETTIVA: "04/10/2026",
                ORA_EFFETTIVA: "20:30", CG_NOME: "Palestra",
                Risultato_finale_squadra1: "2", Risultato_finale_squadra2: "1",
                _RisultatoUfficialeInserito: 1,
              }],
            },
          },
        }
      : {
          filtri,
          classifica_list: participantMismatch
            ? [{ CODICE: "team-1", NOME: "Home", SOCIETA: "Club Home" }]
            : [
                { CODICE: "team-1", NOME: "Home", SOCIETA: "Club Home" },
                { CODICE: "team-2", NOME: "Away", SOCIETA: "Club Away" },
              ],
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const application = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    providerNetworkEnabled: false,
    csiMobileNetworkEnabled: true,
    csiMobileCampaignPolicy: snapshotCampaign,
    csiMobileCooldownSeconds: 1,
    csiMobileClient: new MobileCsiClient({ maxRequests: 1, fetchImpl: async () => {
      legacyCalls.count += 1;
      return new Response(JSON.stringify({ giornate_list: {} }), { status: 200, headers: { "content-type": "application/json" } });
    } }),
    providerRegistry: createBootProviderRegistry({ pool, campaign: snapshotCampaign, cooldownSeconds: 1, mobileFetch }),
    verifyAdminToken: verifier(),
  });
  const groupRef = encodeCsiMobileRef({
    kind: "group", code: scope.groupCode,
    parent: { kind: "competition", code: scope.competitionCode,
      parent: { kind: "sport", code: scope.sportCode,
        parent: { kind: "committee", code: scope.committeeCode } } },
  });

  try {
    const binding = await application.inject({
      method: "PUT",
      url: `/api/v1/admin/integrations/csi/bindings/${seasonId}/${competitionId}`,
      headers: adminHeaders,
      payload: {
        seasonSegment: "26",
        mobileScope: { comitato: scope.committeeCode, campionato: scope.competitionCode, gruppo: scope.sportCode, girone: scope.groupCode },
        expectedStandingsRows: 2,
        ourTeam: { namespace: "mobile-team-code", value: "team-1", confidence: "observed" },
        enabled: true,
      },
    });
    assert.equal(binding.statusCode, 200, binding.payload);
    const firstSnapshot = application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
      headers: adminHeaders,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
    await firstFetchStarted;
    const concurrentSnapshot = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
      headers: adminHeaders,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
    assert.equal(concurrentSnapshot.statusCode, 429, concurrentSnapshot.payload);
    assert.equal(concurrentSnapshot.json<{ error: string }>().error, "csi_mobile_acquisition_in_progress");
    assert.deepEqual(calls, ["incontro_list"], "a concurrent snapshot cannot interleave a source GET");
    const concurrentLegacy = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/csi/mobile/sync-preview",
      headers: adminHeaders,
      payload: {
        seasonId,
        competitionId,
        appVersion: "0.0.0-test",
        timeZone: "Europe/Rome",
      },
    });
    assert.equal(concurrentLegacy.statusCode, 429, concurrentLegacy.payload);
    assert.equal(concurrentLegacy.json<{ error: string }>().error, "csi_mobile_acquisition_in_progress");
    assert.equal(legacyCalls.count, 0, "the legacy route shares the global in-flight lease with snapshot GETs");
    releaseFirstFetch();
    const response = await firstSnapshot;
    assert.equal(response.statusCode, 201, response.payload);
    const result = response.json<{
      validAcquisition: boolean;
      requiresCompetitionMetadata: boolean;
      participants: { ref: string }[];
    }>();
    assert.equal(result.validAcquisition, true);
    assert.equal(result.requiresCompetitionMetadata, true);
    assert.deepEqual(result.participants.map(({ ref }) => ref), ["team-2", "team-1"], "snapshot summary is ordered by display name");
    assert.deepEqual(calls, ["incontro_list", "classifica"]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await pool.query("DELETE FROM provider_snapshots WHERE binding_id IS NULL");
    participantMismatch = true;
    const inconsistent = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
      headers: adminHeaders,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
    assert.equal(inconsistent.statusCode, 502, inconsistent.payload);
    assert.equal(inconsistent.json<{ error: string }>().error, "csi_mobile_snapshot_incomplete");
    assert.deepEqual(calls, ["incontro_list", "classifica", "incontro_list", "classifica"]);
    const stopped = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
      headers: adminHeaders,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(calls.length, 4, "the durable STOP prevents any later source request");
    const attempts = await pool.query<{ count: string; minimum_gap_ms: number | null }>(
      `SELECT count(*)::text AS count,
              min(gap_ms)::int AS minimum_gap_ms
       FROM (
         SELECT extract(epoch FROM recorded_at - lag(recorded_at) OVER (ORDER BY recorded_at)) * 1000 AS gap_ms
         FROM audit_events
         WHERE entity_type='csi_mobile_network' AND operation='mobile_network_attempt' AND changes->>'campaignId'=$1
       ) attempts`,
      [snapshotCampaign.campaignId],
    );
    assert.equal(attempts.rows[0]?.count, "4", "each source document consumes its own durable lease attempt");
    assert.ok(Number(attempts.rows[0]?.minimum_gap_ms) >= 900, "every GET waits for the configured inter-request cooldown");
  } finally {
    releaseFirstFetch();
    await application.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("CSI snapshot confirmation imports, binds and applies through sync-now without publishing unapproved data", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_vertical_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  const seasonId = randomUUID();
  await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'2026/2027','2026-08-01','2027-07-31')", [seasonId]);
  await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES(1,'MyTeam',$1,now())", [seasonId]);

  const snapshotCampaign = {
    ...campaign,
    campaignId: `vertical-${randomUUID()}`,
  };
  const calls: string[] = [];
  const mobileFetch: MobileFetchLike = async (input) => {
    const url = new URL(input);
    const operation = url.searchParams.get("action") ?? "";
    calls.push(operation);
    const filtri = {
      TACSICodiceComitato: url.searchParams.get("TACSICodiceComitato"),
      CODGRUPPO: url.searchParams.get("CODGRUPPO"),
      CODICE_CAMPIONATO: url.searchParams.get("CODICE_CAMPIONATO"),
      GIRONE: url.searchParams.get("GIRONE"),
    };
    const body = operation === "incontro_list"
      ? {
          filtri,
          giornate_list: { "day-a": { incontri_list: [{
            INCONTRO: "match-1",
            SQUADRA1: "team-1", SQUADRA1_NOME: "MyTeam",
            SQUADRA2: "team-2", SQUADRA2_NOME: "Opponent",
            DATA_CALENDARIO: "25/11/2026", DATA_EFFETTIVA: "25/11/2026",
            ORA_EFFETTIVA: "20:30", CG_NOME: "Palestra",
            Risultato_finale_squadra1: "2", Risultato_finale_squadra2: "1",
            _RisultatoUfficialeInserito: 1,
          }] } },
        }
      : { filtri, classifica_list: [
          { CODICE: "team-1", NOME: "MyTeam", SOCIETA: "Club Home" },
          { CODICE: "team-2", NOME: "Opponent", SOCIETA: "Club Away" },
        ] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

  let executeQueuedRun: ((actorSubject: string, runId: string) => Promise<{ state: string; appliedCount: number; conflictCount: number; diagnosticsCode: string | null }>) | undefined;
  const application = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: snapshotCampaign,
    csiMobileCooldownSeconds: 0,
    providerRegistry: createBootProviderRegistry({ pool, campaign: snapshotCampaign, cooldownSeconds: 0, mobileFetch }),
    providerServiceCreated: (service) => { executeQueuedRun = service.executeSyncRun.bind(service); },
    verifyAdminToken: verifier(),
  });
  const groupRef = encodeCsiMobileRef({
    kind: "group", code: scope.groupCode,
    parent: { kind: "competition", code: scope.competitionCode,
      parent: { kind: "sport", code: scope.sportCode,
        parent: { kind: "committee", code: scope.committeeCode } } },
  });

  try {
    const headers = adminHeaders;
    const snapshotResponse = await application.inject({
      method: "POST", url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots", headers,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
    assert.equal(snapshotResponse.statusCode, 201, snapshotResponse.payload);
    const snapshot = snapshotResponse.json<{ snapshotId: string; participants: { ref: string }[] }>();
    assert.deepEqual(snapshot.participants.map(({ ref }) => ref), ["team-1", "team-2"]);

    const invalidTimeZoneImport = await application.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "csi-mobile", sourceRef: { ref: groupRef }, snapshotId: snapshot.snapshotId,
        seasonId, ourParticipantRef: "team-1", confirmedSchedule: true, timeZone: "Mars/Olympus",
        competitionMetadata: { name: "CSI Test Competition", category: "league", isOfficial: true },
        requestId: randomUUID(),
      },
    });
    assert.equal(invalidTimeZoneImport.statusCode, 422, invalidTimeZoneImport.payload);
    assert.equal(invalidTimeZoneImport.json<{ error: string }>().error, "provider_time_zone_invalid");

    const importedResponse = await application.inject({
      method: "POST", url: "/api/v1/admin/competitions/import", headers,
      payload: {
        providerId: "csi-mobile", sourceRef: { ref: groupRef }, snapshotId: snapshot.snapshotId,
        seasonId, ourParticipantRef: "team-1", confirmedSchedule: true,
        competitionMetadata: { name: "CSI Test Competition", category: "league", isOfficial: true },
        timeZone: "Europe/Rome",
        requestId: randomUUID(),
      },
    });
    assert.equal(importedResponse.statusCode, 201, importedResponse.payload);
    const imported = importedResponse.json<{ competitionId: string; bindingId: string; matchIds: string[] }>();
    assert.equal(imported.matchIds.length, 1);
    // Matches are public by default after the explicit Admin import. Unpublish
    // this fixture so the following sync-now check still proves that provider
    // application does not republish a deliberately private match.
    await pool.query("UPDATE matches SET published_at = NULL WHERE id = $1", [imported.matchIds[0]]);
    const bindingReadback = await application.inject({
      method: "GET", url: `/api/v1/admin/competitions/${imported.competitionId}/provider-binding`, headers,
    });
    assert.equal(bindingReadback.statusCode, 200, bindingReadback.payload);
    assert.equal(bindingReadback.json<{ binding: { timeZone: string | null } }>().binding.timeZone, "Europe/Rome");

    const queuedResponse = await application.inject({
      method: "POST", url: `/api/v1/admin/competitions/${imported.competitionId}/sync-now`, headers,
      payload: { requestId: randomUUID() },
    });
    assert.equal(queuedResponse.statusCode, 202, queuedResponse.payload);
    const queued = queuedResponse.json<{ runId: string; state: string }>();
    assert.equal(queued.state, "pending");
    assert.ok(executeQueuedRun, "the integration captures the service execution seam");
    const completed = await executeQueuedRun("admin:provider-transport-test", queued.runId);
    assert.equal(completed.state, "completed");
    assert.equal(completed.appliedCount, 1, JSON.stringify(completed));
    assert.deepEqual(calls, ["incontro_list", "classifica", "incontro_list", "classifica"]);

    const readback = await pool.query<{ home_score: number; away_score: number; source_kind: string }>(
      `SELECT result.home_score,result.away_score,result.source_kind
       FROM match_results result WHERE result.match_id=$1`, [imported.matchIds[0]],
    );
    assert.deepEqual(readback.rows[0], { home_score: 2, away_score: 1, source_kind: "external_official" });
    const timezoneAudit = await pool.query<{ changes: { timeZone?: string | null } }>(
      `SELECT changes FROM audit_events WHERE entity_type='competition' AND entity_id=$1
       AND operation='provider_competition_imported'`, [imported.competitionId],
    );
    assert.equal(timezoneAudit.rows[0]?.changes.timeZone, "Europe/Rome");
    const leaseActors = await pool.query<{ actor_subject: string; count: string }>(
      `SELECT actor_subject,count(*)::text AS count FROM audit_events
       WHERE entity_type='csi_mobile_network' AND operation='mobile_network_attempt'
         AND changes->>'campaignId'=$1 GROUP BY actor_subject`, [snapshotCampaign.campaignId],
    );
    assert.deepEqual(leaseActors.rows, [{ actor_subject: "admin:provider-transport-test", count: "4" }],
      "snapshot and sync acquisitions keep the verified Admin subject in the guard journal");

    const publicStats = await application.inject({ method: "GET", url: "/api/v1/public/stats" });
    assert.equal(publicStats.statusCode, 200, publicStats.payload);
    assert.equal(publicStats.json<{ team: { recordedMatches: number } }>().team.recordedMatches, 0,
      "provider apply alone does not publish an imported match to anonymous readers");
    assert.doesNotMatch(publicStats.body, /Opponent|2-1/);
  } finally {
    await application.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("an unusable generic discovery response opens a durable campaign STOP before another fetch", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_provider_invalid_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);

  const invalidCampaign = { ...campaign, campaignId: `invalid-${randomUUID()}` };
  const calls = { count: 0 };
  const application = createApp({
    logger: false,
    pool,
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: invalidCampaign,
    providerRegistry: createBootProviderRegistry({
      pool,
      campaign: invalidCampaign,
      cooldownSeconds: 0,
      mobileFetch: async () => {
        calls.count += 1;
        return new Response(JSON.stringify({
          login_error: 0,
          list_sport: [{ ID: "MAS", Text: "Calcio a 5" }],
          filtri: {
            TACSICodiceComitato: scope.committeeCode,
            CODGRUPPO: null,
            CODICE_CAMPIONATO: null,
            GIRONE: null,
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
    verifyAdminToken: verifier(),
  });
  const parentRef = encodeCsiMobileRef({ kind: "committee", code: scope.committeeCode });
  const post = () => application.inject({
    method: "POST",
    url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
    headers: adminHeaders,
    payload: { parentRef, requestId: randomUUID() },
  });

  try {
    const invalid = await post();
    assert.equal(invalid.statusCode, 502, invalid.payload);
    assert.equal(invalid.json<{ error: string }>().error, "csi_mobile_filters_not_parsable");
    assert.equal(calls.count, 1);

    const stopped = await post();
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(calls.count, 1, "a malformed HTTP 200 response must stop the campaign before another fetch");
  } finally {
    await application.close();
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});

test("generic CSI mobile acquisition stops durably for every source anomaly", { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));

  interface Anomaly {
    name: string;
    status: number;
    body: string;
    contentType: string;
    headers?: Record<string, string>;
    throwAbort?: boolean;
    expectedStatus: number;
    expectedError: string;
  }
  const anomalies: Anomaly[] = [
    { name: "403", status: 403, body: "denied", contentType: "application/json", expectedStatus: 502, expectedError: "csi_mobile_source_unavailable" },
    { name: "429", status: 429, body: "slow down", contentType: "application/json", headers: { "retry-after": "60" }, expectedStatus: 429, expectedError: "csi_mobile_source_rate_limited" },
    { name: "challenge-200", status: 200, body: "<html>challenge</html>", contentType: "text/html", expectedStatus: 502, expectedError: "csi_mobile_source_unavailable" },
    { name: "5xx", status: 503, body: "unavailable", contentType: "application/json", expectedStatus: 502, expectedError: "csi_mobile_source_unavailable" },
    { name: "redirect", status: 302, body: "", contentType: "application/json", headers: { location: "https://example.invalid/" }, expectedStatus: 502, expectedError: "csi_mobile_source_unavailable" },
    { name: "invalid-json", status: 200, body: "{", contentType: "application/json", expectedStatus: 502, expectedError: "csi_mobile_source_unavailable" },
    {
      name: "scope-mismatch",
      status: 200,
      body: JSON.stringify({
        login_error: 0,
        list_sport: [{ ID: "MAS", Text: "Calcio a 5" }],
        list_campionato: [],
        list_girone: [],
        filtri: { TACSICodiceComitato: "999" },
      }),
      contentType: "application/json",
      expectedStatus: 502,
      expectedError: "csi_mobile_scope_mismatch",
    },
    { name: "timeout", status: 0, body: "", contentType: "application/json", throwAbort: true, expectedStatus: 504, expectedError: "csi_mobile_source_timeout" },
  ];

  const parentRef = encodeCsiMobileRef({ kind: "committee", code: scope.committeeCode });
  for (const anomaly of anomalies) {
    const adminPool = new Pool({ connectionString: databaseUrl });
    const schema = `csi_anomaly_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    const anomalyCampaign = {
      ...campaign,
      campaignId: `anomaly-${anomaly.name}-${randomUUID()}`,
    };
    const firstCalls = { count: 0 };
    const firstApp = createApp({
      logger: false,
      pool,
      providerNetworkEnabled: false,
      csiMobileCampaignPolicy: anomalyCampaign,
      csiMobileCooldownSeconds: 0,
      providerRegistry: createBootProviderRegistry({
        pool,
        campaign: anomalyCampaign,
        cooldownSeconds: 0,
        mobileFetch: async () => {
          firstCalls.count += 1;
          if (anomaly.throwAbort === true) {
            const aborted = new Error("aborted");
            aborted.name = "AbortError";
            throw aborted;
          }
          return new Response(anomaly.body, {
            status: anomaly.status,
            headers: { "content-type": anomaly.contentType, ...(anomaly.headers ?? {}) },
          });
        },
      }),
      verifyAdminToken: verifier(),
    });
    try {
      const failed = await firstApp.inject({
        method: "POST",
        url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
        headers: adminHeaders,
        payload: { parentRef, requestId: randomUUID() },
      });
      assert.equal(failed.statusCode, anomaly.expectedStatus, `${anomaly.name}: ${failed.payload}`);
      assert.equal(failed.json<{ error: string }>().error, anomaly.expectedError, anomaly.name);
      assert.equal(firstCalls.count, 1, `${anomaly.name}: exactly one acquisition attempt`);
    } finally {
      await firstApp.close();
    }

    const restartCalls = { count: 0 };
    const restarted = createApp({
      logger: false,
      pool,
      providerNetworkEnabled: false,
      csiMobileCampaignPolicy: anomalyCampaign,
      csiMobileCooldownSeconds: 0,
      providerRegistry: createBootProviderRegistry({
        pool,
        campaign: anomalyCampaign,
        cooldownSeconds: 0,
        mobileFetch: async () => {
          restartCalls.count += 1;
          return new Response("unexpected", { status: 200, headers: { "content-type": "application/json" } });
        },
      }),
      verifyAdminToken: verifier(),
    });
    try {
      const stopped = await restarted.inject({
        method: "POST",
        url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
        headers: adminHeaders,
        payload: { parentRef, requestId: randomUUID() },
      });
      assert.equal(stopped.statusCode, 409, `${anomaly.name} after restart: ${stopped.payload}`);
      assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped", anomaly.name);
      assert.equal(restartCalls.count, 0, `${anomaly.name}: a durable stop must not open another socket`);
    } finally {
      await restarted.close();
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    }
  }
});
