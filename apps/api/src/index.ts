import { PlatformService } from "./platform/service.js";
import { createApp } from "./app.js";
import { loadConfig, loadOidcAdminConfig, loadTrustProxy } from "./config.js";
import { createDatabasePool } from "./persistence/pool.js";
import { createOidcAdminTokenVerifier } from "./platform/auth.js";
import { ProviderScheduler } from "./platform/providers/provider-scheduler.js";
import { createBootProviderRegistry } from "./platform/providers/boot-registry.js";
import { expireDueLiveSessions } from "./persistence/live-session-timeout-dispatcher.js";
import { purgeExpiredLiveTransferInvitations } from "./persistence/live-transfer-invitation-retention.js";

const config = loadConfig();
// Throws at boot on a trust-all or malformed value instead of trusting a header.
const trustProxy = loadTrustProxy(process.env.TRUST_PROXY);
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error("DATABASE_URL is required to start the API");
const pool = createDatabasePool(databaseUrl);
if (!pool) throw new Error("Unable to create PostgreSQL connection pool");

const oidcConfig = loadOidcAdminConfig();
const verifyAdminToken = oidcConfig ? await createOidcAdminTokenVerifier(oidcConfig) : undefined;
let providerService: import("./platform/providers/provider-service.js").ProviderService | undefined;
const app = createApp({
  pool,
  providerServiceCreated: (service) => { providerService = service; },
  csiIngestionEnabled: config.csiIngestionEnabled,
  csiHtmlNetworkEnabled: config.csiHtmlNetworkEnabled,
  csiMobileNetworkEnabled: config.csiMobileNetworkEnabled,
  ...(config.csiMobileCampaignPolicy === undefined ? {} : { csiMobileCampaignPolicy: config.csiMobileCampaignPolicy }),
  csiMobileCooldownSeconds: config.csiMobileCooldownSeconds,
  liveAcquireEnabled: config.liveAcquireEnabled,
  liveTransferInvitesEnabled: config.liveTransferInvitesEnabled,
  ...(config.liveTransferInviteHmacKey === undefined ? {} : { liveTransferInviteHmacKey: config.liveTransferInviteHmacKey }),
  providerNetworkEnabled: config.providerNetworkEnabled,
  providerRegistry: createBootProviderRegistry({
    pool,
    ...(config.csiMobileCampaignPolicy === undefined ? {} : { campaign: config.csiMobileCampaignPolicy }),
    cooldownSeconds: config.csiMobileCooldownSeconds,
  }),
  trustProxy,
  ...(verifyAdminToken ? { verifyAdminToken } : {}),
});
// Recover expired LIVE sessions before serving traffic after a process restart.
await expireDueLiveSessions(pool);
const liveTimeoutTimer = setInterval(() => {
  void expireDueLiveSessions(pool).catch((error: unknown) => app.log.error(error, "LIVE timeout sweep failed"));
}, 1000);
liveTimeoutTimer.unref();
let purgingTransferInvitations = false;
const purgeTransferInvitations = async () => {
  if (!config.liveTransferInvitesEnabled || purgingTransferInvitations) return;
  purgingTransferInvitations = true;
  try {
    await purgeExpiredLiveTransferInvitations(pool);
  } catch (error) {
    app.log.error(error, "LIVE transfer invitation retention failed");
  } finally {
    purgingTransferInvitations = false;
  }
};
await purgeTransferInvitations();
const transferInvitationRetentionTimer = setInterval(() => { void purgeTransferInvitations(); }, 60_000);
transferInvitationRetentionTimer.unref();
const pollService = new PlatformService(pool);
let processingPolls = false;
const pollTimer = setInterval(() => {
  if (processingPolls) return;
  processingPolls = true;
  void pollService.processScheduledPolls()
    .catch((error: unknown) => app.log.error(error, "Scheduled poll transition failed"))
    .finally(() => { processingPolls = false; });
}, 1000);
pollTimer.unref();
// Generic provider scheduling needs the global opt-in. CSI scheduling instead
// needs the exact server-side campaign explicitly marked for automatic sync.
const providerScheduler = (config.providerNetworkEnabled && config.csiMobileCampaignPolicy === undefined)
  || config.csiMobileCampaignPolicy?.automaticSync === true
  ? new ProviderScheduler(
      pool,
      {
        networkEnabled: config.providerNetworkEnabled,
        offlineProviderIds: new Set(),
        ...(config.csiMobileCampaignPolicy === undefined ? {} : { csiMobileCampaignPolicy: config.csiMobileCampaignPolicy }),
        csiMobileCooldownSeconds: config.csiMobileCooldownSeconds,
      },
      () => new Date(),
      async (runId) => {
        if (providerService) await providerService.executeSyncRun("provider-scheduler", runId);
      },
    )
  : null;
let providerTickRunning = false;
const providerTimer = setInterval(() => {
  if (!providerScheduler || providerTickRunning) return;
  providerTickRunning = true;
  void providerScheduler.runOnce()
    .catch((error: unknown) => app.log.error(error, "Provider scheduler tick failed"))
    .finally(() => { providerTickRunning = false; });
}, 15_000);
providerTimer.unref();
app.addHook("onClose", async () => {
  clearInterval(pollTimer);
  clearInterval(providerTimer);
  clearInterval(liveTimeoutTimer);
  clearInterval(transferInvitationRetentionTimer);
  await pool.end();
});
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
