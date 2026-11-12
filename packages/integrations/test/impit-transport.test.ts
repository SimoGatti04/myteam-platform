import assert from "node:assert/strict";
import test from "node:test";
import { csiImpit, createCsiDocumentClient, createImpitTransport } from "../src/acquire/impit-transport.js";
import type { FetchLike } from "../src/acquire/client.js";
import { isIntegrationError } from "../src/errors.js";

const GROUP_URL = "https://live.centrosportivoitaliano.it/26/Calcio-a-5/Lombardia/Bergamo/C203/?j=opaque";
const publicDns = async () => ["93.184.216.34"];
const limits = { timeoutMs: 30, maxBytes: 64, maxRedirects: 2, requestsPerMinute: 120, cacheTtlMs: 10_000 };
const response = (status: number, body = "ok", headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });

function stubDefaultImpit(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const previous = Object.getOwnPropertyDescriptor(csiImpit, "fetch");
  Object.defineProperty(csiImpit, "fetch", {
    configurable: true,
    value: (url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {}),
  });
  return () => {
    if (previous === undefined) Reflect.deleteProperty(csiImpit, "fetch");
    else Object.defineProperty(csiImpit, "fetch", previous);
  };
}

test("default CSI document client sends a guarded HTML request through the shared Impit instance", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const restore = stubDefaultImpit(async (url, init) => {
    calls.push({ url, init });
    return response(200, "<html>CSI</html>");
  });
  try {
    const client = createCsiDocumentClient({ limits, resolveHost: publicDns });
    const result = await client.acquire(GROUP_URL);
    assert.equal(result.status, 200);
    assert.match(result.body, /CSI/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init.method, "GET");
    assert.equal(calls[0]?.init.redirect, "manual");
    assert.ok(calls[0]?.init.signal instanceof AbortSignal);
    assert.deepEqual(calls[0]?.init.headers, { accept: "text/html, application/xhtml+xml, text/plain", "accept-language": "it-IT,it;q=0.9" });
  } finally {
    restore();
  }
});

test("Impit manual redirects remain under the existing per-hop policy", async () => {
  const calls: string[] = [];
  const restore = stubDefaultImpit(async (url) => {
    calls.push(url);
    return calls.length === 1
      ? response(302, "", { location: "/26/Calcio-a-5/Lombardia/Bergamo/C204/" })
      : response(200, "<html>redirect target</html>");
  });
  try {
    const client = createCsiDocumentClient({ limits, resolveHost: publicDns });
    assert.match((await client.acquire(GROUP_URL)).body, /redirect target/);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((url) => new URL(url).hostname === "live.centrosportivoitaliano.it"));
  } finally {
    restore();
  }

  const hostileCalls: string[] = [];
  const restoreHostile = stubDefaultImpit(async (url) => {
    hostileCalls.push(url);
    return response(302, "", { location: "https://127.0.0.1/private" });
  });
  try {
    await assert.rejects(createCsiDocumentClient({ limits, resolveHost: publicDns }).acquire(GROUP_URL),
      (error: unknown) => isIntegrationError(error) && ["blocked_host", "blocked_address"].includes(error.code));
    assert.equal(hostileCalls.length, 1);
  } finally {
    restoreHostile();
  }
});

test("CSI 403 is not retried and declared oversized bodies are rejected", async () => {
  let calls = 0;
  const restore = stubDefaultImpit(async () => {
    calls += 1;
    return response(403, "blocked");
  });
  try {
    await assert.rejects(createCsiDocumentClient({ limits, resolveHost: publicDns }).acquire(GROUP_URL),
      (error: unknown) => isIntegrationError(error) && error.details?.status === 403);
    assert.equal(calls, 1);
  } finally {
    restore();
  }

  const tooLarge = createCsiDocumentClient({
    limits: { ...limits, maxBytes: 4 },
    resolveHost: publicDns,
    fetchImpl: async () => response(200, "large", { "content-length": "5" }) as unknown as Awaited<ReturnType<FetchLike>>,
  });
  await assert.rejects(tooLarge.acquire(GROUP_URL), (error: unknown) => isIntegrationError(error) && error.code === "response_too_large");
});

test("CSI timeout aborts the Impit request; concurrent requests collapse and cache", async () => {
  let calls = 0;
  const restore = stubDefaultImpit(async (_url, init) => {
    calls += 1;
    await new Promise<void>((resolve) => setTimeout(resolve, 4));
    assert.equal(init.signal?.aborted, false);
    return response(200, "shared");
  });
  try {
    const client = createCsiDocumentClient({ limits, resolveHost: publicDns });
    const [a, b] = await Promise.all([client.acquire(GROUP_URL), client.acquire(GROUP_URL)]);
    assert.equal(a.body, "shared");
    assert.equal(b.body, "shared");
    assert.equal(calls, 1);
    assert.equal((await client.acquire(GROUP_URL)).fromCache, true);
  } finally {
    restore();
  }

  let aborted = false;
  const restoreAbort = stubDefaultImpit((_url, init) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
  }));
  try {
    await assert.rejects(createCsiDocumentClient({ limits: { ...limits, timeoutMs: 10 }, resolveHost: publicDns }).acquire(GROUP_URL),
      (error: unknown) => isIntegrationError(error) && error.code === "timeout");
    assert.equal(aborted, true);
  } finally {
    restoreAbort();
  }
});

test("explicit fetchImpl remains available and Impit adapter preserves manual/signal options", async () => {
  let explicitCalls = 0;
  const client = createCsiDocumentClient({
    limits,
    resolveHost: publicDns,
    fetchImpl: async () => { explicitCalls += 1; return response(200, "injected") as unknown as Awaited<ReturnType<FetchLike>>; },
  });
  assert.equal((await client.acquire(GROUP_URL)).body, "injected");
  assert.equal(explicitCalls, 1);

  let received: RequestInit | undefined;
  const adapter = createImpitTransport({
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      received = init;
      return response(302, "");
    },
  } as never);
  const controller = new AbortController();
  const adapted = await adapter(GROUP_URL, { method: "GET", headers: { accept: "text/html" }, redirect: "manual", signal: controller.signal });
  assert.equal(adapted.status, 302);
  assert.equal(received?.redirect, "manual");
  assert.equal(received?.signal, controller.signal);
  await assert.rejects(adapter(GROUP_URL, {
    method: "POST", headers: {}, redirect: "manual", signal: controller.signal,
  }), /only permits GET/);
});
