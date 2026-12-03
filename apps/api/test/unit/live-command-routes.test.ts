import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

const MATCH = "22222222-2222-4222-8222-222222222222";
const OTHER_MATCH = "33333333-3333-4333-8333-333333333333";
const SESSION = "11111111-1111-4111-8111-111111111111";
const COMMAND = "44444444-4444-4444-8444-444444444444";
const CLIENT_ID = "ios-device-a";
const RAW_PROOF = "A".repeat(43);
const HASH = createHash("sha256").update(RAW_PROOF).digest("hex");
const CREATED_AT = new Date("2026-11-19T12:34:56.789Z");
const SCORE_COMMAND = "88888888-8888-4888-8888-888888888888";
const SCORE_RECEIPT = "99999999-9999-4999-8999-999999999999";
const SCORE_APPLIED_AT = new Date("2026-11-19T12:40:00.000Z");
const CLOCK_COMMAND = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLOCK_RECEIPT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLOCK_RECORDED_AT = new Date("2026-11-19T12:45:00.000Z");

interface StoredEvent {
  id: string;
  match_id: string;
  kind: string;
  team_side: string;
  credited_side: string;
  subtype: string | null;
  period: number | null;
  minute: number | null;
  player_id: string | null;
  player_name: string | null;
  assist_player_id: string | null;
  assist_player_name: string | null;
  subject_id: string | null;
  subject_player_id: string | null;
  subject_name: string | null;
  scorer_subject_id: string | null;
  scorer_subject_player_id: string | null;
  scorer_subject_name: string | null;
  assist_subject_id: string | null;
  assist_subject_player_id: string | null;
  assist_subject_name: string | null;
  out_subject_id: string | null;
  out_subject_player_id: string | null;
  out_subject_name: string | null;
  in_subject_id: string | null;
  in_subject_player_id: string | null;
  in_subject_name: string | null;
  client_event_id: string | null;
  source_kind: string;
  created_at: Date;
}

interface StoredScore {
  match_id: string;
  team_score: number;
  opponent_score: number;
  home_score: number | null;
  away_score: number | null;
  revision: number;
  recorded_at: Date;
  updated_at: Date;
  source_kind: string;
  live_command_id: string | null;
}

interface StoredClock {
  match_id?: string;
  client_id?: string;
  owner_subject?: string;
  session_id: string;
  command_id: string;
  period: number;
  elapsed_seconds: number;
  running: boolean;
  recorded_at: Date;
}

interface StoredClockCommand extends StoredClock {
  receipt_id: string;
  match_id: string;
  client_id: string;
  owner_subject: string;
  expected_previous_command_id: string | null;
}

interface StoredScoreCommand {
  command_id: string;
  receipt_id: string;
  match_id: string;
  session_id: string;
  client_id: string;
  owner_subject: string;
  team_score: number;
  opponent_score: number;
  applied_at: Date;
}

interface LiveRow {
  id: string;
  match_id: string;
  owner_subject: string;
  client_id: string;
  possession_proof_hash: string;
  state: "active" | "terminated";
  started_at: Date;
  auto_close_at: Date | null;
  ended_at: Date | null;
}

function rows<T extends QueryResultRow>(value: T[]): QueryResult<T> {
  return { rows: value, rowCount: value.length, command: "SELECT", oid: 0, fields: [] };
}

/** Minimal in-memory stand-in for the pg Client used by the real service. */
class ScriptedClient {
  calls: { sql: string; params: unknown[] }[] = [];
  events: StoredEvent[] = [];
  audits: { entityId: string; actor: string }[] = [];
  active: LiveRow | null = {
    id: SESSION, match_id: MATCH, owner_subject: "admin-a", client_id: CLIENT_ID, possession_proof_hash: HASH,
    state: "active", started_at: new Date("2026-11-19T12:00:00.000Z"), auto_close_at: null, ended_at: null,
  };
  scores = new Map<string, StoredScore>();
  deltas = new Map<string, {
    team_score_after: number; opponent_score_after: number;
    home_score_after: number | null; away_score_after: number | null; result_revision_after: number;
  }>();
  scoreCommands = new Map<string, StoredScoreCommand>();
  clockState = new Map<string, StoredClock>();
  clockCommands = new Map<string, StoredClockCommand>();
  /** Simulates a concurrent winning insert: hide the row, fail INSERT once, then reveal it. */
  race: { hideExisting: boolean; failInsert: boolean } | null = null;

  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const normalized = sql.trim().replace(/\s+/g, " ");
    this.calls.push({ sql: normalized, params });

