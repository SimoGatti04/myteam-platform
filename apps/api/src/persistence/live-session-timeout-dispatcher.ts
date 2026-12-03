import type { Pool } from "pg";
import { takeGlobalLiveLock } from "./live-session-lock.js";

/** One persisted global slot means a single locked sweep is sufficient. */
export async function expireDueLiveSessions(pool: Pool): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const expired = await takeGlobalLiveLock(client);
    await client.query("COMMIT");
    return expired;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    client.release();
  }
}
