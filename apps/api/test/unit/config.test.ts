import assert from "node:assert/strict";
import { test } from "node:test";
import { loadOidcAdminConfig } from "../../src/config.js";

test("OIDC configuration is optional locally but partial configuration fails", () => {
  assert.equal(loadOidcAdminConfig({}), undefined);
  assert.throws(
    () => loadOidcAdminConfig({ OIDC_ISSUER: "https://id.example.test/oidc" }),
    /must be configured together/,
  );
});

test("OIDC configuration requires clean HTTPS URLs and defaults the admin scope", () => {
  assert.throws(
    () => loadOidcAdminConfig({ OIDC_ISSUER: "http://id.example.test/oidc", OIDC_AUDIENCE: "api" }),
    /clean HTTPS URLs/,
  );
  assert.throws(
    () => loadOidcAdminConfig({
      OIDC_ISSUER: "https://id.example.test/oidc",
      OIDC_AUDIENCE: "api",
      OIDC_JWKS_URL: "http://id.example.test/oidc/jwks",
    }),
    /clean HTTPS URLs/,
  );
  assert.deepEqual(
    loadOidcAdminConfig({ OIDC_ISSUER: "https://id.example.test/oidc", OIDC_AUDIENCE: "api" }),
    {
      issuer: "https://id.example.test/oidc",
      audience: "api",
      requiredScope: "platform:admin",
    },
  );
});

test("legacy LOGTO names remain compatible with generic OIDC names", () => {
  assert.deepEqual(
    loadOidcAdminConfig({
      LOGTO_ISSUER: "https://id.example.test/oidc",
      LOGTO_AUDIENCE: "api",
      LOGTO_JWKS_URL: "https://id.example.test/oidc/jwks",
      LOGTO_ADMIN_SCOPE: "custom:admin",
    }),
    {
      issuer: "https://id.example.test/oidc",
      audience: "api",
      requiredScope: "custom:admin",
      jwksUrl: "https://id.example.test/oidc/jwks",
    },
  );
  assert.deepEqual(
    loadOidcAdminConfig({
      OIDC_ISSUER: "https://generic.example.test/oidc",
      LOGTO_AUDIENCE: "generic-api",
      OIDC_ADMIN_SCOPE: "generic:admin",
    }),
    {
      issuer: "https://generic.example.test/oidc",
      audience: "generic-api",
      requiredScope: "generic:admin",
    },
  );
});

test("conflicting generic and legacy OIDC values fail closed", () => {
  assert.throws(
    () => loadOidcAdminConfig({
      OIDC_ISSUER: "https://generic.example.test/oidc",
      LOGTO_ISSUER: "https://legacy.example.test/oidc",
      OIDC_AUDIENCE: "api",
    }),
    /must not conflict/,
  );
  assert.throws(
    () => loadOidcAdminConfig({
      OIDC_ISSUER: "https://id.example.test/oidc",
      OIDC_AUDIENCE: "api",
      OIDC_ADMIN_SCOPE: "generic:admin",
      LOGTO_ADMIN_SCOPE: "legacy:admin",
    }),
    /must not conflict/,
  );
});
