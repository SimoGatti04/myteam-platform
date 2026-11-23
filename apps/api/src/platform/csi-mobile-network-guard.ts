import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DomainError } from "./errors.js";

/**
 * Server-side, durable guard around every real `mobile-api` acquisition.
 *
 * The per-request {@link MobileCsiClient} budget alone is not enough: a fresh
 * client is created for every admin click, so its `maxRequests` would only cap
 * each individual click. This module serialises acquisition for the whole
 * installation and persists its state in PostgreSQL, so it survives retries,
 * restarts and concurrent admin sessions:
 *
 * - single global in-flight acquisition (schema-scoped advisory lock);
 * - a configurable prudent cooldown per binding;
 * - an immediate, durable circuit stop after any failed attempt;
 * - every attempt is recorded, so the budget is observable and never reset by
 *   constructing a new client.
 *
 * State reuses the existing `audit_events` table with a reserved namespace; this
 * is a guard journal, not Core data, and no other query reads that namespace.
 */
export const CSI_MOBILE_NETWORK_ENTITY = "csi_mobile_network";
const ATTEMPT_OPERATION = "mobile_network_attempt";
const ATTEMPT_OUTCOME_OPERATION = "mobile_network_attempt_outcome";
const STOP_OPERATION = "mobile_network_stopped";
const GUARD_JOURNAL_VERSION = "2";
/**
 * `external_unofficial` is the audit source kind for an observation of the
 * external provider. The guard journal never asserts officiality.
 */
const SOURCE_KIND = "external_unofficial";
const GLOBAL_ENTITY = "global";
const LOCK_KEY = "hashtext(coalesce(current_schema(), 'public') || ':csi-mobile-network')";
const UNLOCK_SQL = `SELECT pg_advisory_unlock(${LOCK_KEY})`;
const LOCK_SQL = `SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked`;

export interface CsiMobileNetworkLease {
  /**
   * Records the outcome and releases the serial lock. Never throws: a broken
   * guard journal makes the *next* acquisition fail closed instead.
   */
  release(outcome: { ok: boolean; reason?: string }): Promise<void>;
}

/** Stable, non-sensitive reason codes for the durable stop journal. */
export function csiMobileStopReason(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_]{1,40}$/.test(code)) return code;
  }
  return "acquisition_failed";
}

/**
 * Acquires the serial lease before any HTTP client is created. Throws a
 * `DomainError` (429/409) when another acquisition is in flight, the durable
 * circuit is open, or the binding cooldown is still active.
 */
export async function acquireCsiMobileNetworkLease(
  pool: Pick<Pool, "connect">,
  scopeKey: string,
  cooldownSeconds: number,
  actorSubject: string,
): Promise<CsiMobileNetworkLease> {
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0) {
    throw new DomainError(500, "csi_mobile_guard_config_invalid");
  }
  const client = await pool.connect();
  let locked = false;
  const attemptId = randomUUID();
  try {
    const lock = await client.query<{ locked: boolean | null }>(LOCK_SQL);
    if (lock.rows[0]?.locked !== true) {
      throw new DomainError(429, "csi_mobile_acquisition_in_progress");
    }
    locked = true;

    const stopped = await client.query(
      "SELECT 1 FROM audit_events WHERE entity_type=$1 AND operation=$2 LIMIT 1",
      [CSI_MOBILE_NETWORK_ENTITY, STOP_OPERATION],
    );
    if ((stopped.rowCount ?? 0) > 0) {
      throw new DomainError(409, "csi_mobile_network_stopped");
    }

    const uncertain = await client.query(
      `SELECT 1 FROM audit_events attempt
         WHERE attempt.entity_type=$1 AND attempt.operation=$2
           AND attempt.changes->>'guardJournalVersion'=$3
           AND NOT EXISTS (
             SELECT 1 FROM audit_events outcome
               WHERE outcome.entity_type=attempt.entity_type
                 AND outcome.entity_id=attempt.id::text
                 AND outcome.operation=$4
           )
         LIMIT 1`,
      [CSI_MOBILE_NETWORK_ENTITY, ATTEMPT_OPERATION, GUARD_JOURNAL_VERSION, ATTEMPT_OUTCOME_OPERATION],
    );
    if ((uncertain.rowCount ?? 0) > 0) {
      throw new DomainError(409, "csi_mobile_guard_state_uncertain");
    }

    if (cooldownSeconds > 0) {
      const cooling = await client.query(
        `SELECT 1 FROM audit_events
           WHERE entity_type=$1 AND entity_id=$2 AND operation=$3
             AND recorded_at > now() - make_interval(secs => $4)
           LIMIT 1`,
        [CSI_MOBILE_NETWORK_ENTITY, scopeKey, ATTEMPT_OPERATION, cooldownSeconds],
      );
      if ((cooling.rowCount ?? 0) > 0) {
        throw new DomainError(429, "csi_mobile_cooldown_active");
      }
    }

    await client.query(
      `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
       VALUES($1,$2,$3,$4,$5,$6,NULL,$7::jsonb)`,
      [
        attemptId,
        CSI_MOBILE_NETWORK_ENTITY,
        scopeKey,
        ATTEMPT_OPERATION,
        SOURCE_KIND,
        actorSubject,
        JSON.stringify({ surface: "mobile-api", guardJournalVersion: GUARD_JOURNAL_VERSION }),
      ],
    );

    return {
      async release(outcome) {
        if (!outcome.ok) {
          const stopRecorded = await recordStop(client, scopeKey, actorSubject, outcome.reason)
            .then(() => true, () => false);
          if (stopRecorded) {
            await recordAttemptOutcome(client, attemptId, actorSubject, "failed").catch(() => undefined);
          }
        } else {
          await recordAttemptOutcome(client, attemptId, actorSubject, "succeeded").catch(() => undefined);
        }
        await unlock(client).catch(() => undefined);
        releaseClient(client);
      },
    };
  } catch (error) {
    if (locked) await unlock(client).catch(() => undefined);
    releaseClient(client);
    throw error;
  }
}

async function recordAttemptOutcome(
  client: PoolClient,
  attemptId: string,
  actorSubject: string,
  outcome: "failed" | "succeeded",
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
     VALUES($1,$2,$3,$4,$5,$6,NULL,$7::jsonb)`,
    [randomUUID(), CSI_MOBILE_NETWORK_ENTITY, attemptId, ATTEMPT_OUTCOME_OPERATION, SOURCE_KIND, actorSubject,
      JSON.stringify({ outcome })],
  );
}

async function recordStop(client: PoolClient, scopeKey: string, actorSubject: string, reason: string | undefined): Promise<void> {
  await client.query(
    `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [
      randomUUID(),
      CSI_MOBILE_NETWORK_ENTITY,
      GLOBAL_ENTITY,
      STOP_OPERATION,
      SOURCE_KIND,
      actorSubject,
      (reason ?? "acquisition_failed").slice(0, 500),
      JSON.stringify({ surface: "mobile-api", scope: scopeKey, stop: true }),
    ],
  );
}

async function unlock(client: PoolClient): Promise<void> {
  await client.query(UNLOCK_SQL);
}

function releaseClient(client: PoolClient): void {
  try {
    client.release();
  } catch {
    // The pool already dropped the connection; the advisory lock dies with it.
  }
}
