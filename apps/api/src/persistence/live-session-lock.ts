import type { PoolClient } from "pg";
import { expireDueLiveSession } from "./live-session-timeout.js";

/**
 * Advisory-lock key shared by LIVE acquisition, termination and every fenced
 * sport write. Using one transaction-scoped key is what makes "check the slot,
 * then mutate the match" serializable against a concurrent acquisition.
 */
export const GLOBAL_LIVE_LOCK_KEY = "myteam-platform:live-session:global";

/** Must be called inside an open transaction; the lock is released at COMMIT/ROLLBACK. */
export async function takeGlobalLiveLock(client: PoolClient): Promise<boolean> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [GLOBAL_LIVE_LOCK_KEY]);
  return expireDueLiveSession(client);
}
