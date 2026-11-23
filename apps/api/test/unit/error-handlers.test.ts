import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../../src/app.js";
import { DomainError } from "../../src/platform/errors.js";

test("createApp preserves shared HTTP error and not-found responses", async (t) => {
  const app = createApp({ logger: false });
  t.after(() => app.close());

  app.get("/__test/domain-error", async () => {
    throw new DomainError(409, "test_conflict");
  });
  app.get(
    "/__test/validation-error",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
      },
    },
    async () => ({ ok: true }),
  );
  app.get("/__test/unhandled-error", async () => {
    throw new Error("private test detail");
  });

  app.post(
    "/__test/body-too-large",
    { bodyLimit: 16 },
    async () => ({ ok: true }),
  );

  const domain = await app.inject({ method: "GET", url: "/__test/domain-error" });
  assert.equal(domain.statusCode, 409);
  assert.deepEqual(domain.json(), { error: "test_conflict" });

  const validation = await app.inject({ method: "GET", url: "/__test/validation-error" });
  assert.equal(validation.statusCode, 400);
  assert.deepEqual(validation.json(), { error: "request_validation_failed" });

  const unhandled = await app.inject({ method: "GET", url: "/__test/unhandled-error" });
  assert.equal(unhandled.statusCode, 500);
  assert.deepEqual(unhandled.json(), { error: "internal_error" });
  assert.equal(unhandled.body.includes("private test detail"), false);

  const tooLarge = await app.inject({
    method: "POST",
    url: "/__test/body-too-large",
    payload: { value: "x".repeat(100) },
  });
  assert.equal(tooLarge.statusCode, 413);
  assert.deepEqual(tooLarge.json(), { error: "payload_too_large" });
  assert.equal(tooLarge.body.includes("x".repeat(20)), false);

  const missing = await app.inject({ method: "GET", url: "/__test/missing" });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: "route_not_found" });
});
