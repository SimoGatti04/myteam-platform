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
  maxAttempts: 1,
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

test("generic CSI mobile transport uses the campaign guard and durable shared attempt budget", { skip: !databaseUrl }, async () => {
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
  const application = createApp({
    logger: false,
    pool,
    csiIngestionEnabled: true,
    providerNetworkEnabled: false,
    csiMobileNetworkEnabled: true,
    csiMobileCampaignPolicy: campaign,
    csiMobileCooldownSeconds: 0,
    csiMobileClient: new MobileCsiClient({ maxRequests: 1, fetchImpl: async () => {
      legacyCalls.count += 1;
      return new Response(JSON.stringify({ giornate_list: {} }), { status: 200, headers: { "content-type": "application/json" } });
    } }),
    providerRegistry: createBootProviderRegistry({ pool, campaign, cooldownSeconds: 0, mobileFetch: fetchStub(calls) }),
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

    const exhausted = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/discover",
      headers: adminHeaders,
      payload: { parentRef, requestId: requestId() },
    });
    assert.equal(exhausted.statusCode, 429, exhausted.payload);
    assert.equal(exhausted.json<{ error: string }>().error, "csi_mobile_campaign_budget_exhausted");
    assert.equal(calls.count, 1, "a second generic acquisition must not exceed the durable campaign budget");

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
    assert.equal(legacy.statusCode, 429, legacy.payload);
    assert.equal(legacy.json<{ error: string }>().error, "csi_mobile_campaign_budget_exhausted");
    assert.equal(legacyCalls.count, 0, "legacy acquisition shares the generic campaign budget and cannot bypass it");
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
  const firstCampaign = { ...campaign, campaignId: `stopped-${randomUUID()}`, maxAttempts: 8 };
  const nextCampaign = { ...campaign, campaignId: `reviewed-${randomUUID()}`, maxAttempts: 8 };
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
    assert.equal(nextCalls.count, 1, "a newly reviewed campaign has its own STOP/budget identity");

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
  const registry = createProviderRegistry([{
    id: "csi-mobile",
    capabilities: () => ({ discoveryKinds: ["committee", "sport", "competition", "group"], categories: [], attributes: [] }),
    discover: async () => ({ providerId: "csi-mobile", items: [], stale: false, diagnostics: [] }),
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
    maxAttempts: 1,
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

  try {
    const listing = await application.inject({ method: "GET", url: "/api/v1/admin/integrations/providers", headers: adminHeaders });
    assert.equal(listing.statusCode, 200, listing.payload);
    assert.equal(listing.json<{ providers: { id: string; enabled: boolean }[] }>().providers.find(({ id }) => id === "csi-mobile")?.enabled, false,
      "a snapshot-only campaign must remain advertised as held while the snapshot transport is not implemented");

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
  } finally {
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
  const snapshotCampaign = {
    ...campaign,
    campaignId: `snapshot-data-${randomUUID()}`,
    operations: ["snapshot"] as const,
    maxAttempts: 4,
  };
  const calls: string[] = [];
  let participantMismatch = false;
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
    providerNetworkEnabled: false,
    csiMobileCampaignPolicy: snapshotCampaign,
    csiMobileCooldownSeconds: 1,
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
    const response = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/providers/csi-mobile/snapshots",
      headers: adminHeaders,
      payload: { scopeRef: groupRef, requestId: randomUUID() },
    });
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
    const attempts = await pool.query<{ count: string }>(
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

  const invalidCampaign = { ...campaign, campaignId: `invalid-${randomUUID()}`, maxAttempts: 8 };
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
      maxAttempts: 8,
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