    if (normalized.startsWith("BEGIN") || normalized === "COMMIT" || normalized === "ROLLBACK") return rows<T>([]);
    if (normalized.includes("FROM match_sport_clock")) return rows<T>([]);
    if (normalized.includes("FROM live_match_sport_clock_commands command")) return rows<T>([]);
    if (normalized.includes("FROM live_session_transfers")) return rows<T>([]);
    if (normalized.includes("clock_timestamp() AS server_now_utc")) return rows([{ server_now_utc: CLOCK_RECORDED_AT } as unknown as T]);
    if (normalized.includes("clock_timestamp() AS now")) return rows([{ now: CLOCK_RECORDED_AT } as unknown as T]);
    if (normalized.includes("pg_advisory_xact_lock")) return rows<T>([]);
    if (normalized.includes("auto_close_at IS NOT NULL")) return rows<T>([]);
    if (normalized.includes("FROM live_sessions WHERE state = 'active'")) {
      return rows(this.active ? [this.active] as unknown as T[] : []);
    }
    if (normalized.includes("FROM live_sessions") && normalized.includes("ORDER BY CASE WHEN state = 'active'")) {
      return rows(this.active ? [this.active] as unknown as T[] : []);
    }
    if (normalized.includes("FROM matches WHERE id = $1 FOR UPDATE")) {
      const match = { id: String(params[0]) === MATCH ? MATCH : OTHER_MATCH, status: "scheduled" };
      return rows([match] as unknown as T[]);
    }
    if (normalized.includes("FROM matches m") && normalized.includes("WHERE m.id = $1")) {
      const match = {
        id: String(params[0]) === MATCH ? MATCH : OTHER_MATCH,
        season_id: "66666666-6666-4666-8666-666666666666",
        opponent_id: "77777777-7777-4777-8777-777777777777",
        competition_id: null,
        home_participant_id: null,
        away_participant_id: null,
        our_participant_id: null,
        home_display_name: null,
        home_provider_key: null,
        home_external_ref: null,
        home_logo_ref: null,
        home_source_kind: null,
        away_display_name: null,
        away_provider_key: null,
        away_external_ref: null,
        away_logo_ref: null,
        away_source_kind: null,
        is_official: false,
        scheduled_at: null,
        status: "scheduled",
        published_at: null,
      };
      return rows([match] as unknown as T[]);
    }
    if (normalized.includes("FROM matches WHERE id = $1")) {
      const match = {
        id: String(params[0]) === MATCH ? MATCH : OTHER_MATCH,
        season_id: "66666666-6666-4666-8666-666666666666",
        opponent_id: "77777777-7777-4777-8777-777777777777",
        competition_id: null,
        is_official: false,
        scheduled_at: null,
        status: "scheduled",
        published_at: null,
      };
      return rows([match] as unknown as T[]);
    }
    if (normalized.includes("FROM live_match_clock_state WHERE match_id = $1")) {
      const state = this.clockState.get(String(params[0]));
      return rows(state ? [state] as unknown as T[] : []);
    }
    if (normalized.includes("FROM live_match_clock_commands WHERE command_id = $1")) {
      const command = this.clockCommands.get(String(params[0]));
      return rows(command ? [command] as unknown as T[] : []);
    }
    if (normalized.startsWith("INSERT INTO live_match_clock_commands")) {
      const command: StoredClockCommand = {
        command_id: String(params[0]),
        receipt_id: String(params[1]),
        match_id: String(params[2]),
        session_id: String(params[3]),
        client_id: String(params[4]),
        owner_subject: String(params[5]),
        expected_previous_command_id: params[6] === null ? null : String(params[6]),
        period: Number(params[7]),
        elapsed_seconds: Number(params[8]),
        running: false,
        recorded_at: CLOCK_RECORDED_AT,
      };
      if (this.clockCommands.has(command.command_id)) {
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
      this.clockCommands.set(command.command_id, command);
      return rows([command] as unknown as T[]);
    }
    if (normalized.startsWith("INSERT INTO live_match_clock_state")) {
      const state: StoredClock = {
        match_id: String(params[0]),
        session_id: String(params[1]),
        client_id: String(params[2]),
        owner_subject: String(params[3]),
        command_id: String(params[4]),
        period: Number(params[5]),
        elapsed_seconds: Number(params[6]),
        running: false,
        recorded_at: params[7] as Date,
      } as StoredClock;
      this.clockState.set(String(params[0]), state);
      return rows<T>([]);
    }
    if (normalized.includes("SELECT team_score, opponent_score, updated_at, source_kind, live_command_id")) {
      const score = this.scores.get(String(params[0]));
      return rows(score ? [score] as unknown as T[] : []);
    }
    if (normalized.includes("FROM match_results WHERE match_id = $1")) {
      const score = this.scores.get(String(params[0]));
      return rows(score ? [score] as unknown as T[] : []);
    }
    if (normalized.includes("FROM match_events") && normalized.includes("kind = 'goal'") && normalized.includes("retired_at IS NULL")) {
      const goals = this.events
        .filter((event) => event.match_id === params[0] && event.kind === "goal")
        .map((event) => ({
          id: event.id,
          source_kind: event.source_kind,
          credited_side: event.credited_side,
          period: event.period,
          minute: event.minute,
        }));
      return rows(goals as unknown as T[]);
    }
    if (normalized.includes("FROM live_match_score_commands WHERE command_id = $1")) {
      const command = this.scoreCommands.get(String(params[0]));
      return rows(command ? [command] as unknown as T[] : []);
    }
    if (normalized.startsWith("INSERT INTO live_match_score_commands")) {
      const command: StoredScoreCommand = {
        command_id: String(params[0]),
        receipt_id: String(params[1]),
        match_id: String(params[2]),
        session_id: String(params[3]),
        client_id: String(params[4]),
        owner_subject: String(params[5]),
        team_score: Number(params[6]),
        opponent_score: Number(params[7]),
        applied_at: SCORE_APPLIED_AT,
      };
      if (this.scoreCommands.has(command.command_id)) {
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
      this.scoreCommands.set(command.command_id, command);
      return rows([command] as unknown as T[]);
    }
    if (normalized.startsWith("INSERT INTO match_results")) {
      const matchId = String(params[0]);
      const previous = this.scores.get(matchId);
      const scoreCommand = normalized.includes("'live_score_command'");
      const score: StoredScore = {
        match_id: matchId,
        team_score: Number(params[1]),
        opponent_score: Number(params[2]),
        home_score: params[3] as number | null,
        away_score: params[4] as number | null,
        revision: (previous?.revision ?? 0) + 1,
        recorded_at: previous?.recorded_at ?? SCORE_APPLIED_AT,
        updated_at: SCORE_APPLIED_AT,
        source_kind: scoreCommand ? "live_score_command" : String(params[5]),
        live_command_id: scoreCommand
          ? String(params[6])
          : previous?.live_command_id ?? null,
      };
      this.scores.set(matchId, score);
      return rows([score] as unknown as T[]);
    }
    if (normalized.startsWith("INSERT INTO match_score_deltas")) {
      this.deltas.set(`${String(params[1])}:${String(params[2])}`, {
        team_score_after: params[9] as number,
        opponent_score_after: params[10] as number,
        home_score_after: params[11] as number | null,
        away_score_after: params[12] as number | null,
        result_revision_after: params[8] as number,
      });
      return rows<T>([]);
    }
    if (normalized.includes("FROM match_score_deltas WHERE match_id = $1 AND event_id = $2")) {
      const delta = this.deltas.get(`${String(params[0])}:${String(params[1])}`);
      return rows(delta ? [delta] as unknown as T[] : []);
    }
    if (normalized.includes("FROM match_events") && normalized.includes("kind = 'goal'") && normalized.includes("team_side = 'team'")) {
      const goals = this.events
        .filter((event) => event.match_id === params[0] && event.kind === "goal" && event.team_side === "team")
        .map((event) => ({ id: event.id, source_kind: event.source_kind }));
      return rows(goals as unknown as T[]);
    }
    if (normalized.includes("WHERE e.match_id = $1") && normalized.includes("ORDER BY e.period")) {
      const timeline = this.events.filter((event) => event.match_id === params[0]);
      return rows(timeline as unknown as T[]);
    }
    if (normalized.includes("WHERE e.match_id = $1 AND e.client_event_id = $2")) {
      if (this.race?.hideExisting) return rows<T>([]);
      const existing = this.events.find((event) =>
        event.match_id === params[0] && event.client_event_id === params[1]);
      return rows(existing ? [existing] as unknown as T[] : []);
    }
    if (normalized.startsWith("SELECT 1 FROM players")) return { ...rows<T>([]), rowCount: 0 };
    if (normalized.startsWith("INSERT INTO match_events") && normalized.includes("'score_placeholder'")) {
      // Placeholder events are derived bookkeeping; LIVE state tests do not
      // need to materialize them in the fake event log.
      return rows<T>([]);
    }
    if (normalized.startsWith("INSERT INTO match_events")) {
      if (this.race?.failInsert) {
        this.race = { ...this.race, hideExisting: false, failInsert: false };
        throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      }
      const created: StoredEvent = {
        id: String(params[0]),
        match_id: String(params[1]),
        kind: String(params[2]),
        team_side: String(params[3]),
        credited_side: String(params[4]),
        subtype: params[5] === null ? null : String(params[5]),
        period: params[6] === null ? null : Number(params[6]),
        minute: params[7] === null ? null : Number(params[7]),
        player_id: params[8] === null ? null : String(params[8]),
        player_name: null,
        assist_player_id: params[9] === null ? null : String(params[9]),
        assist_player_name: null,
        subject_id: params[10] === null ? null : String(params[10]),
        subject_player_id: null,
        subject_name: null,
        scorer_subject_id: params[11] === null ? null : String(params[11]),
        scorer_subject_player_id: null,
        scorer_subject_name: null,
        assist_subject_id: params[12] === null ? null : String(params[12]),
        assist_subject_player_id: null,
        assist_subject_name: null,
        out_subject_id: params[13] === null ? null : String(params[13]),
        out_subject_player_id: null,
        out_subject_name: null,
        in_subject_id: params[14] === null ? null : String(params[14]),
        in_subject_player_id: null,
        in_subject_name: null,
        client_event_id: params[15] === null ? null : String(params[15]),
        source_kind: String(params[16]),
        created_at: CREATED_AT,
      };
      this.events.push(created);
      return rows([{ id: created.id }] as unknown as T[]);
    }
    if (normalized.includes("WHERE e.id = $1")) {
      const hydrated = this.events.find((event) => event.id === params[0]);
      return rows(hydrated ? [hydrated] as unknown as T[] : []);
    }
    if (normalized.startsWith("INSERT INTO audit_events")) {
      this.audits.push({ entityId: String(params[2]), actor: String(params[5]) });
      return rows<T>([]);
    }
    throw new Error(`Unexpected SQL in fake client: ${normalized}`);
  }

  release(): void {}
}

function poolOf(client: ScriptedClient): Pool {
  return {
    connect: async () => client as unknown as PoolClient,
    query: (sql: string, params: unknown[]) => client.query(sql, params),
  } as unknown as Pool;
}

function buildApp(client: ScriptedClient, verifyAdminToken?: (header: string | undefined) => Promise<{ subject: string }>) {
  return createApp({
    logger: false,
    pool: poolOf(client),
    verifyAdminToken: verifyAdminToken ?? (async (header) => {
      if (header === "Bearer admin-a") return { subject: "admin-a" };
      if (header === "Bearer admin-b") return { subject: "admin-b" };
      throw new DomainError(401, "authentication_required");
    }),
  });
}

const validHeaders = {
  authorization: "Bearer admin-a",
  "x-live-session-id": SESSION,
  "x-live-client-id": CLIENT_ID,
  "x-live-possession-proof": RAW_PROOF,
};

function commandPayload(overrides: Record<string, unknown> = {}) {
  return {
    commandId: COMMAND,
    matchId: MATCH,
    kind: "match.event",
    payload: { kind: "yellow_card", side: "opponent", period: 1, minute: 15 },
    ...overrides,
  };
}

test("LIVE command route fails closed without a verifier and rejects unauthenticated callers", async (t) => {
  const unconfiguredClient = new ScriptedClient();
  const bare = createApp({ logger: false, pool: poolOf(unconfiguredClient) });
  t.after(() => bare.close());
  const missingVerifier = await bare.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  assert.equal(missingVerifier.statusCode, 503);
  assert.deepEqual(missingVerifier.json(), { error: "admin_auth_not_configured" });

  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());
  const anonymous = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", payload: commandPayload(),
  });
  assert.equal(anonymous.statusCode, 401);
  assert.deepEqual(anonymous.json(), { error: "authentication_required" });
  assert.equal(client.calls.some(({ sql }) => sql.startsWith("INSERT")), false);
});

