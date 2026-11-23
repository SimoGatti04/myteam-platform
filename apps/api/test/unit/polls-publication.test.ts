import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, QueryResult } from "pg";
import { createApp } from "../../src/app.js";

interface QueryResultLike {
  command: string;
  rowCount: number;
  oid: number;
  fields: unknown[];
  rows: unknown[];
}

function result(rows: unknown[] = []): QueryResultLike {
  return { command: "SELECT", rowCount: rows.length, oid: 0, fields: [], rows };
}

/** Routes every SQL statement to a canned result; enough for the publication gate. */
function routingPool(route: (sql: string) => unknown[]): Pool {
  const query = async (sql: string) => result(route(sql)) as unknown as QueryResult;
  const client = { query, release: () => undefined };
  return { query, connect: async () => client } as unknown as Pool;
}

const pollId = "11111111-1111-4111-8111-111111111111";
const candidateId = "22222222-2222-4222-8222-222222222222";

const TEAM_GATE = /FROM team_profile WHERE id = 1 AND published_at IS NOT NULL/;

async function callPublishedTeam(
  published: boolean,
  method: "GET" | "POST",
  url: string,
  payload?: object,
) {
  const app = createApp({
    logger: false,
    pool: routingPool((sql) => (TEAM_GATE.test(sql) ? (published ? [{ "?column?": 1 }] : []) : [])),
  });
  try {
    return await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
  } finally {
    await app.close();
  }
}

test("the admin ballot list is absent even with an authorized admin", async () => {
  const app = createApp({
    logger: false,
    pool: routingPool(() => assert.fail("the removed ballot route must not query the database")),
    verifyAdminToken: async () => ({ subject: "admin" }),
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/admin/polls/${pollId}/votes`,
      headers: { authorization: "Bearer admin" },
    });
    assert.equal(response.statusCode, 404, response.payload);
  } finally {
    await app.close();
  }
});

test("an unpublished team exposes no public poll list", async () => {
  const response = await callPublishedTeam(false, "GET", "/api/v1/public/polls");
  assert.equal(response.statusCode, 404, response.payload);
  assert.deepEqual(response.json(), { error: "public_team_not_found" });
});

test("an unpublished team exposes no public poll detail", async () => {
  const response = await callPublishedTeam(false, "GET", `/api/v1/public/polls/${pollId}`);
  assert.equal(response.statusCode, 404, response.payload);
  assert.deepEqual(response.json(), { error: "public_team_not_found" });
});

test("an unpublished team does not accept ballots", async () => {
  const response = await callPublishedTeam(false, "POST", `/api/v1/public/polls/${pollId}/votes`, {
    candidateId,
  });
  assert.equal(response.statusCode, 404, response.payload);
  assert.deepEqual(response.json(), { error: "public_team_not_found" });
  // No voter cookie is minted for a request that cannot be honoured.
  assert.equal(response.headers["set-cookie"], undefined);
});

test("a published team passes the gate and the poll list stays reachable", async () => {
  const response = await callPublishedTeam(true, "GET", "/api/v1/public/polls");
  assert.equal(response.statusCode, 200, response.payload);
  assert.deepEqual(response.json(), []);
});

test("mixed option requests reach the freeze guard without letting an admin replace open options", async () => {
  const statements: string[] = [];
  const app = createApp({
    logger: false,
    pool: routingPool((sql) => {
      statements.push(sql);
      return /FROM polls WHERE id = \$1 FOR UPDATE/.test(sql)
        ? [{ status: "open", candidates_frozen_at: new Date() }]
        : [];
    }),
    verifyAdminToken: async () => ({ subject: "admin" }),
  });
  try {
    const replace = (payload: object) => app.inject({
      method: "PUT",
      url: `/api/v1/admin/polls/${pollId}/candidates`,
      payload,
      headers: { authorization: "Bearer admin" },
    });
    const invalid = await replace({ options: [{ playerId: candidateId, text: "Ambiguous" }] });
    assert.equal(invalid.statusCode, 400, invalid.payload);
    assert.equal(statements.length, 0);

    const frozen = await replace({ options: [{ playerId: candidateId }, { text: "Nessuno" }] });
    assert.equal(frozen.statusCode, 409, frozen.payload);
    assert.deepEqual(frozen.json(), { error: "poll_candidates_frozen" });
    assert.equal(statements.some((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
  } finally {
    await app.close();
  }
});
