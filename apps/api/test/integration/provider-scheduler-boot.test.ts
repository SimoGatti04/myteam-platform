import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { test } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

interface ApiProcess extends ChildProcess {
  readyExit?: Promise<void>;
  output: string;
}

async function startApiProcess(databaseUrl: string, port: number, providerNetworkEnabled: boolean): Promise<ApiProcess> {
  const env = { ...process.env };
  for (const key of ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JWKS_URL", "OIDC_ADMIN_SCOPE",
    "LOGTO_ISSUER", "LOGTO_AUDIENCE", "LOGTO_JWKS_URL", "LOGTO_ADMIN_SCOPE", "CSI_MOBILE_CAMPAIGN_POLICY"]) delete env[key];
  // Accelerate only the provider scheduler tick; turn any child fetch into a
  // recorded failure so this integration test can never open an external socket.
  const bootstrap = `
    const interval = globalThis.setInterval.bind(globalThis);
    globalThis.setInterval = (callback, delay, ...args) => interval(callback, delay === 60000 ? 10 : delay, ...args);
    globalThis.fetch = async () => { process.stderr.write("PROVIDER_BOOT_TEST_FETCH\\n"); throw new Error("external fetch disabled in integration test"); };
    await import("./src/index.ts");
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", bootstrap], {
    cwd: process.cwd(),
    env: {
      ...env,
      DATABASE_URL: databaseUrl,
      HOST: "127.0.0.1",
      PORT: String(port),
      CSI_MOBILE_NETWORK_ENABLED: "true",
      PROVIDER_NETWORK_ENABLED: String(providerNetworkEnabled),
      LIVE_ACQUIRE_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }) as ApiProcess;
  child.output = "";
  child.stdout?.on("data", (chunk: Buffer) => { child.output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { child.output += chunk.toString(); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`API child process exited before readiness: ${child.output}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`);
      if (response.status === 200) {
        child.readyExit = exited;
        return child;
      }
    } catch { /* listener is not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  await exited;
  throw new Error(`API child process did not become ready: ${child.output}`);
}

async function stopApiProcess(child: ApiProcess): Promise<void> {
  const exited = child.readyExit;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  if (exited) await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    if (exited) await exited;
  }
}

async function assertNoScheduledRuns(pool: Pool, child: ApiProcess): Promise<void> {
  // Observe several accelerated scheduler intervals; a single immediate read
  // would not prove that the process did not create a run later.
  const deadline = Date.now() + 250;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM provider_sync_runs");
    assert.equal(result.rows[0]!.count, 0, `unexpected provider sync run; child output: ${child.output}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForRunCount(pool: Pool, expected: number, child: ApiProcess): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM provider_sync_runs");
    if (result.rows[0]!.count === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const actual = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM provider_sync_runs");
  assert.equal(actual.rows[0]!.count, expected, `expected ${expected} provider sync runs; child output: ${child.output}`);
}


test("API boot does not instantiate provider scheduler without global network permission", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const admin = new Pool({ connectionString: url });
  const schema = `provider_boot_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let child: ApiProcess | undefined;
  try {
    const version = Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, "provider boot integration requires PostgreSQL 16");
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const databaseUrl = new URL(url!);
    databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
    pool = new Pool({ connectionString: databaseUrl.toString() });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());

    const seasonId = randomUUID();
    const competitionId = randomUUID();
    const bindingId = randomUUID();
    await pool.query("INSERT INTO seasons(id,label,starts_on,ends_on) VALUES($1,'Provider boot season','2026-07-01','2027-06-30')", [seasonId]);
    await pool.query("INSERT INTO competitions(id,name,category,is_official,season_id) VALUES($1,'Provider boot league','league',true,$2)", [competitionId, seasonId]);
    await pool.query(
      `INSERT INTO provider_bindings
        (id, competition_id, provider_id, source_ref, our_external_participant_ref,
         bound_at_utc, cutoff_at_utc, actor_subject, request_id)
       VALUES ($1, $2, 'csi-mobile', '{}'::jsonb, 'synthetic-team', transaction_timestamp(), transaction_timestamp(), 'test-admin', $3)`,
      [bindingId, competitionId, randomUUID()],
    );

    const port = await reserveLoopbackPort();
    child = await startApiProcess(databaseUrl.toString(), port, false);
    await assertNoScheduledRuns(pool, child);
    assert.doesNotMatch(child.output, /PROVIDER_BOOT_TEST_FETCH/);
    await stopApiProcess(child);
    child = undefined;

    // Positive control: same process and binding, with the global provider
    // permission explicitly enabled, must make the accelerated scheduler tick observable.
    const enabledPort = await reserveLoopbackPort();
    child = await startApiProcess(databaseUrl.toString(), enabledPort, true);
    await waitForRunCount(pool, 1, child);
    assert.doesNotMatch(child.output, /PROVIDER_BOOT_TEST_FETCH/);
  } finally {
    if (child) {
      await stopApiProcess(child);
    }
    await pool?.end().catch(() => undefined);
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
});
