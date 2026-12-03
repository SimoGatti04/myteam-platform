import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { applyMigrations } from "../../src/persistence/migrate.js";
import { DomainError } from "../../src/platform/errors.js";
import { PlatformService } from "../../src/platform/service.js";
import { assertSafeIntegrationDatabaseUrl } from "../helpers/integration-database-safety.js";

const enabled = process.env.REQUIRE_POSTGRES_INTEGRATION === "1";
const url = process.env.TEST_DATABASE_URL;
if (enabled) assertSafeIntegrationDatabaseUrl(url);

test("W9 season lifecycle and independent calendar fields are durable, audited and revisioned", {
  skip: !enabled ? "Set REQUIRE_POSTGRES_INTEGRATION=1 and a loopback *_test TEST_DATABASE_URL" : false,
}, async () => {
  const adminPool = new Pool({ connectionString: url });
  const schema = `w9_${randomUUID().replaceAll("-", "")}`;
  let pool: Pool | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  try {
    const version = Number((await adminPool.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num);
    assert.ok(version >= 160000 && version < 170000, `expected PostgreSQL 16, received ${version}`);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await applyMigrations(pool);
    const service = new PlatformService(pool);
    const actor = { subject: "w9-admin" };
    app = createApp({ logger: false, pool, verifyAdminToken: async (authorization) => {
      if (authorization === "Bearer w9-admin") return actor;
      throw new DomainError(401, "invalid_access_token");
    } });
    await app.ready();

    const headers = { authorization: "Bearer w9-admin" };
    const seasonResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/seasons", headers,
      payload: { label: "2026/2027", startsOn: "2026-08-01", endsOn: "2027-07-31" },
    });
    assert.equal(seasonResponse.statusCode, 201, seasonResponse.payload);
    const season = seasonResponse.json<{ id: string; status: string; archivedAt: string | null }>();
    assert.equal(season.status, "active");
    assert.equal(season.archivedAt, null);

    const opponentResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/opponents", headers, payload: { name: "Rivals" },
    });
    assert.equal(opponentResponse.statusCode, 201, opponentResponse.payload);
    const opponent = opponentResponse.json<{ id: string }>();

    const matchResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/matches", headers,
      payload: {
        seasonId: season.id, opponentId: opponent.id, isOfficial: true,
        scheduledAt: "2026-11-01T15:00:00.000Z",
      },
    });
    assert.equal(matchResponse.statusCode, 201, matchResponse.payload);
    const match = matchResponse.json<{
      id: string; scheduledAt: string; scheduledDate: string; scheduledTime: string; scheduleRevision: number;
    }>();
    assert.equal(match.scheduledDate, "2026-11-01");
    assert.equal(match.scheduledTime, "16:00");
    assert.equal(match.scheduleRevision, 0);

    await app.inject({
      method: "PUT", url: "/api/v1/admin/team", headers,
      payload: { name: "MAPI", crestUrl: "https://example.test/crest.png", currentSeasonId: season.id },
    });
    const teamPublish = await app.inject({ method: "POST", url: "/api/v1/admin/team/publish", headers });
    assert.equal(teamPublish.statusCode, 200, teamPublish.payload);
    const matchPublish = await app.inject({ method: "POST", url: `/api/v1/admin/matches/${match.id}/publish`, headers });
    assert.equal(matchPublish.statusCode, 200, matchPublish.payload);

    const unauthenticatedArchive = await app.inject({
      method: "POST", url: `/api/v1/admin/seasons/${season.id}/archive`, payload: { expectedStatus: "active" },
    });
    assert.equal(unauthenticatedArchive.statusCode, 401);

    const archived = await app.inject({
      method: "POST", url: `/api/v1/admin/seasons/${season.id}/archive`, headers,
      payload: { expectedStatus: "active", reason: "Season closed" },
    });
    assert.equal(archived.statusCode, 200, archived.payload);
    const archivedBody = archived.json<{ status: string; archivedAt: string | null }>();
    assert.equal(archivedBody.status, "archived");
    assert.ok(archivedBody.archivedAt);

    // Only automatic provider sync stops; a manual sync-now stays allowed.
    assert.equal(await service.isSeasonSyncAllowed(season.id, "automatic"), false);
    assert.equal(await service.isSeasonSyncAllowed(season.id, "manual"), true);
    const archiveAudit = await pool.query<{ operation: string }>(
      "SELECT operation FROM audit_events WHERE entity_type = 'season' AND entity_id = $1 ORDER BY recorded_at, operation",
      [season.id],
    );
    assert.deepEqual(archiveAudit.rows.map((row) => row.operation), ["create", "archive"]);

    const staleArchive = await app.inject({
      method: "POST", url: `/api/v1/admin/seasons/${season.id}/archive`, headers,
      payload: { expectedStatus: "active" },
    });
    assert.equal(staleArchive.statusCode, 409);
    assert.deepEqual(staleArchive.json(), { error: "season_status_conflict" });

    // Historical public reads keep working after archiving.
    const publicMatches = await app.inject({ method: "GET", url: "/api/v1/public/matches" });
    assert.equal(publicMatches.statusCode, 200, publicMatches.payload);
    assert.deepEqual(publicMatches.json<{ scheduled: Array<{ id: string }> }>().scheduled.map(({ id }) => id), [match.id]);

    const reopened = await app.inject({
      method: "POST", url: `/api/v1/admin/seasons/${season.id}/reopen`, headers,
      payload: { expectedStatus: "archived", reason: "Correction" },
    });
    assert.equal(reopened.statusCode, 200, reopened.payload);
    assert.equal(reopened.json<{ status: string; archivedAt: string | null }>().status, "active");
    assert.equal(reopened.json<{ archivedAt: string | null }>().archivedAt, null);
    assert.equal(await service.isSeasonSyncAllowed(season.id, "automatic"), true);

    const rescheduled = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${match.id}/reschedule`, headers,
      payload: {
        scheduledDate: "2026-11-08", scheduledTime: "18:30", venue: "Campo Comunale",
        reason: "Calendar correction", expectedRevision: 0,
      },
    });
    assert.equal(rescheduled.statusCode, 200, rescheduled.payload);
    const rescheduledBody = rescheduled.json<{
      scheduledAt: string; scheduledDate: string; scheduledTime: string; venue: string; scheduleRevision: number;
    }>();
    assert.equal(rescheduledBody.scheduledDate, "2026-11-08");
    assert.equal(rescheduledBody.scheduledTime, "18:30");
    assert.equal(rescheduledBody.venue, "Campo Comunale");
    assert.equal(rescheduledBody.scheduleRevision, 1);
    assert.equal(rescheduledBody.scheduledAt, "2026-11-08T17:30:00.000Z");

    const staleReschedule = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${match.id}/reschedule`, headers,
      payload: { scheduledDate: "2026-11-09", reason: "Stale write", expectedRevision: 0 },
    });
    assert.equal(staleReschedule.statusCode, 409);
    assert.deepEqual(staleReschedule.json(), { error: "match_schedule_revision_conflict" });

    // A date without a time stays date-only: no synthetic midnight is stored.
    const dateOnly = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${match.id}/reschedule`, headers,
      payload: { scheduledDate: "2026-11-15", scheduledTime: null, reason: "Time pending", expectedRevision: 1 },
    });
    assert.equal(dateOnly.statusCode, 200, dateOnly.payload);
    const dateOnlyBody = dateOnly.json<{ scheduledAt: string | null; scheduledDate: string; scheduledTime: string | null; scheduleRevision: number }>();
    assert.equal(dateOnlyBody.scheduledAt, null);
    assert.equal(dateOnlyBody.scheduledDate, "2026-11-15");
    assert.equal(dateOnlyBody.scheduledTime, null);
    assert.equal(dateOnlyBody.scheduleRevision, 2);

    const postponed = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${match.id}/reschedule`, headers,
      payload: { scheduledDate: null, reason: "Field unavailable", expectedRevision: 2 },
    });
    assert.equal(postponed.statusCode, 200, postponed.payload);
    const postponedBody = postponed.json<{
      status: string; scheduledDate: string | null; scheduledTime: string | null; scheduledAt: string | null; scheduleRevision: number;
    }>();
    assert.equal(postponedBody.status, "postponed");
    assert.equal(postponedBody.scheduledDate, null);
    assert.equal(postponedBody.scheduledTime, null);
    assert.equal(postponedBody.scheduledAt, null);
    assert.equal(postponedBody.scheduleRevision, 3);

    const reslot = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${match.id}/reschedule`, headers,
      payload: { scheduledDate: "2026-12-05", scheduledTime: "15:00", reason: "New slot", expectedRevision: 3 },
    });
    assert.equal(reslot.statusCode, 200, reslot.payload);
    assert.equal(reslot.json<{ status: string }>().status, "scheduled");

    const history = await pool.query<{
      scheduled_at: Date | null; scheduled_date: string; scheduled_time: string | null; venue: string | null; schedule_revision: number | null;
    }>(
      `SELECT scheduled_at, scheduled_date::text AS scheduled_date, scheduled_time, venue, schedule_revision
       FROM match_schedule_history WHERE match_id = $1 ORDER BY recorded_at, id`,
      [match.id],
    );
    assert.equal(history.rows.length, 5);
    assert.equal(history.rows[0]?.scheduled_date, "2026-11-01");
    assert.equal(history.rows[0]?.scheduled_time, "16:00");
    assert.equal(history.rows[1]?.scheduled_date, "2026-11-08");
    assert.equal(history.rows[1]?.scheduled_time, "18:30");
    assert.equal(history.rows[1]?.venue, "Campo Comunale");
    assert.equal(history.rows[1]?.schedule_revision, 1);
    assert.equal(history.rows[2]?.scheduled_date, "2026-11-15");
    assert.equal(history.rows[2]?.scheduled_time, null);
    assert.equal(history.rows[2]?.scheduled_at, null);

    // A draft keeps its null calendar; a time without a date is rejected.
    const draftResponse = await app.inject({
      method: "POST", url: "/api/v1/admin/matches", headers,
      payload: { seasonId: season.id, opponentId: opponent.id, isOfficial: false, status: "to_be_scheduled" },
    });
    assert.equal(draftResponse.statusCode, 201, draftResponse.payload);
    const draft = draftResponse.json<{ id: string; scheduleRevision: number }>();
    assert.equal(draft.scheduleRevision, 0);
    const orphanTime = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${draft.id}/reschedule`, headers,
      payload: { scheduledTime: "10:00", reason: "Invalid", expectedRevision: 0 },
    });
    assert.equal(orphanTime.statusCode, 400);
    assert.deepEqual(orphanTime.json(), { error: "scheduled_time_requires_date" });

    const draftScheduled = await app.inject({
      method: "POST", url: `/api/v1/admin/matches/${draft.id}/reschedule`, headers,
      payload: { scheduledDate: "2026-12-01", reason: "Slot found", expectedRevision: 0 },
    });
    assert.equal(draftScheduled.statusCode, 200, draftScheduled.payload);
    const scheduledDraft = draftScheduled.json();
    assert.equal(scheduledDraft.id, draft.id);
    assert.equal(scheduledDraft.status, "scheduled");
    assert.equal(scheduledDraft.scheduledDate, "2026-12-01");
    assert.equal(scheduledDraft.scheduledTime, null);
    assert.equal(scheduledDraft.scheduledAt, null);
    assert.equal(scheduledDraft.scheduleRevision, 1);
    const draftHistory = await pool.query(
      `SELECT status, scheduled_date::text AS scheduled_date, scheduled_time, scheduled_at
       FROM match_schedule_history WHERE match_id = $1 AND schedule_revision = 1`,
      [draft.id],
    );
    assert.deepEqual(draftHistory.rows, [{
      status: "scheduled", scheduled_date: "2026-12-01", scheduled_time: null, scheduled_at: null,
    }]);

  } finally {
    await app?.close();
    if (pool) await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool.end();
  }
});
