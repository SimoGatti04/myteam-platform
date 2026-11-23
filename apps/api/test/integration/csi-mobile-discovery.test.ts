import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Pool } from "pg";
import { MobileCsiClient, type MobileFetchLike } from "@myteam/integrations";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDirectory = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
if (!databaseUrl && process.env.REQUIRE_POSTGRES_INTEGRATION === "1") throw new Error("TEST_DATABASE_URL is required");

const headers = { authorization: "Bearer discovery-admin" };
const APP_VERSION = "4.0.5+67";
const campaignPolicy = {
  enabled: true as const,
  campaignId: "offline-discovery-test",
  scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
  operations: ["discover", "snapshot"] as const,
  expiresAt: "2030-11-22T13:00:00.000Z",
  maxAttempts: 8,
  automaticSync: false as const,
};

const option = (id: string, label: string) => ({ ID: id, Text: label });

/** Captured `filtri_list` cascade shape; synthetic labels only. */
function filtersBody(echo: Record<string, string | null>): unknown {
  return {
    login_error: 0,
    list_sport: [option("CAL", "Calcio"), option("MAS", "Calcio a 5 Maschile")],
    list_campionato: [option("203", "Dilettanti A5 Gruppo C")],
    list_girone: [option("F", "Girone F")],
    filtri: echo,
    testata_campionato: { NomeCampionato: "Dilettanti A5 Gruppo C" },
  };
}

/** Captured `classifica` shape: 11 rows, one with provider code `0551`. */
function classificaBody(echo: Record<string, string | null>): unknown {
  const rows = Array.from({ length: 10 }, (_, index) => ({
    CODICE: `07${index.toString().padStart(2, "0")}`,
    NOME: `Squadra ${String.fromCharCode(65 + index)}`,
    SOCIETA: "Polisportiva Test",
  }));
  rows.push({ CODICE: "0551", NOME: "MAPI GROUP", SOCIETA: "Associazione Test" });
  return { login_error: 0, classifica_list: rows, filtri: echo };
}

function calendarBody(echo: Record<string, string | null>): unknown {
  return {
    filtri: echo,
    giornate_list: {
      G001: {
        DATA_CALENDARIO: "13/09/2026",
        INCONTRO_NumeroGiornata: "1",
        incontri_list: [
          {
            INCONTRO: "8000001",
            SQUADRA1: "0551",
            SQUADRA1_NOME: "MAPI GROUP",
            SQUADRA2: "0701",
            SQUADRA2_NOME: "Squadra A",
            DATA_CALENDARIO: "13/09/2026",
            ORA_EFFETTIVA: "18:30",
            CG_NOME: "Palestra Comunale",
            _RisultatoUfficialeInserito: 0,
          },
        ],
      },
    },
  };
}

function matchBody(echo: Record<string, string | null>): unknown {
  return {
    filtri: echo,
    incontro: {
      INCONTRO: "8000001",
      SQUADRA1: "0551",
      SQUADRA1_NOME: "MAPI GROUP",
      SQUADRA2: "0701",
      SQUADRA2_NOME: "Squadra A",
      DATA_CALENDARIO: "13/09/2026",
      ORA_EFFETTIVA: "18:30",
      CG_NOME: "Palestra Comunale",
    },
  };
}

interface StubState {
  calls: string[];
  seenUrls: string[];
  failWith?: number;
  /** Simulates a provider answering a different group than the selected one. */
  scopeEchoOverride?: Record<string, string | null>;
  /** Simulates an HTTP 200 whose discovery lists are unusable. */
  malformedFilters?: boolean;
}

const scopeKeys = ["TACSICodiceComitato", "CODGRUPPO", "CODICE_CAMPIONATO", "GIRONE"] as const;

/** Provider echo: exactly what the request selected, nulls elsewhere. */
function echoOf(url: URL, override?: Record<string, string | null>): Record<string, string | null> {
  const echo: Record<string, string | null> = {};
  for (const key of scopeKeys) echo[key] = url.searchParams.get(key);
  return { ...echo, ...override };
}

