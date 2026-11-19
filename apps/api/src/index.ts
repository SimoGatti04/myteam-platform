import { createApp } from "./app.js";
import { loadConfig, loadOidcAdminConfig, loadTrustProxy } from "./config.js";
import { createDatabasePool } from "./persistence/pool.js";
import { createOidcAdminTokenVerifier } from "./platform/auth.js";

const config = loadConfig();
// Throws at boot on a trust-all or malformed value instead of trusting a header.
const trustProxy = loadTrustProxy(process.env.TRUST_PROXY);
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error("DATABASE_URL is required to start the API");
const pool = createDatabasePool(databaseUrl);
if (!pool) throw new Error("Unable to create PostgreSQL connection pool");

const oidcConfig = loadOidcAdminConfig();
const verifyAdminToken = oidcConfig ? await createOidcAdminTokenVerifier(oidcConfig) : undefined;
const app = createApp({
  pool,
  csiIngestionEnabled: config.csiIngestionEnabled,
  csiHtmlNetworkEnabled: config.csiHtmlNetworkEnabled,
  csiMobileNetworkEnabled: config.csiMobileNetworkEnabled,
  csiMobileCooldownSeconds: config.csiMobileCooldownSeconds,
  liveAcquireEnabled: config.liveAcquireEnabled,
  trustProxy,
  ...(verifyAdminToken ? { verifyAdminToken } : {}),
});
app.addHook("onClose", async () => pool.end());
if (trustProxy === false) {
  app.log.warn("TRUST_PROXY is not configured; X-Forwarded-* headers are ignored");
}
if (!oidcConfig) {
  app.log.warn("OIDC admin auth is not configured; admin requests will return 503");
}

try {
  await app.listen(config);
} catch (error) {
  app.log.error(error, "Unable to start API server");
  await app.close();
  process.exitCode = 1;
}