test("admin LIVE state reload projects persisted session, match and event timeline without proof material", async (t) => {
  const client = new ScriptedClient();
  client.events.push({
    id: "55555555-5555-4555-8555-555555555555",
    match_id: MATCH,
    kind: "goal",
    team_side: "team",
    credited_side: "team",
    subtype: null,
    period: 1,
    minute: 15,
    player_id: null,
    player_name: null,
    assist_player_id: null,
    assist_player_name: null,
    subject_id: null,
    subject_player_id: null,
    subject_name: null,
    scorer_subject_id: null,
    scorer_subject_player_id: null,
    scorer_subject_name: null,
    assist_subject_id: null,
    assist_subject_player_id: null,
    assist_subject_name: null,
    out_subject_id: null,
    out_subject_player_id: null,
    out_subject_name: null,
    in_subject_id: null,
    in_subject_player_id: null,
    in_subject_name: null,
    client_event_id: COMMAND,
    source_kind: "live_command",
    created_at: CREATED_AT,
  });
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({ method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer admin-a" } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    session: {
      sessionId: SESSION, matchId: MATCH, clientId: CLIENT_ID,
      state: "active", startedAt: "2026-11-19T12:00:00.000Z", autoCloseAt: null, endedAt: null,
    },
    match: {
      id: MATCH, seasonId: "66666666-6666-4666-8666-666666666666",
      opponentId: "77777777-7777-4777-8777-777777777777", competitionId: null,
      homeParticipant: null, awayParticipant: null, isOurTeam: true,
      isOfficial: false, scheduledAt: null, scheduledDate: null, scheduledTime: null,
      venue: null, scheduleRevision: 0, status: "scheduled", publishedAt: null,
      archivedAt: null, isProviderMatch: false,
    },
    recordedResult: null,
    score: null,
    events: [{
      receiptId: "55555555-5555-4555-8555-555555555555", commandId: COMMAND, matchId: MATCH,
      kind: "goal", side: "team", creditedSide: "team", subtype: null,
      period: 1, periodIndex: 1, minute: 15, player: null, assist: null,
      subject: null, scorerSubject: null, assistSubject: null, outSubject: null, inSubject: null,
      createdAt: CREATED_AT.toISOString(),
    }],
    clock: null,
    periodTransitions: [],
  });
  assert.equal(response.body.includes(RAW_PROOF), false);
  assert.equal(response.body.includes(HASH), false);

  const unauthenticated = await app.inject({ method: "GET", url: "/api/v1/admin/live/state" });
  assert.equal(unauthenticated.statusCode, 401);
});

