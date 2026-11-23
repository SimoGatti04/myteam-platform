import type { Pool } from "pg";

const DEFAULT_BATCH_SIZE = 100;

export interface LiveTransferInvitationRetentionResult {
  invitationsDeleted: number;
  countersDeleted: number;
}

/**
 * Opportunistically remove invitation material only after its recovery window.
 * Transfer rows and audit history are intentionally never deleted here.
 */
export async function purgeExpiredLiveTransferInvitations(
  pool: Pick<Pool, "connect">,
  batchSize = DEFAULT_BATCH_SIZE,
): Promise<LiveTransferInvitationRetentionResult> {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError("LIVE invitation retention batch size must be between 1 and 1000");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const invitations = await client.query(
      `WITH eligible AS MATERIALIZED (
         SELECT i.id
           FROM live_transfer_invitations i
           LEFT JOIN live_session_transfers t ON t.id = i.bound_transfer_id
           LEFT JOIN live_sessions s ON s.id = t.session_id
          WHERE (
            i.used_at IS NULL
            AND GREATEST(i.expires_at, COALESCE(i.revoked_at, i.expires_at)) <= clock_timestamp() - interval '7 days'
          ) OR (
            t.status = 'cancelled'
            AND t.cancelled_at <= clock_timestamp() - interval '7 days'
          ) OR (
            t.status = 'accepted'
            AND s.state = 'terminated'
            AND s.ended_at <= clock_timestamp() - interval '7 days'
          )
          ORDER BY COALESCE(t.cancelled_at, s.ended_at, i.revoked_at, i.expires_at), i.id
          LIMIT $1
          FOR UPDATE OF i SKIP LOCKED
       )
       DELETE FROM live_transfer_invitations i
        USING eligible e
        WHERE i.id = e.id
        RETURNING i.id`,
      [batchSize],
    );
    const counters = await client.query(
      `WITH expired AS MATERIALIZED (
         SELECT scope_kind, scope_key, window_started_at
           FROM live_transfer_invite_resolve_counters
          WHERE window_started_at <= clock_timestamp() - interval '24 hours 5 minutes'
          ORDER BY window_started_at, scope_kind, scope_key
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM live_transfer_invite_resolve_counters c
        USING expired e
        WHERE c.scope_kind = e.scope_kind
          AND c.scope_key = e.scope_key
          AND c.window_started_at = e.window_started_at
        RETURNING c.scope_kind`,
      [batchSize],
    );
    await client.query("COMMIT");
    return { invitationsDeleted: invitations.rowCount ?? 0, countersDeleted: counters.rowCount ?? 0 };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve the original error */ }
    throw error;
  } finally {
    client.release();
  }
}
