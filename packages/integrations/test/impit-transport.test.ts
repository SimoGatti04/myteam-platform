import assert from "node:assert/strict";
import test from "node:test";
import { createImpitTransport } from "../src/acquire/impit-transport.js";

test("Impit adapter keeps the mobile API request GET-only and manual-redirected", async () => {
  let received: RequestInit | undefined;
  const adapter = createImpitTransport({
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      received = init;
      return new Response("{}", { status: 302 });
    },
  } as never);
  const controller = new AbortController();
  const adapted = await adapter("https://api.example.test/mobile", {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: controller.signal,
  });
  assert.equal(adapted.status, 302);
  assert.equal(received?.method, "GET");
  assert.equal(received?.redirect, "manual");
  assert.equal(received?.signal, controller.signal);
  await assert.rejects(adapter("https://api.example.test/mobile", {
    method: "POST" as "GET",
    headers: {},
    redirect: "manual",
    signal: controller.signal,
  }), /only permits GET/);
});
