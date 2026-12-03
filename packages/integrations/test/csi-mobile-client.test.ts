/** Offline tests for the mobile JSON transport. No network: fetch is injected. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MobileCsiClient,
  buildMobileResultUrl,
  buildMobileSnapshot,
  parseMobileMatchdays,
  type MobileFetchLike,
  type MobileGroupScope,
} from "../src/csi/mobile/index.js";
import { isIntegrationError } from "../src/errors.js";

const scope: MobileGroupScope = {
  gruppo: "g-1",
  campionato: "c-1",
  girone: "f",
  comitato: "com-1",
};
const options = { appVersion: "1.0" };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function recordingFetch(handler: (url: string, init: { headers: Record<string, string> }) => Promise<Response>) {
  const calls: Array<{ url: string; init: { headers: Record<string, string>; method: string; redirect: string } }> = [];
  const fetchImpl: MobileFetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return isIntegrationError(error) ? error.code : "not-integration-error";
  }
  return "resolved";
};

test("builds the exact observed query with no personal identifier and rejects missing scope", () => {
  const url = buildMobileResultUrl("incontro_list", scope, { ...options, segreteria: "s-1" });
  assert.equal(url.origin + url.pathname, "https://ws.mycsi.it/risultati.php");
  const names = [...url.searchParams.keys()];
  assert.deepEqual(names, [
    "action",
    "AppVersion",
    "CODGRUPPO",
    "CODICE_CAMPIONATO",
    "GIRONE",
    "TACSICodiceComitato",
    "CODICE_SEGRETERIA",
  ]);
  assert.equal(url.searchParams.get("action"), "incontro_list");
  assert.equal([...url.searchParams.keys()].some((name) => /fisc|user|cookie|token|session/i.test(name)), false);
  assert.throws(() => buildMobileResultUrl("squadra", scope, options), isIntegrationError);
  assert.throws(() => buildMobileResultUrl("filtri_list", { ...scope, gruppo: "" }, options), isIntegrationError);
});

test("200 JSON is returned with provenance, path only, and an anonymous request", async () => {
  const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({ classifica_list: [], login_error: 0 }));
  const client = new MobileCsiClient({ fetchImpl });
  const result = await client.get("classifica", scope, options);
  assert.equal(result.sourceSurface, "mobile-api");
  assert.equal(result.operation, "classifica");
  assert.equal(result.requestPath, "/risultati.php");
  assert.equal(calls.length, 1);
  const sent = calls[0]!;
  assert.equal(sent.init.method, "GET");
  assert.equal(sent.init.redirect, "manual");
  assert.deepEqual(Object.keys(sent.init.headers), ["accept"]);
  assert.equal(sent.url.includes("ws.mycsi.it/risultati.php"), true);
  assert.equal(/cookie|authorization|fisc/i.test(sent.url), false);
});

test("a redirect is refused without following and without a second attempt", async () => {
  const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({}, 302, { location: "https://ws.mycsi.it/elsewhere" }));
  const client = new MobileCsiClient({ fetchImpl });
  assert.equal(await code(client.get("classifica", scope, options)), "too_many_redirects");
  assert.equal(client.stopReason()?.reason, "unexpected_redirect");
  assert.equal(await code(client.get("classifica", scope, options)), "campaign_stopped");
  assert.equal(calls.length, 1);
});

test("403 stops the client for good and never retries", async () => {
  const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({}, 403));
  const client = new MobileCsiClient({ fetchImpl, maxRequests: 3 });
  assert.equal(await code(client.get("classifica", scope, options)), "http_error");
  assert.equal(client.stopReason()?.reason, "http_status");
  assert.equal(await code(client.get("classifica", scope, options)), "campaign_stopped");
  assert.equal(calls.length, 1);
});

test("429 and Retry-After stop the campaign", async () => {
  for (const response of [jsonResponse({}, 429), jsonResponse({}, 200, { "retry-after": "60" })]) {
    const { calls, fetchImpl } = recordingFetch(async () => response);
    const client = new MobileCsiClient({ fetchImpl });
    assert.equal(await code(client.get("classifica", scope, options)), "rate_limited");
    assert.equal(client.stopReason()?.reason, "retry_after");
    assert.equal(calls.length, 1);
  }
});

test("5xx stops as a transport restriction", async () => {
  const { fetchImpl } = recordingFetch(async () => jsonResponse({}, 503));
  const client = new MobileCsiClient({ fetchImpl });
  assert.equal(await code(client.get("classifica", scope, options)), "http_error");
  assert.equal(client.stopReason()?.reason, "transport_error");
});

test("non-JSON content type and oversized bodies are rejected", async () => {
  const html = recordingFetch(async () => new Response("<html>blocked</html>", { status: 200, headers: { "content-type": "text/html" } }));
  const htmlClient = new MobileCsiClient({ fetchImpl: html.fetchImpl });
  assert.equal(await code(htmlClient.get("classifica", scope, options)), "unsupported_content_type");
  assert.equal(htmlClient.stopReason()?.reason, "unexpected_content");

  const big = recordingFetch(async () => jsonResponse({ big: "x".repeat(2048) }));
  const bigClient = new MobileCsiClient({ fetchImpl: big.fetchImpl, limits: { maxBytes: 256 } });
  assert.equal(await code(bigClient.get("classifica", scope, options)), "response_too_large");
});

test("timeouts and transport failures stop the campaign", async () => {
  const abortError = new DOMException("aborted", "AbortError");
  const timeout = recordingFetch(async () => {
    throw abortError;
  });
  const timeoutClient = new MobileCsiClient({ fetchImpl: timeout.fetchImpl, limits: { timeoutMs: 5 } });
  assert.equal(await code(timeoutClient.get("classifica", scope, options)), "timeout");
  assert.equal(timeoutClient.stopReason()?.reason, "transport_error");

  const failing = recordingFetch(async () => {
    throw new Error("connection reset");
  });
  const failingClient = new MobileCsiClient({ fetchImpl: failing.fetchImpl });
  assert.equal(await code(failingClient.get("classifica", scope, options)), "http_error");
  assert.equal(failingClient.stopReason()?.reason, "transport_error");
});

test("a non-zero login_error is an application refusal, not empty data", async () => {
  const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({ login_error: 1 }));
  const client = new MobileCsiClient({ fetchImpl });
  assert.equal(await code(client.get("classifica", scope, options)), "http_error");
  assert.equal(client.stopReason()?.reason, "application_error");
  assert.equal(calls.length, 1);
});

test("the attempt budget is hard and checked before the wire", async () => {
  const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({ login_error: 0 }));
  const client = new MobileCsiClient({ fetchImpl, maxRequests: 1 });
  assert.equal((await client.get("classifica", scope, options)).status, 200);
  assert.equal(await code(client.get("classifica", scope, options)), "campaign_stopped");
  assert.equal(calls.length, 1);
});

test("E02 matchdays parse into provenance-tagged snapshot without rank or officiality", async () => {
  const payload = {
    login_error: 0,
    giornate_list: {
      "1": {
        DATA_CALENDARIO: "day-1",
        INCONTRO_AR: "round-1",
        incontri_list: [
          {
            INCONTRO: "m-1",
            SQUADRA1: "t-1",
            SQUADRA1_NOME: "Home",
            SQUADRA2: "t-2",
            SQUADRA2_NOME: "Away",
            DATA_CALENDARIO: "date-1",
            ORA_EFFETTIVA: "18:00",
          },
        ],
      },
      "2": { DATA_CALENDARIO: "day-2", incontri_list: [] },
    },
  };
  const parsed = parseMobileMatchdays(payload);
  assert.ok(parsed.data);
  assert.deepEqual(parsed.data.map((entry) => entry.matchdayKey), ["1", "2"]);
  const snapshot = buildMobileSnapshot({ scope, fetchedAt: "2026-11-19T00:00:00.000Z", matchdays: parsed.data });
  assert.equal(snapshot.sourceSurface, "mobile-api");
  assert.equal(snapshot.officiality, "unknown");
  assert.equal("rank" in snapshot, false);
  assert.equal(snapshot.standings.length, 0);
});

test("E02 malformed rows stay isolated and duplicated match codes are deduplicated", () => {
  assert.equal(parseMobileMatchdays({}).data, null);
  assert.equal(parseMobileMatchdays({ giornate_list: [] }).data, null);
  const badEntry = parseMobileMatchdays({ giornate_list: { "1": { incontri_list: "nope" } } });
  assert.ok(badEntry.data);
  assert.equal(badEntry.data[0]?.matches.state, "invalid");
  assert.ok(badEntry.diagnostics.some((item) => item.severity === "error"));
  const duplicate = parseMobileMatchdays({
    giornate_list: {
      "1": { incontri_list: [{ INCONTRO: "same", SQUADRA1: "a", SQUADRA2: "b" }] },
      "2": { incontri_list: [{ INCONTRO: "same", SQUADRA1: "a", SQUADRA2: "b" }] },
    },
  });
  assert.ok(duplicate.data);
  assert.deepEqual(duplicate.data.map((entry) => entry.matches.state === "present" ? entry.matches.value.length : null), [1, 0]);
  assert.ok(duplicate.diagnostics.some((item) => item.code === "mobile_duplicate_match_code"));
  const empty = parseMobileMatchdays({ giornate_list: {} });
  assert.deepEqual(empty.data, []);
  assert.ok(empty.diagnostics.some((item) => item.code === "mobile_matchdays_empty"));
});