/** One offline fetch stub: dispatches the observed `action` to a synthetic body. */
function stubClient(state: StubState, maxRequests = 8): MobileCsiClient {
  const fetchImpl: MobileFetchLike = async (input) => {
    const url = new URL(input);
    const action = url.searchParams.get("action") ?? "";
    state.calls.push(action);
    state.seenUrls.push(url.toString());
    const status = state.failWith ?? 200;
    const echo = echoOf(url, state.scopeEchoOverride);
    const body = status === 200
      ? action === "filtri_list"
        ? state.malformedFilters === true
          ? { login_error: 0, list_sport: [{ ID: "MAS", Text: "Calcio a 5 Maschile" }], list_girone: [], filtri: echo }
          : filtersBody(echo)
        : action === "classifica" ? classificaBody(echo)
          : action === "incontro_list" ? calendarBody(echo)
            : action === "incontro_singolo" ? matchBody(echo)
              : { login_error: 0, filtri: echo }
      : { login_error: 0 };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return new MobileCsiClient({ fetchImpl, maxRequests });
}

function verifier() {
  return async (header: string | undefined) => {
    if (header !== "Bearer discovery-admin") throw new DomainError(401, "authentication_required");
    return { subject: "admin:csi-mobile-discovery" };
  };
}

interface Fixture {
  adminPool: Pool;
  pool: Pool;
  schema: string;
  cleanup(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname));
  assert.ok(url.pathname.endsWith("_test"));
  const adminPool = new Pool({ connectionString: databaseUrl });
  const schema = `csi_discovery_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await applyMigrations(pool);
  return {
    adminPool,
    pool,
    schema,
    async cleanup() {
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await adminPool.end();
    },
  };
}

function app(data: Fixture, options: { networkEnabled?: boolean; cooldownSeconds?: number; client: MobileCsiClient }) {
  return createApp({
    logger: false,
    pool: data.pool,
    csiIngestionEnabled: true,
    csiMobileNetworkEnabled: options.networkEnabled === true,
    csiMobileCampaignPolicy: campaignPolicy,
    csiMobileCooldownSeconds: options.cooldownSeconds ?? 0,
    csiMobileClient: options.client,
    verifyAdminToken: verifier(),
  });
}

const fullScope = { committeeCode: "024", groupCode: "MAS", competitionCode: "203", gironeCode: "F" };

test("committees bootstrap works with networking off and carries provenance", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: false, client: stubClient(state) });
  try {
    const response = await application.inject({ method: "GET", url: "/api/v1/admin/integrations/csi/mobile/discovery/committees", headers });
    assert.equal(response.statusCode, 200, response.payload);
    const body = response.json<{
      asOf: string;
      source: string;
      refreshSupported: boolean;
      stale: boolean;
      committees: { code: string; label: string; internalId: number }[];
    }>();
    assert.equal(body.source, "mobile-api-capture");
    assert.equal(body.refreshSupported, false);
    assert.equal(body.asOf, "2026-11-18T17:07:09Z");
    assert.equal(typeof body.stale, "boolean");
    assert.equal(body.committees.length, 64);
    assert.deepEqual(body.committees.find((entry) => entry.code === "024"), { code: "024", label: "BERGAMO", internalId: 27 });
    assert.equal(state.calls.length, 0, "the cache must never fetch");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("every network-consuming discovery route fails closed with zero provider calls", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: false, client: stubClient(state) });
  try {
    for (const [path, payload] of [
      ["/api/v1/admin/integrations/csi/mobile/discovery/filters", { committeeCode: "024" }],
      ["/api/v1/admin/integrations/csi/mobile/discovery/participants", fullScope],
      ["/api/v1/admin/integrations/csi/mobile/discovery/matches", fullScope],
    ] as const) {
      const response = await application.inject({ method: "POST", url: path, headers, payload });
      assert.equal(response.statusCode, 503, `${path}: ${response.payload}`);
      assert.equal(response.json<{ error: string }>().error, "csi_mobile_network_disabled");
    }
    assert.equal(state.calls.length, 0);
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("filters walk the captured 024 → MAS → 203 → F cascade one level per call", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(state) });
  const path = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const first = await application.inject({ method: "POST", url: path, headers, payload: { committeeCode: "024" } });
    assert.equal(first.statusCode, 200, first.payload);
    const firstBody = first.json<{ stage: string; sports: { id: string }[]; source: string }>();
    assert.equal(firstBody.stage, "sport");
    assert.equal(firstBody.source, "mobile-api");
    assert.deepEqual(firstBody.sports.map((entry) => entry.id), ["CAL", "MAS"]);

    const last = await application.inject({
      method: "POST", url: path, headers,
      payload: { committeeCode: "024", groupCode: "MAS", competitionCode: "203", gironeCode: "F" },
    });
    assert.equal(last.statusCode, 200, last.payload);
    const lastBody = last.json<{ stage: string; groups: { label: string }[] }>();
    assert.equal(lastBody.stage, "complete");
    assert.equal(lastBody.groups[0]!.label, "Girone F");

    const urls = state.seenUrls.map((raw) => new URL(raw));
    assert.equal(urls.length, 2);
    for (const url of urls) {
      assert.equal(url.searchParams.get("action"), "filtri_list");
      assert.equal(url.searchParams.get("json"), "1");
      assert.equal(url.searchParams.get("AppVersion"), APP_VERSION);
      for (const forbidden of ["CodiceFiscale", "Token", "OnlyCount"]) assert.equal(url.searchParams.has(forbidden), false);
    }
    const fullUrl = urls[1]!;
    assert.deepEqual(
      [...fullUrl.searchParams.keys()],
      ["action", "AppVersion", "TACSICodiceComitato", "CODGRUPPO", "CODICE_CAMPIONATO", "GIRONE", "json"],
    );
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("participants and matches return labeled provider options from the returned ids", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(state) });
  try {
    const participants = await application.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/mobile/discovery/participants", headers, payload: fullScope,
    });
    assert.equal(participants.statusCode, 200, participants.payload);
    const participantsBody = participants.json<{ teams: { namespace: string; id: string; label: string; club: string | null }[]; observedCount: number; source: string }>();
    assert.equal(participantsBody.source, "mobile-api");
    assert.equal(participantsBody.teams.length, 11);
    assert.equal(participantsBody.observedCount, 11);
    assert.deepEqual(participantsBody.teams.find((team) => team.id === "0551"), {
      namespace: "mobile-team-code",
      id: "0551",
      label: "MAPI GROUP",
      club: "Associazione Test",
    });

    const matches = await application.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/mobile/discovery/matches", headers, payload: fullScope,
    });
    assert.equal(matches.statusCode, 200, matches.payload);
    const matchesBody = matches.json<{ matchdays: { key: string; matches: { id: string; home: { code: string } }[] }[] }>();
    assert.equal(matchesBody.matchdays.length, 1);
    const firstDay = matchesBody.matchdays[0]!;
    const firstMatch = firstDay.matches[0]!;
    assert.equal(firstMatch.id, "8000001");
    assert.equal(firstMatch.home.code, "0551");
    assert.deepEqual(state.calls, ["classifica", "incontro_list"]);
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("unknown committees and out-of-order levels are rejected before any fetch", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(state) });
  const path = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const unknown = await application.inject({ method: "POST", url: path, headers, payload: { committeeCode: "999" } });
    assert.equal(unknown.statusCode, 400, unknown.payload);
    const outOfOrder = await application.inject({
      method: "POST", url: path, headers, payload: { committeeCode: "024", competitionCode: "203" },
    });
    assert.equal(outOfOrder.statusCode, 400, outOfOrder.payload);
    const tooDeep = await application.inject({
      method: "POST", url: path, headers, payload: { committeeCode: "024", gironeCode: "F" },
    });
    assert.equal(tooDeep.statusCode, 400, tooDeep.payload);
    assert.equal(state.calls.length, 0);
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("an HTTP 200 with unusable lists releases the lease as a failure and opens the durable stop", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [], malformedFilters: true };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(state) });
  const filtersPath = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const malformed = await application.inject({ method: "POST", url: filtersPath, headers, payload: { committeeCode: "024" } });
    assert.equal(malformed.statusCode, 502, malformed.payload);
    assert.equal(malformed.json<{ error: string }>().error, "csi_mobile_filters_not_parsable");
    assert.equal(state.calls.length, 1);

    const stopped = await application.inject({
      method: "POST", url: filtersPath, headers, payload: { committeeCode: "024", groupCode: "MAS" },
    });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(state.calls.length, 1, "a parse failure must not allow another outbound GET");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("a provider scope echo for another group is a fail-closed mismatch that opens the durable stop", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [], scopeEchoOverride: { GIRONE: "G" } };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(state) });
  const filtersPath = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const mismatch = await application.inject({ method: "POST", url: filtersPath, headers, payload: fullScope });
    assert.equal(mismatch.statusCode, 502, mismatch.payload);
    assert.equal(mismatch.json<{ error: string }>().error, "csi_mobile_scope_mismatch");
    assert.equal(state.calls.length, 1);

    const stopped = await application.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/mobile/discovery/participants", headers, payload: fullScope,
    });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(state.calls.length, 1, "a wrong-group answer must not allow another outbound GET");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("the durable global gap spans different discovery scopes", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const state: StubState = { calls: [], seenUrls: [] };
  const application = app(data, { networkEnabled: true, cooldownSeconds: 300, client: stubClient(state) });
  const filtersPath = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const first = await application.inject({ method: "POST", url: filtersPath, headers, payload: { committeeCode: "024" } });
    assert.equal(first.statusCode, 200, first.payload);
    const second = await application.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/mobile/discovery/participants", headers, payload: fullScope,
    });
    assert.equal(second.statusCode, 429, second.payload);
    assert.equal(second.json<{ error: string }>().error, "csi_mobile_cooldown_active");
    assert.equal(state.calls.length, 1, "a second scope cannot shorten the global interval");
  } finally {
    await application.close();
    await data.cleanup();
  }
});

test("a source restriction opens the durable stop across discovery routes", { skip: !databaseUrl }, async () => {
  const data = await fixture();
  const failing: StubState = { calls: [], seenUrls: [], failWith: 403 };
  const first = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(failing) });
  const filtersPath = "/api/v1/admin/integrations/csi/mobile/discovery/filters";
  try {
    const blocked = await first.inject({ method: "POST", url: filtersPath, headers, payload: { committeeCode: "024" } });
    assert.equal(blocked.statusCode, 502, blocked.payload);
    assert.equal(failing.calls.length, 1);
  } finally {
    await first.close();
  }

  const healthy: StubState = { calls: [], seenUrls: [] };
  const second = app(data, { networkEnabled: true, cooldownSeconds: 0, client: stubClient(healthy) });
  try {
    const stopped = await second.inject({
      method: "POST", url: "/api/v1/admin/integrations/csi/mobile/discovery/participants", headers, payload: fullScope,
    });
    assert.equal(stopped.statusCode, 409, stopped.payload);
    assert.equal(stopped.json<{ error: string }>().error, "csi_mobile_network_stopped");
    assert.equal(healthy.calls.length, 0);
  } finally {
    await second.close();
    await data.cleanup();
  }
});
