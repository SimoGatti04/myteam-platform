import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Pool } from "pg";
import type { DocumentClient, MobileCsiClient } from "@myteam/integrations";
import { registerHttpErrorHandlers } from "./http/error-handlers.js";
import { registerStatusRoutes } from "./http/status-routes.js";
import type { LiveSessionOwnershipPort } from "./application/live-session-ownership-service.js";
import type { OfflineCommandCustodyPort } from "./persistence/offline-command-postgres.js";
import { PostgresOfflineCommandCustodyPort } from "./persistence/offline-command-postgres.js";
import { PostgresLiveSessionOwnershipPort } from "./persistence/live-session-ownership-postgres.js";
import { PostgresLiveSessionLifecyclePort } from "./persistence/live-session-lifecycle-postgres.js";
import type { AdminTokenVerifier } from "./platform/auth.js";
import { registerLiveCommandRoutes } from "./platform/live-command-routes.js";
import { registerLiveSessionRoutes } from "./platform/live-session-routes.js";
import { registerLiveTimeoutPolicyRoutes } from "./platform/live-timeout-policy-routes.js";
import { registerLiveTransferInvitationRoutes } from "./platform/live-transfer-invitation-routes.js";
import { registerOfflineCommandRoutes } from "./platform/offline-command-routes.js";
import { registerRecognitionRoutes } from "./platform/recognitions.js";
import { registerVisibilityRoutes } from "./platform/visibility-routes.js";
import { registerLineupsRoutes } from "./platform/lineups-routes.js";
import { PostgresMediaPhotoService } from "./platform/media-photos.js";
import { registerMediaPhotoRoutes } from "./platform/media-photo-routes.js";
import { registerCsiIngestionRoutes } from "./platform/csi-ingestion.js";
import { registerPlatformRoutes } from "./platform/routes.js";
import { registerPublicStatsRoutes } from "./platform/stats-routes.js";
import { registerStandingsRoutes } from "./platform/standings-routes.js";
import { registerProviderRoutes } from "./platform/providers/provider-routes.js";
import type { ProviderService } from "./platform/providers/provider-service.js";
import type { ProviderRegistryPort } from "./platform/providers/provider-service.js";
import type { CsiMobileCampaignPolicy } from "./platform/csi-mobile-campaign.js";

export interface AppOptions {
  logger?: boolean;
  pool?: Pool;
  readinessTimeoutMs?: number;
  csiIngestionEnabled?: boolean;
  /** `web-html` network transport; blocked by default (live website stays on HOLD). */
  csiHtmlNetworkEnabled?: boolean;
  /** `mobile-api` network transport; off by default. */
  csiMobileNetworkEnabled?: boolean;
  /** Server-only authorization for one scoped CSI mobile campaign. */
  csiMobileCampaignPolicy?: CsiMobileCampaignPolicy;
  /** Prudent cooldown between `mobile-api` attempts on one binding. */
  csiMobileCooldownSeconds?: number;
  /** Server-side acquisition dependency; never supplied by an HTTP request. */
  csiDocumentClient?: DocumentClient;
  /** Server-side `mobile-api` acquisition dependency; never supplied by an HTTP request. */
  csiMobileClient?: MobileCsiClient;
  verifyAdminToken?: AdminTokenVerifier;
  /**
   * Server-side LIVE ownership persistence; defaults to the PostgreSQL adapter
   * over `pool`. Never supplied by an HTTP request.
   */
  liveSessionOwnership?: LiveSessionOwnershipPort;
  /** D4/W9: LIVE acquisition is opt-in; disabled returns 503 from `/acquire`. */
  liveAcquireEnabled?: boolean;
  liveTransferInvitesEnabled?: boolean;
  liveTransferInviteHmacKey?: string;
  /**
   * A4: static provider registry composed at boot. Under HOLD it stays empty
   * unless tests register an explicit offline stub.
   */
  providerRegistry?: ProviderRegistryPort;
  providerServiceCreated?: (service: ProviderService) => void;
  /** A4: network acquisitions are off unless the deployment enables them. */
  providerNetworkEnabled?: boolean;
  /** A4: synthetic provider IDs backed by offline stubs (tests only). */
  providerOfflineProviderIds?: readonly string[];
  /**
   * Server-side offline reconciliation custody; defaults to the PostgreSQL
   * adapter over `pool`. Never supplied by an HTTP request.
   */
  offlineCommandCustody?: OfflineCommandCustodyPort;
  /** Server-side event writer used by offline reconciliation; tests inject a fake. */
  offlineCommandPlatform?: Pick<import("./platform/service.js").PlatformService, "createMatchEvent">;
  /**
   * Trusted reverse-proxy hops. Left undefined nothing is trusted, which is the
   * safe default: `X-Forwarded-For`/`X-Forwarded-Proto` are ignored and
   * `request.ip` stays the socket peer.
   */
  trustProxy?: FastifyServerOptions["trustProxy"];
}

