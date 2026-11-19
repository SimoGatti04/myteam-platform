import assert from "node:assert/strict";
import { test } from "node:test";
import { DomainError } from "../../src/platform/errors.js";
import { assertAccessTokenClaims } from "../../src/platform/auth.js";

type VerifiedPayload = Parameters<typeof assertAccessTokenClaims>[0];

const isInvalidToken = (error: unknown): boolean =>
  error instanceof DomainError && error.statusCode === 401 && error.code === "invalid_access_token";

test("verified access-token payload must carry a usable subject", () => {
  assert.equal(assertAccessTokenClaims({ sub: "admin-subject", scope: "platform:admin" }), "admin-subject");

  const invalidPayloads: unknown[] = [{}, { sub: "" }, { sub: "   " }, { sub: 42 }];
  for (const payload of invalidPayloads) {
    assert.throws(() => assertAccessTokenClaims(payload as VerifiedPayload), isInvalidToken);
  }
});

test("OIDC ID token response claims are rejected as bearer credentials", () => {
  for (const claim of ["nonce", "at_hash"] as const) {
    assert.throws(
      () => assertAccessTokenClaims({ sub: "admin-subject", scope: "platform:admin", [claim]: "response-value" } as VerifiedPayload),
      isInvalidToken,
    );
  }
});