test("missing, partial and unknown proof fields fail closed without writes", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const noProof = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: { authorization: "Bearer admin-a", "x-admin-subject": "admin-a" },
    payload: commandPayload(),
  });
  assert.equal(noProof.statusCode, 409);
  assert.deepEqual(noProof.json(), { error: "live_session_owner_required" });

  const partialProof = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: { authorization: "Bearer admin-a", "x-live-session-id": SESSION },
    payload: commandPayload(),
  });
  assert.equal(partialProof.statusCode, 400);
  assert.deepEqual(partialProof.json(), { error: "live_session_proof_invalid" });
  assert.equal(client.calls.some(({ sql }) => /^(INSERT|UPDATE|DELETE)/.test(sql)), false);
});

test("unknown top-level or payload keys are rejected instead of silently stripped", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  for (const payload of [
    commandPayload({ ownerSubject: "attacker" }),
    commandPayload({ payload: { kind: "yellow_card", side: "opponent", period: 1, minute: 15, possessionProofHash: HASH } }),
  ]) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload,
    });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "request_validation_failed" });
  }
  assert.equal(client.calls.length, 0);
});

test("a fully matching proof commits one event and returns the durable applied ACK", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: { ...validHeaders, "x-admin-subject": "forged-admin", "x-live-owner-subject": "forged-owner" },
    payload: commandPayload(),
  });
  assert.equal(response.statusCode, 201, response.body);
  const ack = response.json<Record<string, unknown>>();
  assert.deepEqual(Object.keys(ack).sort(), [
    "clientId", "commandId", "kind", "matchId", "receiptId", "receivedAt", "sessionId", "status",
  ]);
  assert.equal(ack.commandId, COMMAND);
  assert.equal(ack.sessionId, SESSION);
  assert.equal(ack.matchId, MATCH);
  assert.equal(ack.clientId, CLIENT_ID);
  assert.equal(ack.kind, "match.event");
  assert.equal(ack.status, "applied");
  assert.equal(ack.receivedAt, CREATED_AT.toISOString());
  assert.equal(client.events.length, 1);
  assert.equal(client.events[0]?.id, ack.receiptId);
  assert.equal(client.events[0]?.client_event_id, COMMAND);
  assert.deepEqual(client.audits, [{ entityId: String(ack.receiptId), actor: "admin-a" }]);
  assert.equal(response.body.includes(RAW_PROOF), false);
  assert.equal(response.body.includes(HASH), false);
});