export function createApp(options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger === false ? false : {
      redact: {
        paths: ["req.headers", "req.body"],
        censor: "[Redacted]",
      },
    },
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
  });

  registerHttpErrorHandlers(app);

  registerStatusRoutes(app, options.pool, options.readinessTimeoutMs);

  if (options.pool) {
    registerLiveSessionRoutes(app, {
      ownership: options.liveSessionOwnership ?? new PostgresLiveSessionOwnershipPort(options.pool),
      acquireEnabled: options.liveAcquireEnabled === true,
      lifecycle: new PostgresLiveSessionLifecyclePort(options.pool),
      transferInvitationsEnabled: options.liveTransferInvitesEnabled === true,
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerLiveTimeoutPolicyRoutes(app, options.pool, options.verifyAdminToken);
    registerLiveTransferInvitationRoutes(app, {
      pool: options.pool,
      enabled: options.liveTransferInvitesEnabled === true,
      ...(options.liveTransferInviteHmacKey === undefined ? {} : { hmacKey: options.liveTransferInviteHmacKey }),
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerLiveCommandRoutes(app, {
      pool: options.pool,
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerOfflineCommandRoutes(app, {
      pool: options.pool,
      custody: options.offlineCommandCustody ?? new PostgresOfflineCommandCustodyPort(options.pool),
      ...(options.offlineCommandPlatform === undefined ? {} : { platform: options.offlineCommandPlatform }),
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerPlatformRoutes(app, options.pool, options.verifyAdminToken);
    registerLineupsRoutes(app, options.pool, options.verifyAdminToken);
    registerMediaPhotoRoutes(app, new PostgresMediaPhotoService(options.pool), options.verifyAdminToken);
    registerRecognitionRoutes(app, options.pool, options.verifyAdminToken);
    registerVisibilityRoutes(app, options.pool, options.verifyAdminToken);
    registerPublicStatsRoutes(app, options.pool);
    registerStandingsRoutes(app, options.pool, options.verifyAdminToken);
    registerProviderRoutes(app, {
      pool: options.pool,
      registry: options.providerRegistry ?? { list: () => [], resolve: () => { throw new Error("provider_not_found"); } },
      networkEnabled: options.providerNetworkEnabled === true,
      offlineProviderIds: options.providerOfflineProviderIds ?? [],
      ...(options.csiMobileCampaignPolicy === undefined ? {} : { csiMobileCampaignPolicy: options.csiMobileCampaignPolicy }),
      ...(options.csiMobileCooldownSeconds === undefined ? {} : { csiMobileCooldownSeconds: options.csiMobileCooldownSeconds }),
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
      ...(options.providerServiceCreated === undefined ? {} : { onService: options.providerServiceCreated }),
    });
    registerCsiIngestionRoutes(app, options.pool, options.verifyAdminToken, options.csiIngestionEnabled ?? false, options.csiDocumentClient, options.csiMobileClient, {
      htmlNetworkEnabled: options.csiHtmlNetworkEnabled === true,
      mobileNetworkEnabled: options.csiMobileNetworkEnabled === true,
      ...(options.csiMobileCampaignPolicy === undefined ? {} : { mobileCampaignPolicy: options.csiMobileCampaignPolicy }),
      ...(options.csiMobileCooldownSeconds === undefined ? {} : { mobileCooldownSeconds: options.csiMobileCooldownSeconds }),
    });
  }

  return app;
}
