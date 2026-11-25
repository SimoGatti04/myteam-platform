import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { MobileCsiClient, type MobileFetchLike } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

const headers = { authorization: "Bearer guard-admin" };
const campaignPolicy = {
  enabled: true as const,
  campaignId: "offline-mobile-guard-test",
  scope: { committeeCode: "0001", sportCode: "G0001", competitionCode: "C0001", groupCode: "F" },
  operations: ["discover", "snapshot"] as const,
  expiresAt: "2030-11-22T13:00:00.000Z",
  automaticSync: false as const,
};

/** Synthetic calendar body: no real team, person or identifier. */
function calendarBody(): unknown {
  return {
    giornate_list: {
      G001: {
        DATA_CALENDARIO: "13/09/2026",
        INCONTRO_NumeroGiornata: "1",
        incontri_list: [
          {
            INCONTRO: "7000001",
            SQUADRA1: "1001",
            SQUADRA1_NOME: "Squadra Alfa",
            SQUADRA2: "2002",
            SQUADRA2_NOME: "Squadra Beta",
            DATA_CALENDARIO: "13/09/2026",
            ORA_EFFETTIVA: "18:30",
            CG_NOME: "Palestra Comunale",
            _RisultatoUfficialeInserito: 0,
          },
          {
            INCONTRO: "7000002",
            SQUADRA1: "3003",
            SQUADRA1_NOME: "Squadra Gamma",
            SQUADRA2: "4004",
            SQUADRA2_NOME: "Squadra Delta",
            DATA_CALENDARIO: "13/09/2026",
            ORA_EFFETTIVA: "20:45",
            CG_NOME: "Palestra Comunale",
            _RisultatoUfficialeInserito: 0,
          },
        ],
      },
    },
  };
}

