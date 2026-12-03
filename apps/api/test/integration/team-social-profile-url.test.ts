import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
type InjectResponse = Awaited<ReturnType<Awaited<ReturnType<typeof createApp>>["inject"]>>;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("W5 social profile URL is validated, optional, private until team publication, and durable", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `w5_social_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    app = createApp({ logger: false, pool, verifyAdminToken: async (authorization) => {
      if (authorization === "Bearer w5-admin") return { subject: "w5-admin" };
      throw new DomainError(401, "invalid_access_token");
    } });
    await app.ready();

    const headers = { authorization: "Bearer w5-admin" };
    const initial = await app.inject({ method: "PUT", url: "/api/v1/admin/team", headers, payload: {
      name: "MAPI", crestUrl: "https://example.test/crest.png",
    } });
    assert.equal(initial.statusCode, 200, initial.payload);
    assert.equal(initial.json<{ socialProfileUrl: string | null }>().socialProfileUrl, null);
    assert.equal((await pool.query("SELECT social_profile_url FROM team_profile WHERE id = 1")).rows[0]?.social_profile_url, null);
    assert.equal((await app.inject({ method: "GET", url: "/api/v1/public/team" })).statusCode, 404);

    const profileUrl = "https://www.instagram.com/mapi.example/";
    const saved = await app.inject({ method: "PUT", url: "/api/v1/admin/team", headers, payload: { socialProfileUrl: profileUrl } });
    assert.equal(saved.statusCode, 200, saved.payload);
    assert.equal(saved.json<{ socialProfileUrl: string | null }>().socialProfileUrl, profileUrl);

    for (const invalidUrl of ["http://www.instagram.com/mapi.example", "https://user:secret@example.test/profile"]) {
      const rejectedResponse: InjectResponse = await app.inject({ method: "PUT", url: "/api/v1/admin/team", headers, payload: { socialProfileUrl: invalidUrl } });
      assert.equal(rejectedResponse.statusCode, 400, rejectedResponse.payload);
      assert.equal(rejectedResponse.json<{ error: string }>().error, "social_profile_url_must_be_https");
      const unchangedResponse: InjectResponse = await app.inject({ method: "GET", url: "/api/v1/admin/team", headers });
      assert.equal(unchangedResponse.json<{ socialProfileUrl: string | null }>().socialProfileUrl, profileUrl);
    }

    const unrelatedUpdate = await app.inject({ method: "PUT", url: "/api/v1/admin/team", headers, payload: { name: "MAPI ASD" } });
    assert.equal(unrelatedUpdate.statusCode, 200, unrelatedUpdate.payload);
    assert.equal(unrelatedUpdate.json<{ socialProfileUrl: string | null }>().socialProfileUrl, profileUrl);
    const published = await app.inject({ method: "POST", url: "/api/v1/admin/team/publish", headers });
    assert.equal(published.statusCode, 200, published.payload);
    const publicTeam = await app.inject({ method: "GET", url: "/api/v1/public/team" });
    assert.equal(publicTeam.statusCode, 200, publicTeam.payload);
    assert.equal(publicTeam.json<{ socialProfileUrl: string | null }>().socialProfileUrl, profileUrl);

    await app.close();
    app = createApp({ logger: false, pool, verifyAdminToken: async (authorization) => {
      if (authorization === "Bearer w5-admin") return { subject: "w5-admin" };
      throw new DomainError(401, "invalid_access_token");
    } });
    await app.ready();
    const afterRestart = await app.inject({ method: "GET", url: "/api/v1/public/team" });
    assert.equal(afterRestart.statusCode, 200, afterRestart.payload);
    assert.equal(afterRestart.json<{ socialProfileUrl: string | null }>().socialProfileUrl, profileUrl);

    const cleared = await app.inject({ method: "PUT", url: "/api/v1/admin/team", headers, payload: { socialProfileUrl: null } });
    assert.equal(cleared.statusCode, 200, cleared.payload);
    assert.equal(cleared.json<{ socialProfileUrl: string | null }>().socialProfileUrl, null);
    const afterClear = await app.inject({ method: "GET", url: "/api/v1/public/team" });
    assert.equal(afterClear.statusCode, 200, afterClear.payload);
    assert.equal(afterClear.json<{ socialProfileUrl: string | null }>().socialProfileUrl, null);

    const unauthenticated = await app.inject({ method: "PUT", url: "/api/v1/admin/team", payload: { socialProfileUrl: profileUrl } });
    assert.equal(unauthenticated.statusCode, 401);
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