test("an identical retry returns 200 with the same receipt and timestamp", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());
  const first = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  const retry = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  assert.equal(first.statusCode, 201);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());
  assert.equal(client.events.length, 1);
  assert.equal(client.audits.length, 1);
});

test("an altered payload for the same commandId conflicts without a second event", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());
  await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  const conflict = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: validHeaders,
    payload: commandPayload({ payload: { kind: "yellow_card", side: "opponent", period: 2, minute: 80 } }),
  });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: "idempotency_key_conflict" });
  assert.equal(client.events.length, 1);
  assert.equal(client.audits.length, 1);
});

test("wrong admin, wrong match or terminated session are denied with no event or audit", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const wrongAdmin = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: { ...validHeaders, authorization: "Bearer admin-b" }, payload: commandPayload(),
  });
  assert.equal(wrongAdmin.statusCode, 409);
  assert.deepEqual(wrongAdmin.json(), { error: "live_session_owner_required" });

  const wrongMatch = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events",
    headers: validHeaders, payload: commandPayload({ matchId: OTHER_MATCH }),
  });
  assert.equal(wrongMatch.statusCode, 409);

  client.active = null;
  const terminated = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  assert.equal(terminated.statusCode, 409);

  assert.equal(client.events.length, 0);
  assert.equal(client.audits.length, 0);
});