function stubClient(answer: () => Promise<Response>, counter: { calls: number }, maxRequests = 4): MobileCsiClient {
  const fetchImpl: MobileFetchLike = async () => {
    counter.calls += 1;
    const response = await answer();
    // The transport requires a JSON content type before it parses the body.
    return new Response(await response.text(), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  };
  return new MobileCsiClient({ fetchImpl, maxRequests });
}

function verifier() {
  return async (header: string | undefined) => {
    if (header === "Bearer forbidden") throw new DomainError(403, "admin_authorization_required");
    if (header !== "Bearer guard-admin") throw new DomainError(401, "authentication_required");
    return { subject: "admin:csi-mobile-guard" };
  };
}

interface Fixture {
  adminPool: Pool;
  pool: Pool;
  schema: string;
  seasonId: string;
  competitionId: string;
  cleanup(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_guard_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  const seasonId = randomUUID();
  const competitionId = randomUUID();
  await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'CSI guard season','2026-07-01','2027-06-30')", [seasonId]);
  await pool.query("INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI guard league','league',true)", [competitionId]);
  await pool.query("INSERT INTO team_profile(id,name,current_season_id,published_at) VALUES(1,'MyTeam',$1,now())", [seasonId]);
  return {
    adminPool,
    pool,
    schema,
    seasonId,
    competitionId,
    async cleanup() {
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    },
  };
}

async function bindMobileFor(
  app: ReturnType<typeof createApp>,
  data: Fixture,
  competitionId: string,
  teamCode: string,
  group: string,
): Promise<void> {
  const response = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/integrations/csi/bindings/${data.seasonId}/${competitionId}`,
    headers,
    payload: {
      seasonSegment: "26",
      mobileScope: { comitato: "0001", campionato: "C0001", gruppo: group, girone: "F" },
      expectedStandingsRows: 2,
      ourTeam: { namespace: "mobile-team-code", value: teamCode, confidence: "observed" },
      enabled: true,
    },
  });
  assert.equal(response.statusCode, 200, response.payload);
}

async function bindMobile(app: ReturnType<typeof createApp>, data: Fixture): Promise<void> {
  await bindMobileFor(app, data, data.competitionId, "1001", "G0001");
}

function app(data: Fixture, options: {
  networkEnabled?: boolean;
  cooldownSeconds?: number;
  client?: MobileCsiClient;
  policy?: typeof campaignPolicy | null;
}) {
  return createApp({
    logger: false,
    pool: data.pool,
    csiIngestionEnabled: true,
    csiMobileNetworkEnabled: options.networkEnabled === true,
    ...(options.policy === null ? {} : { csiMobileCampaignPolicy: options.policy ?? campaignPolicy }),
    csiMobileCooldownSeconds: options.cooldownSeconds ?? 0,
    ...(options.client ? { csiMobileClient: options.client } : {}),
    verifyAdminToken: verifier(),
  });
}

const previewPath = "/api/v1/admin/integrations/csi/mobile/sync-preview";

test("mobile network disabled fails closed with zero provider calls", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls);
  const application = app(data, { networkEnabled: false, client });
  try {
    await bindMobile(application, data);
    const response = await application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(response.statusCode, 503, response.payload);
    assert.equal(response.json<{ error: string }>().error, "csi_mobile_network_disabled");
    assert.equal(calls.calls, 0, "binding/config stays available while acquisition stays off");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("legacy network flag cannot acquire without an explicit campaign", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls);
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client, policy: null });
  try {
    await bindMobile(application, data);
    const response = await application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(response.statusCode, 503, response.payload);
    assert.equal(response.json<{ error: string }>().error, "provider_access_hold");
    assert.equal(calls.calls, 0, "the legacy flag alone must never open the mobile transport");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("D2-denied requests cannot reach legacy CSI mobile acquisition routes", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const application = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls),
  });
  try {
    await bindMobile(application, data);
    const discovery = await application.inject({
      method: "POST",
      url: "/api/v1/admin/integrations/csi/mobile/discovery/filters",
      headers: { authorization: "Bearer forbidden" },
      payload: { committeeCode: campaignPolicy.scope.committeeCode },
    });
    const preview = await application.inject({
      method: "POST",
      url: previewPath,
      headers: { authorization: "Bearer forbidden" },
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(discovery.statusCode, 403, discovery.payload);
    assert.equal(preview.statusCode, 403, preview.payload);
    assert.equal(calls.calls, 0, "legacy acquisition routes must reject missing D2 permission before the client call");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("concurrent clicks serialize to a single in-flight acquisition", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return new Response(JSON.stringify(calendarBody()), { status: 200 });
  }, calls);
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client });
  try {
    await bindMobile(application, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    const [first, second] = await Promise.all([
      application.inject({ method: "POST", url: previewPath, headers, payload }),
      application.inject({ method: "POST", url: previewPath, headers, payload }),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 429], `${first.payload} | ${second.payload}`);
    const rejected = first.statusCode === 429 ? first : second;
    assert.equal(rejected.json<{ error: string }>().error, "csi_mobile_acquisition_in_progress");
    assert.equal(calls.calls, 1, "a second concurrent click never reaches the provider");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("the in-flight lease is global across distinct campaigns", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const firstCalls = { calls: 0 };
  const secondCalls = { calls: 0 };
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const firstApp = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => {
      markFirstStarted();
      await firstGate;
      return new Response(JSON.stringify(calendarBody()), { status: 200 });
    }, firstCalls),
    policy: { ...campaignPolicy, campaignId: "offline-first-campaign" },
  });
  const secondApp = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), secondCalls, 20),
    policy: { ...campaignPolicy, campaignId: "offline-second-campaign" },
  });
  try {
    await bindMobile(firstApp, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    const firstRequest = firstApp.inject({ method: "POST", url: previewPath, headers, payload });
    await firstStarted;

    const second = await secondApp.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(second.statusCode, 429, second.payload);
    assert.equal(second.json<{ error: string }>().error, "csi_mobile_acquisition_in_progress");
    assert.equal(secondCalls.calls, 0, "a different campaign cannot acquire a concurrent network lease");

    releaseFirst();
    const first = await firstRequest;
    assert.equal(first.statusCode, 200, first.payload);
    assert.equal(firstCalls.calls, 1);
  } finally {
    releaseFirst();
    await Promise.all([firstApp.close(), secondApp.close()]);
    await data.cleanup();
  }
});

test("the global minimum gap blocks rapid repeats", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls);
  const application = app(data, { networkEnabled: true, cooldownSeconds: 300, client });
  try {
    await bindMobile(application, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    const first = await application.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(first.statusCode, 200, first.payload);
    const journal = await data.pool.query<{ attempt_status: string; journal_version: string; outcome: string }>(
      `SELECT attempt.changes->>'status' AS attempt_status,
              attempt.changes->>'guardJournalVersion' AS journal_version,
              outcome.changes->>'outcome' AS outcome
       FROM audit_events attempt
       JOIN audit_events outcome ON outcome.entity_type=attempt.entity_type
         AND outcome.entity_id=attempt.id::text AND outcome.operation='mobile_network_attempt_outcome'
       WHERE attempt.entity_type='csi_mobile_network' AND attempt.operation='mobile_network_attempt'`,
    );
    assert.deepEqual(journal.rows, [{ attempt_status: "in_progress", journal_version: "2", outcome: "completed" }]);
    const second = await application.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(second.statusCode, 429, second.payload);
    assert.equal(second.json<{ error: string }>().error, "csi_mobile_cooldown_active");
    assert.equal(calls.calls, 1);
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("a source failure opens a durable circuit that survives a restart", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const failing = { calls: 0 };
  const failingClient = stubClient(async () => new Response("denied", { status: 403 }), failing);
  const first = app(data, { networkEnabled: true, cooldownSeconds: 0, client: failingClient });
  const healthy = { calls: 0 };
  const healthyClient = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), healthy);
  const second = app(data, { networkEnabled: true, cooldownSeconds: 0, client: healthyClient });
  try {
    await bindMobile(first, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    const failure = await first.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(failure.statusCode, 502, failure.payload);
    assert.equal(failing.calls, 1);
    await first.close();

    // A brand-new process/client cannot reset the guard: the circuit is durable.
    const stopped = await second.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(healthy.calls, 0, "no acquisition after a source restriction signal");
  } finally {
    await second.close();
    await data.cleanup();
  }
});

test("an unusable 200 response trips the durable stop before another acquisition", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const invalidCalendar = calendarBody() as {
    giornate_list: Record<string, { incontri_list: Array<Record<string, unknown>> }>;
  };
  for (const match of Object.values(invalidCalendar.giornate_list)[0]!.incontri_list) {
    match.SQUADRA1 = "3003";
    match.SQUADRA2 = "4004";
  }

  const invalid = { calls: 0 };
  const first = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(invalidCalendar), { status: 200 }), invalid),
  });
  const healthy = { calls: 0 };
  const second = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), healthy),
  });
  try {
    await bindMobile(first, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    const rejected = await first.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(rejected.statusCode, 502, rejected.payload);
    assert.equal(rejected.json<{ error: string }>().error, "csi_mobile_snapshot_not_mappable");
    assert.equal(invalid.calls, 1);
    await first.close();

    const stopped = await second.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(healthy.calls, 0, "a parseable but unusable response cannot be retried after restart");
  } finally {
    await first.close();
    await second.close();
    await data.cleanup();
  }
});

test("the global gap also blocks a different binding and expires on the journal clock", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const otherCompetitionId = randomUUID();
  await data.pool.query(
    "INSERT INTO competitions(id,name,category,is_official) VALUES($1,'CSI guard league two','league',true)",
    [otherCompetitionId],
  );
  const calls = { calls: 0 };
  const client = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls);
  const application = app(data, {
    networkEnabled: true, cooldownSeconds: 300, client,
    policy: { ...campaignPolicy, campaignId: "offline-cooldown-first-campaign" },
  });
  const secondCalls = { calls: 0 };
  const secondApplication = app(data, {
    networkEnabled: true,
    cooldownSeconds: 300,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), secondCalls, 20),
    policy: { ...campaignPolicy, campaignId: "offline-cooldown-second-campaign" },
  });
  try {
    await bindMobileFor(application, data, data.competitionId, "1001", "G0001");
    await bindMobileFor(application, data, otherCompetitionId, "3003", "G0001");

    const first = await application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(first.statusCode, 200, first.payload);

    // A second, different binding right afterwards does not reset the interval.
    const second = await secondApplication.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: otherCompetitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(second.statusCode, 429, second.payload);
    assert.equal(second.json<{ error: string }>().error, "csi_mobile_cooldown_active");
    assert.equal(calls.calls, 1, "alternating bindings cannot bypass the global gap");
    assert.equal(secondCalls.calls, 0, "a new campaign cannot reset the installation-wide cooldown");

    // Advance the journal clock instead of sleeping 30+ seconds.
    await data.pool.query(
      "UPDATE audit_events SET recorded_at = now() - interval '1 hour' WHERE entity_type=$1 AND operation=$2",
      ["csi_mobile_network", "mobile_network_attempt"],
    );
    const third = await secondApplication.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: otherCompetitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(third.statusCode, 200, third.payload);
    assert.equal(secondCalls.calls, 1, "the gap applies globally across campaigns and then expires");
  } finally {
    await application.close();
    await secondApplication.close();
    await data.cleanup();
  }
});


for (const sourceSucceeded of [true, false]) {
  test(`an unavailable outcome and STOP journal leaves the attempt blocking after a ${sourceSucceeded ? "success" : "failure"}`, { skip: !databaseUrl }, async () => {
    const data = await fixture();
    const calls = { calls: 0 };
    const client = stubClient(async () => sourceSucceeded
      ? new Response(JSON.stringify(calendarBody()), { status: 200 })
      : new Response("unavailable", { status: 503 }), calls);
    const first = app(data, { networkEnabled: true, cooldownSeconds: 0, client });
    const secondCalls = { calls: 0 };
    const second = app(data, {
      networkEnabled: true,
      cooldownSeconds: 0,
      client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), secondCalls, 20),
    });
    try {
      await bindMobile(first, data);
      await data.pool.query(`
        CREATE FUNCTION reject_csi_mobile_journal_writes() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_OP = 'INSERT' AND NEW.entity_type = 'csi_mobile_network'
            AND NEW.operation IN ('mobile_network_attempt_outcome', 'mobile_network_stopped') THEN
            RAISE EXCEPTION 'simulated CSI journal outage';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER reject_csi_mobile_journal_writes
        BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_csi_mobile_journal_writes();
      `);
      const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
      const firstResponse = await first.inject({ method: "POST", url: previewPath, headers, payload });
      assert.equal(firstResponse.statusCode, sourceSucceeded ? 200 : 502, firstResponse.payload);
      assert.equal(calls.calls, 1);
      await first.close();

      const blocked = await second.inject({ method: "POST", url: previewPath, headers, payload });
      assert.equal(blocked.statusCode, 409, blocked.payload);
      assert.equal(blocked.json<{ error: string }>().error, "csi_mobile_guard_state_uncertain");
      assert.equal(secondCalls.calls, 0, "the unresolved append-only attempt fails closed after both journal writes fail");
    } finally {
      await first.close();
      await second.close();
      await data.cleanup();
    }
  });
}

test("legacy attempt rows without an outcome fail closed after journal upgrade", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const application = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls),
  });
  try {
    await bindMobile(application, data);
    await data.pool.query(
      `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
       VALUES($1,'csi_mobile_network','legacy-scope','mobile_network_attempt','external_unofficial','legacy-test',NULL,'{"surface":"mobile-api"}'::jsonb)`,
      [randomUUID()],
    );
    const response = await application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" },
    });
    assert.equal(response.statusCode, 409, response.payload);
    assert.equal(response.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(calls.calls, 0, "an old attempt with no durable outcome cannot authorize another GET");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("campaign has no per-campaign attempt quota across app restarts", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const policy = { ...campaignPolicy, campaignId: "offline-no-campaign-quota" };
  const firstCalls = { calls: 0 };
  const first = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    policy,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), firstCalls, 20),
  });
  const secondCalls = { calls: 0 };
  const second = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    policy,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), secondCalls, 20),
  });
  try {
    await bindMobile(first, data);
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test", timeZone: "Europe/Rome" };
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await first.inject({ method: "POST", url: previewPath, headers, payload });
      assert.equal(response.statusCode, 200, response.payload);
      assert.equal(firstCalls.calls, attempt);
    }
    await first.close();

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await second.inject({ method: "POST", url: previewPath, headers, payload });
      assert.equal(response.statusCode, 200, response.payload);
      assert.equal(secondCalls.calls, attempt, "a new instance and ten total attempts remain allowed");
    }
  } finally {
    await first.close();
    await second.close();
    await data.cleanup();
  }
});
