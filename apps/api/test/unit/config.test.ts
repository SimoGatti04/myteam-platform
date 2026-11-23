import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS, MIN_CSI_MOBILE_COOLDOWN_SECONDS, loadConfig, loadOidcAdminConfig } from "../../src/config.js";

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

test("CSI network transports stay off by default and the admin plane is separate", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.csiIngestionEnabled, false);
  assert.equal(defaults.csiHtmlNetworkEnabled, false, "web-html stays on HOLD until explicitly authorised");
  assert.equal(defaults.csiMobileNetworkEnabled, false);
  assert.equal(defaults.csiMobileCooldownSeconds, DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS);
  assert.equal(defaults.csiMobileCampaignPolicy, undefined);

  const enabled = loadConfig({
    CSI_INGESTION_ENABLED: "true",
    CSI_HTML_NETWORK_ENABLED: "true",
    CSI_MOBILE_NETWORK_ENABLED: "true",
    CSI_MOBILE_COOLDOWN_SECONDS: "45",
  });
  assert.equal(enabled.csiIngestionEnabled, true);
  assert.equal(enabled.csiHtmlNetworkEnabled, true);
  assert.equal(enabled.csiMobileNetworkEnabled, true);
  assert.equal(enabled.csiMobileCooldownSeconds, 45);
});

test("the global mobile gap defaults to 45 s and never drops below 30 s from env", () => {
  assert.equal(DEFAULT_CSI_MOBILE_COOLDOWN_SECONDS, 45);
  assert.equal(MIN_CSI_MOBILE_COOLDOWN_SECONDS, 30);
  assert.equal(loadConfig({ CSI_MOBILE_COOLDOWN_SECONDS: "" }).csiMobileCooldownSeconds, 45);
  for (const accepted of ["30", "45", "60", "86400"]) {
    assert.equal(loadConfig({ CSI_MOBILE_COOLDOWN_SECONDS: accepted }).csiMobileCooldownSeconds, Number(accepted));
  }
  // The fixed budget is gone, but the protections are not: 0 and 29 s must
  // fail at boot. Only AppOptions may inject 0, and only for test stubs.
  for (const bad of ["-1", "0", "29", "1.5", "abc", "90000"]) {
    assert.throws(() => loadConfig({ CSI_MOBILE_COOLDOWN_SECONDS: bad }), /CSI_MOBILE_COOLDOWN_SECONDS/);
  }
});


test("CSI mobile campaign config is server-only and invalid values remain HOLD", () => {
  const policy = { enabled: true, campaignId: "b1-test", scope: { committeeCode: "MI", sportCode: "F5", competitionCode: "L1", groupCode: "G1" }, operations: ["discover"], expiresAt: "2030-11-24T12:00:00.000Z", maxAttempts: 8, automaticSync: false };
  assert.deepEqual(loadConfig({ CSI_MOBILE_CAMPAIGN_POLICY: JSON.stringify(policy) }).csiMobileCampaignPolicy, policy);
  assert.equal(loadConfig({ CSI_MOBILE_CAMPAIGN_POLICY: "invalid" }).csiMobileCampaignPolicy, undefined);
  assert.equal(loadConfig({ CSI_MOBILE_CAMPAIGN_POLICY: JSON.stringify({ ...policy, enabled: false }) }).csiMobileCampaignPolicy, undefined);
});

test("LIVE transfer invitation secret is required only when enabled and stays server-side", () => {
  const disabled = loadConfig({ LIVE_TRANSFER_INVITE_HMAC_KEY: "not-a-key" });
  assert.equal(disabled.liveTransferInvitesEnabled, false);
  assert.equal(disabled.liveTransferInviteHmacKey, undefined);

  const key = "0123456789abcdef".repeat(4);
  const enabled = loadConfig({
    LIVE_TRANSFER_INVITES_ENABLED: "true",
    LIVE_TRANSFER_INVITE_HMAC_KEY: key.toUpperCase(),
  });
  assert.equal(enabled.liveTransferInvitesEnabled, true);
  assert.equal(enabled.liveTransferInviteHmacKey, key);

  for (const invalid of [undefined, "", "f".repeat(63), "g".repeat(64)]) {
    assert.throws(() => loadConfig({
      LIVE_TRANSFER_INVITES_ENABLED: "true",
      ...(invalid === undefined ? {} : { LIVE_TRANSFER_INVITE_HMAC_KEY: invalid }),
    }), /LIVE_TRANSFER_INVITE_HMAC_KEY/);
  }
});
