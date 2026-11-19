import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Pool } from "pg";
import type { DocumentClient, MobileCsiClient } from "@myteam/integrations";
import { registerHttpErrorHandlers } from "./http/error-handlers.js";
import { registerStatusRoutes } from "./http/status-routes.js";
import type { LiveSessionOwnershipPort } from "./application/live-session-ownership-service.js";
import type { OfflineCommandCustodyPort } from "./persistence/offline-command-postgres.js";
import { PostgresOfflineCommandCustodyPort } from "./persistence/offline-command-postgres.js";
import { PostgresLiveSessionOwnershipPort } from "./persistence/live-session-ownership-postgres.js";
import type { AdminTokenVerifier } from "./platform/auth.js";
import { registerLiveCommandRoutes } from "./platform/live-command-routes.js";
import { registerLiveSessionRoutes } from "./platform/live-session-routes.js";
import { registerOfflineCommandRoutes } from "./platform/offline-command-routes.js";
import { registerLineupsRoutes } from "./platform/lineups-routes.js";
import { registerCsiIngestionRoutes } from "./platform/csi-ingestion.js";
import { registerPlatformRoutes } from "./platform/routes.js";
import { registerPublicStatsRoutes } from "./platform/stats-routes.js";
import { registerStandingsRoutes } from "./platform/standings-routes.js";

export interface AppOptions {
  logger?: boolean;
  pool?: Pool;
  readinessTimeoutMs?: number;
  csiIngestionEnabled?: boolean;
  /** `web-html` network transport; blocked by default (live website stays on HOLD). */
  csiHtmlNetworkEnabled?: boolean;
  /** `mobile-api` network transport; off by default. */
  csiMobileNetworkEnabled?: boolean;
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
  /**
   * Server-side offline reconciliation custody; defaults to the PostgreSQL
   * adapter over `pool`. Never supplied by an HTTP request.
   */
  offlineCommandCustody?: OfflineCommandCustodyPort;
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
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerLiveCommandRoutes(app, {
      pool: options.pool,
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerOfflineCommandRoutes(app, {
      custody: options.offlineCommandCustody ?? new PostgresOfflineCommandCustodyPort(options.pool),
      ...(options.verifyAdminToken === undefined ? {} : { verifyAdminToken: options.verifyAdminToken }),
    });
    registerPlatformRoutes(app, options.pool, options.verifyAdminToken);
    registerLineupsRoutes(app, options.pool, options.verifyAdminToken);
    registerPublicStatsRoutes(app, options.pool);
    registerStandingsRoutes(app, options.pool, options.verifyAdminToken);
    registerCsiIngestionRoutes(app, options.pool, options.verifyAdminToken, options.csiIngestionEnabled ?? false, options.csiDocumentClient, options.csiMobileClient, {
      htmlNetworkEnabled: options.csiHtmlNetworkEnabled === true,
      mobileNetworkEnabled: options.csiMobileNetworkEnabled === true,
      ...(options.csiMobileCooldownSeconds === undefined ? {} : { mobileCooldownSeconds: options.csiMobileCooldownSeconds }),
    });
  }

  return app;
}
