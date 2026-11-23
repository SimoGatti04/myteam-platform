import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { loadTrustProxy } from "../../src/config.js";

const OPEN_POLL = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "generic",
  title: "Sondaggio proxy",
  description: null,
  status: "open",
  vote_mode: "anonymous",
  voter_cookie_key: Buffer.alloc(32, 1),
  match_id: null,
  period_start: null,
  period_end: null,
  opens_at: "2026-11-01T00:00:00.000Z",
  closes_at: null,
  candidates_frozen_at: "2026-11-01T00:00:00.000Z",
  closed_at: null,
  announced_at: null,
  cover_image_url: null,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-01T00:00:00.000Z",
};

/**
 * Fake pool for the detail and ballot requests used to exercise proxy settings.
 */
function votingPool(): Pool {
  const route = (sql: string): unknown[] => {
    if (/FROM team_profile WHERE id = 1 AND published_at IS NOT NULL/.test(sql)) return [{ "?column?": 1 }];
    if (/FROM polls WHERE id = \$1/.test(sql)) return [OPEN_POLL];
    if (/FROM poll_candidates WHERE id = \$1 AND poll_id = \$2/.test(sql)) return [{ "?column?": 1 }];
    return [];
  };
  const query = async (sql: string) => {
    const rows = route(sql);
    return { command: "SELECT", rowCount: sql.includes("INSERT INTO poll_votes") ? 1 : rows.length, oid: 0, fields: [], rows };
  };
  const client = { query, release: () => undefined };
  return { query, connect: async () => client } as unknown as Pool;
}

const missingPoll = "11111111-1111-4111-8111-111111111111";

function pollDetail(app: ReturnType<typeof createApp>, forwardedFor: string, forwardedProto: string) {
  return app.inject({
    method: "GET",
    url: `/api/v1/public/polls/${missingPoll}`,
    headers: { "x-forwarded-for": forwardedFor, "x-forwarded-proto": forwardedProto },
  });
}

async function vote(app: ReturnType<typeof createApp>, forwardedFor: string, forwardedProto: string) {
  const detail = await pollDetail(app, forwardedFor, forwardedProto);
  const cookie = String(detail.headers["set-cookie"]).split(";")[0]!;
  return app.inject({
    method: "POST",
    url: `/api/v1/public/polls/${missingPoll}/votes`,
    headers: { "x-forwarded-for": forwardedFor, "x-forwarded-proto": forwardedProto, cookie },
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
  const app = createApp({ logger: false, pool: votingPool() });
  try {
    const response = await pollDetail(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 200, response.payload);
    const cookie = String(response.headers["set-cookie"]);
    assert.match(cookie, /^mp_voter_11111111-1111-4111-8111-111111111111=/);
    assert.ok(!/Secure/.test(cookie), "a plain-HTTP socket must not mark the cookie Secure");
  } finally {
    await app.close();
  }
});

test("an untrusted peer cannot spoof X-Forwarded headers", async () => {
  // The trusted hop is the cluster pod CIDR; the test peer is loopback.
  const app = createApp({ logger: false, pool: votingPool(), trustProxy: ["10.42.0.0/16"] });
  try {
    const response = await pollDetail(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 200, response.payload);
    assert.ok(
      !/Secure/.test(String(response.headers["set-cookie"])),
      "an untrusted peer must not be able to force HTTPS semantics",
    );
  } finally {
    await app.close();
  }
});

test("a trusted peer propagates client identity and HTTPS", async () => {
  const app = createApp({ logger: false, pool: votingPool(), trustProxy: ["127.0.0.1/32"] });
  try {
    const response = await pollDetail(app, "203.0.113.7", "https");
    assert.equal(response.statusCode, 200, response.payload);
    assert.match(String(response.headers["set-cookie"]), /; Secure/);
  } finally {
    await app.close();
  }
});

test("voting requires the unchanged cookie previously issued for that poll", async () => {
  const app = createApp({ logger: false, pool: votingPool() });
  try {
    const detail = await pollDetail(app, "203.0.113.7", "https");
    const cookie = String(detail.headers["set-cookie"]).split(";")[0]!;
    assert.equal(detail.headers["cache-control"], "private, no-store");
    const submit = (browserCookie?: string) => app.inject({
      method: "POST",
      url: `/api/v1/public/polls/${missingPoll}/votes`,
      ...(browserCookie === undefined ? {} : { headers: { cookie: browserCookie } }),
      payload: { candidateId: missingPoll },
    });
    const modifiedCookie = cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0");
    for (const invalid of [undefined, modifiedCookie, `mp_voter=${missingPoll}`]) {
      const response = await submit(invalid);
      assert.equal(response.statusCode, 400, response.payload);
      assert.deepEqual(response.json(), { error: "poll_voter_cookie_required" });
      assert.equal(response.headers["set-cookie"], undefined);
    }
    const accepted = await submit(cookie);
    assert.equal(accepted.statusCode, 200, accepted.payload);
    assert.equal(accepted.headers["set-cookie"], undefined);
  } finally {
    await app.close();
  }
});

test("a trusted proxy keeps per-client rate limiting instead of one global bucket", async () => {
  const trusted = createApp({ logger: false, pool: votingPool(), trustProxy: ["127.0.0.1/32"] });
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
    assert.ok(statuses.every((status) => status === 200), statuses.join(","));
  } finally {
    await trusted.close();
  }
});

test("without a trusted proxy every client collapses into the proxy bucket", async () => {
  const untrusted = createApp({ logger: false, pool: votingPool() });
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