test("a concurrent unique-index loser re-reads the committed event instead of failing", async (t) => {
  const client = new ScriptedClient();
  client.race = { hideExisting: true, failInsert: true };
  client.events.push({
    id: "55555555-5555-4555-8555-555555555555",
    match_id: MATCH,
    kind: "yellow_card",
    team_side: "opponent",
    credited_side: "opponent",
    subtype: null,
    period: 1,
    minute: 15,
    player_id: null,
    player_name: null,
    assist_player_id: null,
    assist_player_name: null,
    subject_id: null,
    subject_player_id: null,
    subject_name: null,
    scorer_subject_id: null,
    scorer_subject_player_id: null,
    scorer_subject_name: null,
    assist_subject_id: null,
    assist_subject_player_id: null,
    assist_subject_name: null,
    out_subject_id: null,
    out_subject_player_id: null,
    out_subject_name: null,
    in_subject_id: null,
    in_subject_player_id: null,
    in_subject_name: null,
    client_event_id: COMMAND,
    source_kind: "live_command",
    created_at: CREATED_AT,
  });
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-events", headers: validHeaders, payload: commandPayload(),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json<{ receiptId: string }>().receiptId, "55555555-5555-4555-8555-555555555555");
  assert.equal(response.json<{ receivedAt: string }>().receivedAt, CREATED_AT.toISOString());
  assert.equal(client.events.length, 1);
  assert.equal(client.audits.length, 0);
});

function scorePayload(overrides: Record<string, unknown> = {}) {
  return {
    commandId: SCORE_COMMAND,
    matchId: MATCH,
    teamScore: 2,
    opponentScore: 1,
    ...overrides,
  };
}

