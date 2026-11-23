import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { LiveTimeoutPolicyUpdate } from "@myteam/contracts";
import type { AdminActor } from "./auth.js";
import { DomainError } from "./errors.js";

interface PolicyRow {
  max_session_duration_seconds: number | null;
  revision: string | number;
}

export async function readLiveTimeoutPolicy(pool: Pool) {
  const result = await pool.query<PolicyRow>(
    "SELECT max_session_duration_seconds, revision FROM live_timeout_policy WHERE id = 1",
  );
  const row = result.rows[0];
  if (!row) throw new Error("LIVE timeout policy singleton is missing");
  return { maxSessionDurationSeconds: row.max_session_duration_seconds, revision: Number(row.revision) };
}

export async function updateLiveTimeoutPolicy(pool: Pool, actor: AdminActor, input: LiveTimeoutPolicyUpdate) {
  const reason = input.reason.trim();
  if (!reason) throw new DomainError(400, "live_timeout_policy_reason_required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query<PolicyRow>(
      "SELECT max_session_duration_seconds, revision FROM live_timeout_policy WHERE id = 1 FOR UPDATE",
    );
    const row = current.rows[0];
    if (!row) throw new Error("LIVE timeout policy singleton is missing");
    const revision = Number(row.revision);
    if (revision !== input.expectedRevision) throw new DomainError(409, "live_timeout_policy_revision_conflict");
    const updated = await client.query<PolicyRow>(
      `UPDATE live_timeout_policy
          SET max_session_duration_seconds = $1, revision = revision + 1,
              updated_by = $2, updated_at = clock_timestamp()
        WHERE id = 1
        RETURNING max_session_duration_seconds, revision`,
      [input.maxSessionDurationSeconds, actor.subject],
    );
    const next = updated.rows[0]!;
    await client.query(
      `INSERT INTO audit_events (id, entity_type, entity_id, operation, source_kind,
                                 actor_subject, reason, changes, recorded_at)
       VALUES ($1, 'live_timeout_policy', '1', 'live_timeout_policy_updated', 'admin_correction',
               $2, $3, $4::jsonb, clock_timestamp())`,
      [randomUUID(), actor.subject, reason, JSON.stringify({
        maxSessionDurationSeconds: { before: row.max_session_duration_seconds, after: next.max_session_duration_seconds },
        revision: { before: revision, after: Number(next.revision) },
      })],
    );
    await client.query("COMMIT");
    return { maxSessionDurationSeconds: next.max_session_duration_seconds, revision: Number(next.revision) };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    client.release();
  }
}
