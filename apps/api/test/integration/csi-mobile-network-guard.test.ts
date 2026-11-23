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

async function bindMobile(app: ReturnType<typeof createApp>, data: Fixture): Promise<void> {
  const response = await app.inject({
    method: "PUT",
    url: `/api/v1/admin/integrations/csi/bindings/${data.seasonId}/${data.competitionId}`,
    headers,
    payload: {
      seasonSegment: "26",
      mobileScope: { comitato: "0001", campionato: "C0001", gruppo: "G0001", girone: "F" },
      expectedStandingsRows: 2,
      ourTeam: { namespace: "mobile-team-code", value: "1001", confidence: "observed" },
      enabled: true,
    },
  });
  assert.equal(response.statusCode, 200, response.payload);
}

function app(data: Fixture, options: { networkEnabled?: boolean; cooldownSeconds?: number; client?: MobileCsiClient }) {
  return createApp({
    logger: false,
    pool: data.pool,
    csiIngestionEnabled: true,
    csiMobileNetworkEnabled: options.networkEnabled === true,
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
      payload: { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test" },
    });
    assert.equal(response.statusCode, 503, response.payload);
    assert.equal(response.json<{ error: string }>().error, "csi_mobile_network_disabled");
    assert.equal(calls.calls, 0, "binding/config stays available while acquisition stays off");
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
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test" };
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

test("the serial guard is global across distinct bindings", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return new Response(JSON.stringify(calendarBody()), { status: 200 });
  }, calls);
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client });
  const otherCompetitionId = randomUUID();
  const other = { ...data, competitionId: otherCompetitionId };
  try {
    await data.pool.query(
      "INSERT INTO competitions(id,name,category,is_official) VALUES($1,'Other CSI league','league',true)",
      [otherCompetitionId],
    );
    await bindMobile(application, data);
    await bindMobile(application, other);
    const request = (competitionId: string) => application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId, appVersion: "0.0.0-test" },
    });
    const [first, second] = await Promise.all([request(data.competitionId), request(otherCompetitionId)]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 429], `${first.payload} | ${second.payload}`);
    const rejected = first.statusCode === 429 ? first : second;
    assert.equal(rejected.json<{ error: string }>().error, "csi_mobile_acquisition_in_progress");
    assert.equal(calls.calls, 1, "a different binding cannot bypass the installation-wide lease");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("the global cooldown blocks rapid repeats across distinct bindings", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const calls = { calls: 0 };
  const client = stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), calls);
  const application = app(data, { networkEnabled: true, cooldownSeconds: 300, client });
  const otherCompetitionId = randomUUID();
  const other = { ...data, competitionId: otherCompetitionId };
  try {
    await data.pool.query(
      "INSERT INTO competitions(id,name,category,is_official) VALUES($1,'Other CSI league','league',true)",
      [otherCompetitionId],
    );
    await bindMobile(application, data);
    await bindMobile(application, other);
    const request = (competitionId: string) => application.inject({
      method: "POST", url: previewPath, headers,
      payload: { seasonId: data.seasonId, competitionId, appVersion: "0.0.0-test" },
    });
    const first = await request(data.competitionId);
    assert.equal(first.statusCode, 200, first.payload);
    const journal = await data.pool.query<{ id: string; operation: string; entity_id: string; changes: Record<string, unknown> }>(
      "SELECT id,operation,entity_id,changes FROM audit_events WHERE entity_type='csi_mobile_network' ORDER BY recorded_at,id",
    );
    assert.deepEqual(journal.rows.map((row) => row.operation), ["mobile_network_attempt", "mobile_network_attempt_outcome"]);
    const second = await request(otherCompetitionId);
    assert.equal(second.statusCode, 429, second.payload);
    assert.equal(second.json<{ error: string }>().error, "csi_mobile_cooldown_active");
    assert.equal(calls.calls, 1, "a second binding cannot bypass the installation-wide cooldown");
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
    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test" };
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

test("a failed successful-outcome journal write blocks later acquisitions", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const firstCalls = { calls: 0 };
  const first = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), firstCalls),
  });
  const laterCalls = { calls: 0 };
  const later = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), laterCalls),
  });
  try {
    await bindMobile(first, data);
    await data.pool.query(`
      CREATE FUNCTION reject_successful_csi_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.operation = 'mobile_network_attempt_outcome' AND NEW.changes->>'outcome' = 'succeeded' THEN
          RAISE EXCEPTION 'simulated successful outcome journal failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_successful_csi_outcome BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION reject_successful_csi_outcome();
    `);

    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test" };
    const successfulResponse = await first.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(successfulResponse.statusCode, 200, successfulResponse.payload);
    assert.equal(firstCalls.calls, 1);
    await first.close();

    const blocked = await later.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(blocked.statusCode, 409, blocked.payload);
    assert.equal(blocked.json<{ error: string }>().error, "csi_mobile_guard_state_uncertain");
    assert.equal(laterCalls.calls, 0, "an acquisition with an unjournaled outcome cannot be followed by network access");
  } finally {
    await first.close();
    await later.close();
    await data.cleanup();
  }
});

test("a failed stop-journal write leaves the acquisition unresolved and blocks later network calls", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const failed = { calls: 0 };
  const first = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response("denied", { status: 403 }), failed),
  });
  const healthy = { calls: 0 };
  const second = app(data, {
    networkEnabled: true,
    cooldownSeconds: 0,
    client: stubClient(async () => new Response(JSON.stringify(calendarBody()), { status: 200 }), healthy),
  });
  try {
    await bindMobile(first, data);
    await data.pool.query(`
      CREATE FUNCTION reject_csi_stop_journal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.operation = 'mobile_network_stopped' THEN
          RAISE EXCEPTION 'simulated guard journal failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_csi_stop_journal BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION reject_csi_stop_journal();
      CREATE FUNCTION reject_csi_journal_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'guard journal is append-only';
      END;
      $$;
      CREATE TRIGGER reject_csi_journal_update BEFORE UPDATE ON audit_events
      FOR EACH ROW EXECUTE FUNCTION reject_csi_journal_update();
    `);

    const payload = { seasonId: data.seasonId, competitionId: data.competitionId, appVersion: "0.0.0-test" };
    const failedResponse = await first.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(failedResponse.statusCode, 502, failedResponse.payload);
    assert.equal(failed.calls, 1);
    await first.close();

    const blocked = await second.inject({ method: "POST", url: previewPath, headers, payload });
    assert.equal(blocked.statusCode, 409, blocked.payload);
    assert.equal(blocked.json<{ error: string }>().error, "csi_mobile_guard_state_uncertain");
    assert.equal(healthy.calls, 0, "an unresolved journal entry blocks acquisition after a restart");
  } finally {
    await first.close();
    await second.close();
    await data.cleanup();
  }
});