test("an explicit LIVE score command persists one non-final score and reloads it in the snapshot", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: { ...validHeaders, "x-admin-subject": "forged-admin" },
    payload: scorePayload(),
  });
  assert.equal(response.statusCode, 201, response.body);
  const ack = response.json<Record<string, unknown>>();
  assert.deepEqual(Object.keys(ack).sort(), [
    "clientId", "commandId", "kind", "matchId", "opponentScore", "receiptId",
    "receivedAt", "sessionId", "status", "teamScore",
  ]);
  assert.equal(ack.commandId, SCORE_COMMAND);
  assert.equal(ack.sessionId, SESSION);
  assert.equal(ack.matchId, MATCH);
  assert.equal(ack.clientId, CLIENT_ID);
  assert.equal(ack.kind, "match.score");
  assert.equal(ack.status, "applied");
  assert.equal(ack.teamScore, 2);
  assert.equal(ack.opponentScore, 1);
  assert.equal(ack.receivedAt, SCORE_APPLIED_AT.toISOString());
  assert.equal(response.body.includes(RAW_PROOF), false);
  assert.equal(response.body.includes(HASH), false);
  // The actor always comes from the token verifier, never from the request.
  assert.equal(client.scoreCommands.get(SCORE_COMMAND)?.owner_subject, "admin-a");
  assert.deepEqual(client.audits, [{ entityId: MATCH, actor: "admin-a" }]);

  const state = await app.inject({
    method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(state.statusCode, 200, state.body);
  const snapshot = state.json<{
    match: { status: string };
    recordedResult: { teamScore: number; opponentScore: number };
    score: Record<string, unknown>;
  }>();
  assert.equal(snapshot.match.status, "scheduled");
  assert.equal(snapshot.recordedResult.teamScore, 2);
  assert.equal(snapshot.recordedResult.opponentScore, 1);
  assert.deepEqual(snapshot.score, {
    teamScore: 2,
    opponentScore: 1,
    updatedAt: SCORE_APPLIED_AT.toISOString(),
    isFinal: false,
    provenance: "live_command",
    commandId: SCORE_COMMAND,
  });
});

test("a retried LIVE score command returns the same receipt without writing twice", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const first = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score", headers: validHeaders, payload: scorePayload(),
  });
  assert.equal(first.statusCode, 201, first.body);
  const writes = client.calls.filter(({ sql }) => sql.startsWith("INSERT INTO match_results")).length;

  const retry = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score", headers: validHeaders, payload: scorePayload(),
  });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());
  assert.equal(client.calls.filter(({ sql }) => sql.startsWith("INSERT INTO match_results")).length, writes);
  assert.equal(client.scoreCommands.size, 1);
});

test("an altered payload for the same score commandId conflicts without touching the score", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const first = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score", headers: validHeaders, payload: scorePayload(),
  });
  assert.equal(first.statusCode, 201, first.body);

  const conflict = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: validHeaders, payload: scorePayload({ teamScore: 3 }),
  });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: "idempotency_key_conflict" });
  assert.equal(client.scores.get(MATCH)?.team_score, 2);
  assert.equal(client.audits.length, 1);
});

test("an unknown score command field is rejected before any write", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: validHeaders, payload: { ...scorePayload(), possessionProofHash: HASH },
  });
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), { error: "request_validation_failed" });
  assert.equal(client.calls.length, 0);
});

test("score commands deny foreign admin, foreign match and terminated sessions without partial writes", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const wrongAdmin = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: { ...validHeaders, authorization: "Bearer admin-b" }, payload: scorePayload(),
  });
  assert.equal(wrongAdmin.statusCode, 409);
  assert.deepEqual(wrongAdmin.json(), { error: "live_session_owner_required" });

  const wrongMatch = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: validHeaders, payload: scorePayload({ matchId: OTHER_MATCH }),
  });
  assert.equal(wrongMatch.statusCode, 409);

  const staleProof = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: { ...validHeaders, "x-live-possession-proof": "B".repeat(43) }, payload: scorePayload(),
  });
  assert.equal(staleProof.statusCode, 409);

  client.active = null;
  const terminated = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score",
    headers: validHeaders, payload: scorePayload(),
  });
  assert.equal(terminated.statusCode, 409);

  assert.equal(client.scores.size, 0);
  assert.equal(client.scoreCommands.size, 0);
  assert.equal(client.audits.length, 0);
});

test("a concurrent score-command loser replays the committed receipt", async (t) => {
  const client = new ScriptedClient();
  client.scoreCommands.set(SCORE_COMMAND, {
    command_id: SCORE_COMMAND,
    receipt_id: SCORE_RECEIPT,
    match_id: MATCH,
    session_id: SESSION,
    client_id: CLIENT_ID,
    owner_subject: "admin-a",
    team_score: 2,
    opponent_score: 1,
    applied_at: SCORE_APPLIED_AT,
  });
  // Hide the row from the in-transaction check so the INSERT hits the unique
  // key; the post-conflict re-read outside that transaction must see it again.
  const originalQuery = client.query.bind(client);
  let hideOnce = true;
  client.query = async function patched<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
    if (hideOnce && sql.includes("FROM live_match_score_commands WHERE command_id = $1")) {
      hideOnce = false;
      return { ...(await originalQuery<T>(sql, params)), rows: [] };
    }
    return originalQuery<T>(sql, params);
  } as typeof client.query;
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-score", headers: validHeaders, payload: scorePayload(),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json<{ receiptId: string }>().receiptId, SCORE_RECEIPT);
  assert.equal(response.json<{ receivedAt: string }>().receivedAt, SCORE_APPLIED_AT.toISOString());
});

