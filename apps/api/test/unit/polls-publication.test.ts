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
