import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { loadTrustProxy } from "../../src/config.js";

const emptyResult = { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };

/** Minimal pool: every query returns nothing, so the vote path stops at 404. */
function emptyPool(): Pool {
  const client = { query: async () => emptyResult, release: () => undefined };
  return {
    query: async () => emptyResult,
    connect: async () => client,
  } as unknown as Pool;
}

const missingPoll = "11111111-1111-4111-8111-111111111111";

function vote(app: ReturnType<typeof createApp>, forwardedFor: string, forwardedProto: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/public/polls/${missingPoll}/votes`,
    headers: { "x-forwarded-for": forwardedFor, "x-forwarded-proto": forwardedProto },
    payload: { candidateId: missingPoll },
  });
}

test("TRUST_PROXY is unused when absent: nothing is trusted", () => {
  assert.equal(loadTrustProxy(undefined), false);
  assert.equal(loadTrustProxy(""), false);
  assert.equal(loadTrustProxy("   "), false);
});

test("TRUST_PROXY rejects every trust-all spelling", () => {
  for (const value of ["true", "TRUE", "*", "all", "0.0.0.0/0", "::/0"]) {
    assert.throws(() => loadTrustProxy(value), /TRUST_PROXY/, `must reject: ${value}`);
  }
});

test("TRUST_PROXY accepts explicit CIDRs, single IPs and a bounded hop count", () => {
  assert.deepEqual(loadTrustProxy("10.42.0.0/16"), ["10.42.0.0/16"]);
  assert.deepEqual(loadTrustProxy("10.42.0.0/16, 127.0.0.1/32"), ["10.42.0.0/16", "127.0.0.1/32"]);
  assert.deepEqual(loadTrustProxy("fd00::/8"), ["fd00::/8"]);
  const twoHops = loadTrustProxy("2");
  assert.equal(typeof twoHops, "function");
  assert.equal((twoHops as (address: string, hop: number) => boolean)("203.0.113.7", 1), true);
  assert.equal((twoHops as (address: string, hop: number) => boolean)("203.0.113.7", 2), false);
});

test("TRUST_PROXY rejects malformed or out-of-range entries", () => {
  assert.throws(() => loadTrustProxy("not-an-ip"), /not a valid IP or CIDR/);
  assert.throws(() => loadTrustProxy("10.42.0.0/33"), /invalid prefix length/);
  assert.throws(() => loadTrustProxy("fd00::/129"), /invalid prefix length/);
  assert.throws(() => loadTrustProxy("10.42.0.0/16/8"), /not a valid IP or CIDR/);
  assert.throws(() => loadTrustProxy("0"), /hop count/);
  assert.throws(() => loadTrustProxy("99"), /hop count/);
});

test("without a trusted proxy the client identity and TLS come from the socket", async () => {
  const app = createApp({ logger: false, pool: emptyPool() });
  try {
    const response = await vote(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 404, response.payload);
    const cookie = String(response.headers["set-cookie"]);
    assert.match(cookie, /^mp_voter=/);
    assert.ok(!/Secure/.test(cookie), "a plain-HTTP socket must not mark the cookie Secure");
  } finally {
    await app.close();
  }
});

test("an untrusted peer cannot spoof X-Forwarded headers", async () => {
  // The trusted hop is the cluster pod CIDR; the test peer is loopback.
  const app = createApp({ logger: false, pool: emptyPool(), trustProxy: ["10.42.0.0/16"] });
  try {
    const response = await vote(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 404, response.payload);
    assert.ok(
      !/Secure/.test(String(response.headers["set-cookie"])),
      "an untrusted peer must not be able to force HTTPS semantics",
    );
  } finally {
    await app.close();
  }
});

test("a trusted peer propagates client identity and HTTPS", async () => {
  const app = createApp({ logger: false, pool: emptyPool(), trustProxy: ["127.0.0.1/32"] });
  try {
    const response = await vote(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 404, response.payload);
    assert.match(String(response.headers["set-cookie"]), /; Secure/);
  } finally {
    await app.close();
  }
});

test("a trusted proxy keeps per-client rate limiting instead of one global bucket", async () => {
  const trusted = createApp({ logger: false, pool: emptyPool(), trustProxy: ["127.0.0.1/32"] });
  try {
    const statuses: number[] = [];
    for (let index = 1; index <= 21; index += 1) {
      const response = await vote(trusted, `203.0.113.${index}`, "https");
      statuses.push(response.statusCode);
    }
    assert.ok(
      !statuses.includes(429),
      "distinct clients behind a trusted proxy must not share one rate-limit bucket",
    );
    assert.ok(statuses.every((status) => status === 404), statuses.join(","));
  } finally {
    await trusted.close();
  }
});

test("without a trusted proxy every client collapses into the proxy bucket", async () => {
  const untrusted = createApp({ logger: false, pool: emptyPool() });
  try {
    const statuses: number[] = [];
    for (let index = 1; index <= 21; index += 1) {
      const response = await vote(untrusted, `203.0.113.${index}`, "https");
      statuses.push(response.statusCode);
    }
    assert.equal(statuses.filter((status) => status === 429).length, 1, statuses.join(","));
    assert.equal(statuses.at(-1), 429);
  } finally {
    await untrusted.close();
  }
});