function clockPayload(overrides: Record<string, unknown> = {}) {
  return {
    commandId: CLOCK_COMMAND,
    matchId: MATCH,
    expectedPreviousCommandId: null,
    period: 1,
    elapsedSeconds: 742,
    running: false,
    ...overrides,
  };
}

test("an owner clock checkpoint is paused, idempotent and visible after reload", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const response = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock",
    headers: { ...validHeaders, "x-admin-subject": "forged" },
    payload: clockPayload(),
  });
  assert.equal(response.statusCode, 201, response.body);
  const ack = response.json<Record<string, unknown>>();
  assert.deepEqual(Object.keys(ack).sort(), [
    "clientId", "commandId", "elapsedSeconds", "kind", "matchId", "period",
    "receiptId", "recordedAt", "running", "sessionId", "status",
  ]);
  assert.equal(ack.commandId, CLOCK_COMMAND);
  assert.equal(ack.sessionId, SESSION);
  assert.equal(ack.matchId, MATCH);
  assert.equal(ack.clientId, CLIENT_ID);
  assert.equal(ack.kind, "match.clock");
  assert.equal(ack.status, "applied");
  assert.equal(ack.period, 1);
  assert.equal(ack.elapsedSeconds, 742);
  assert.equal(ack.running, false);
  assert.equal(ack.recordedAt, CLOCK_RECORDED_AT.toISOString());
  assert.equal(response.body.includes(RAW_PROOF), false);
  assert.equal(response.body.includes(HASH), false);
  assert.equal(client.clockCommands.get(CLOCK_COMMAND)?.owner_subject, "admin-a");
  assert.deepEqual(client.audits, [{ entityId: MATCH, actor: "admin-a" }]);

  const state = await app.inject({
    method: "GET", url: "/api/v1/admin/live/state", headers: { authorization: "Bearer admin-a" },
  });
  assert.equal(state.statusCode, 200, state.body);
  assert.deepEqual(state.json<{ clock: Record<string, unknown> }>().clock, {
    sessionId: SESSION,
    commandId: CLOCK_COMMAND,
    period: 1,
    elapsedSeconds: 742,
    running: false,
    recordedAt: CLOCK_RECORDED_AT.toISOString(),
  });
});

test("clock command retry is stable; stale head and conflicting command payload do not overwrite it", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const first = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock", headers: validHeaders, payload: clockPayload(),
  });
  assert.equal(first.statusCode, 201, first.body);
  const retry = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock", headers: validHeaders, payload: clockPayload(),
  });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const conflict = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock", headers: validHeaders,
    payload: clockPayload({ elapsedSeconds: 900 }),
  });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: "idempotency_key_conflict" });

  const staleHead = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock", headers: validHeaders,
    payload: clockPayload({ commandId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", elapsedSeconds: 700 }),
  });
  assert.equal(staleHead.statusCode, 409);
  assert.deepEqual(staleHead.json(), { error: "live_clock_checkpoint_stale" });
  assert.equal(client.clockState.get(MATCH)?.elapsed_seconds, 742);
  assert.equal(client.clockCommands.size, 1);
  assert.equal(client.audits.length, 1);
});

test("clock checkpoints reject unsupported running state, foreign proof and closed ownership", async (t) => {
  const client = new ScriptedClient();
  const app = buildApp(client);
  t.after(() => app.close());

  const running = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock", headers: validHeaders,
    payload: clockPayload({ running: true }),
  });
  assert.equal(running.statusCode, 400);

  const foreignAdmin = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock",
    headers: { ...validHeaders, authorization: "Bearer admin-b" }, payload: clockPayload(),
  });
  assert.equal(foreignAdmin.statusCode, 409);
  const wrongClient = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock",
    headers: { ...validHeaders, "x-live-client-id": "other-device" }, payload: clockPayload(),
  });
  assert.equal(wrongClient.statusCode, 409);
  const wrongProof = await app.inject({
    method: "POST", url: "/api/v1/admin/live/commands/match-clock",
    headers: { ...validHeaders, "x-live-possession-proof": "C".repeat(43) }, payload: clockPayload(),
  });
  assert.equal(wrongProof.statusCode, 409);
  assert.equal(client.clockCommands.size, 0);
  assert.equal(client.audits.length, 0);
});
