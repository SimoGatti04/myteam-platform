import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { expectedMigrationNames } from "../helpers/expected-migrations.js";
import { DomainError } from "../../src/platform/errors.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";

if (!testDatabaseUrl && enabled) {
  throw new Error("TEST_DATABASE_URL is required; run the local PostgreSQL test database first");
}

test("player deletion previews safe references and removes only roster/photo-owned data", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const databaseUrl = new URL(testDatabaseUrl!);
  const hostname = databaseUrl.hostname.replace(/^\[|\]$/g, "");
  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(hostname), "integration DB must be local");
  assert.ok(databaseName.endsWith("_test"), "integration DB name must end in _test");

  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  const schema = `player_delete_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  const headers = { authorization: "Bearer deletion-admin" };
  const seasonId = randomUUID();
  const opponentId = randomUUID();
  const rosterOnlyPlayerId = randomUUID();
  const matchPlayerId = randomUUID();
  const staleLineupPlayerId = randomUUID();
  const matchId = randomUUID();

  try {
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    assert.deepEqual(await applyMigrations(pool), expectedMigrationNames());
    app = createApp({
      logger: false,
      pool,
      verifyAdminToken: async (authorization) => {
        if (authorization === "Bearer deletion-admin") return { subject: "deletion-admin" };
        throw new DomainError(401, "invalid_access_token");
      },
    });
    await app.ready();

    await pool.query(
      "INSERT INTO seasons (id,label,starts_on,ends_on) VALUES ($1,'2026/27','2026-07-01','2027-06-30')",
      [seasonId],
    );
    await pool.query(
      "INSERT INTO team_profile (id,name,current_season_id,crest_url) VALUES (1,'MAPI Internal',$1,'https://cdn.example.test/mapi.png')",
      [seasonId],
    );
    await pool.query("INSERT INTO opponents (id,name) VALUES ($1,'Avversaria')", [opponentId]);
    await pool.query(
      "INSERT INTO players (id,display_name,first_name,last_name) VALUES ($1,'Roster Only','Roster','Only'),($2,'Match Player','Match','Player'),($3,'Stale Lineup','Stale','Lineup')",
      [rosterOnlyPlayerId, matchPlayerId, staleLineupPlayerId],
    );
    await pool.query(
      "INSERT INTO season_roster_memberships (id,player_id,season_id,jersey_number,active_from) VALUES ($1,$2,$3,7,CURRENT_DATE)",
      [randomUUID(), rosterOnlyPlayerId, seasonId],
    );
    await pool.query(
      `INSERT INTO current_media_photos
         (resource_type,resource_id,content_type,bytes,byte_size,sha256,updated_by)
       VALUES ('player',$1,'image/png',decode('89504e47','hex'),4,repeat('a',64),'deletion-admin')`,
      [rosterOnlyPlayerId],
    );
    await pool.query(
      `INSERT INTO matches
         (id,season_id,opponent_id,is_official,scheduled_at,status,published_at)
       VALUES ($1,$2,$3,true,'2026-10-01T18:00:00Z','completed',now())`,
      [matchId, seasonId, opponentId],
    );
    const matchSubjectId = randomUUID();
    const matchLineupId = randomUUID();
    const staleSubjectId = randomUUID();
    const staleLineupRevision1 = randomUUID();
    const staleLineupRevision2 = randomUUID();
    await pool.query(
      "INSERT INTO match_lineup_subjects (id,match_id,player_id) VALUES ($1,$2,$3),($4,$2,$5)",
      [matchSubjectId, matchId, matchPlayerId, staleSubjectId, staleLineupPlayerId],
    );
    await pool.query(
      `INSERT INTO match_lineups (id,match_id,revision,source_kind,recorded_by,reason)
       VALUES ($1,$2,3,'admin_correction','deletion-admin','current'),
              ($3,$2,1,'admin_correction','deletion-admin','stale first'),
              ($4,$2,2,'admin_correction','deletion-admin','stale current')`,
      [matchLineupId, matchId, staleLineupRevision1, staleLineupRevision2],
    );
    await pool.query(
      `INSERT INTO match_lineup_entries
         (lineup_id,match_id,player_id,subject_id,sort_order,present,starter,jersey_number)
       VALUES ($1,$2,$3,$4,0,true,false,9),
              ($5,$2,$6,$7,0,true,false,10),
              ($8,$2,$6,$7,0,false,false,10)`,
      [matchLineupId, matchId, matchPlayerId, matchSubjectId,
        staleLineupRevision1, staleLineupPlayerId, staleSubjectId, staleLineupRevision2],
    );

    const safePreview = await app.inject({
      method: "GET",
      url: `/api/v1/admin/players/${rosterOnlyPlayerId}/references`,
      headers,
    });
    assert.equal(safePreview.statusCode, 200, safePreview.body);
    const safe = safePreview.json<{
      canDelete: boolean;
      references: Array<{ kind: string; count: number; blocksDeletion: boolean }>;
    }>();
    assert.equal(safe.canDelete, true);
    assert.deepEqual(
      safe.references.map(({ kind, count, blocksDeletion }) => ({ kind, count, blocksDeletion })),
      [
        { kind: "roster", count: 1, blocksDeletion: false },
        { kind: "photo", count: 1, blocksDeletion: false },
      ],
    );

    const safeDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/players/${rosterOnlyPlayerId}`,
      headers,
    });
    assert.equal(safeDelete.statusCode, 200, safeDelete.body);
    assert.equal((await pool.query("SELECT 1 FROM players WHERE id=$1", [rosterOnlyPlayerId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM season_roster_memberships WHERE player_id=$1", [rosterOnlyPlayerId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM current_media_photos WHERE resource_type='player' AND resource_id=$1", [rosterOnlyPlayerId])).rowCount, 0);

    const stalePreview = await app.inject({
      method: "GET",
      url: `/api/v1/admin/players/${staleLineupPlayerId}/references`,
      headers,
    });
    assert.equal(stalePreview.statusCode, 200, stalePreview.body);
    const stale = stalePreview.json<{
      canDelete: boolean;
      references: Array<{ kind: string; count: number; blocksDeletion: boolean }>;
    }>();
    assert.equal(stale.canDelete, true);
    assert.deepEqual(stale.references, []);

    const staleDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/players/${staleLineupPlayerId}`,
      headers,
    });
    assert.equal(staleDelete.statusCode, 200, staleDelete.body);
    assert.equal((await pool.query("SELECT 1 FROM players WHERE id=$1", [staleLineupPlayerId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM match_lineup_entries WHERE player_id=$1", [staleLineupPlayerId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM match_lineup_subjects WHERE player_id=$1", [staleLineupPlayerId])).rowCount, 0);

    const blockedPreview = await app.inject({
      method: "GET",
      url: `/api/v1/admin/players/${matchPlayerId}/references`,
      headers,
    });
    assert.equal(blockedPreview.statusCode, 200, blockedPreview.body);
    const blocked = blockedPreview.json<{
      canDelete: boolean;
      references: Array<{ kind: string; count: number; blocksDeletion: boolean; items: Array<{ label: string; detail: string | null }> }>;
    }>();
    assert.equal(blocked.canDelete, false);
    assert.deepEqual(
      blocked.references.map(({ kind, count, blocksDeletion }) => ({ kind, count, blocksDeletion })),
      [{ kind: "matches", count: 1, blocksDeletion: true }],
    );
    assert.match(blocked.references[0]!.items[0]!.label, /MAPI Internal.*Avversaria/);
    assert.ok(blocked.references[0]!.items[0]!.detail?.includes("Completata"));

    const blockedDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/players/${matchPlayerId}`,
      headers,
    });
    assert.equal(blockedDelete.statusCode, 409, blockedDelete.body);
    assert.deepEqual(blockedDelete.json(), { error: "player_in_use" });
    assert.equal((await pool.query("SELECT 1 FROM players WHERE id=$1", [matchPlayerId])).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM match_lineup_subjects WHERE player_id=$1", [matchPlayerId])).rowCount, 1);
  } finally {
    await app?.close();
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
