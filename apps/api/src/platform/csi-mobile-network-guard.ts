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
 * - a configurable global minimum gap between consecutive acquisitions, across
 *   every binding (alternating bindings cannot bypass it);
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
const GUARD_JOURNAL_VERSION = "2";
const STOP_OPERATION = "mobile_network_stopped";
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

/** Fails closed and keeps source error codes stable without leaking details. */
export function csiMobileAcquisitionError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  switch (code) {
    case "rate_limited":
      return new DomainError(429, "csi_mobile_source_rate_limited");
    case "campaign_stopped":
      return new DomainError(429, "csi_mobile_campaign_stopped");
    case "timeout":
      return new DomainError(504, "csi_mobile_source_timeout");
    default:
      return new DomainError(502, "csi_mobile_source_unavailable");
  }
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
 * circuit is open, or the global minimum gap is still active.
 */
export async function acquireCsiMobileNetworkLease(
  pool: Pick<Pool, "connect">,
  scopeKey: string,
  cooldownSeconds: number,
  actorSubject: string,
  campaign: { campaignId: string; maxAttempts: number },
): Promise<CsiMobileNetworkLease> {
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || !campaign.campaignId.trim() ||
    !Number.isInteger(campaign.maxAttempts) || campaign.maxAttempts < 1 || campaign.maxAttempts > 8) {
    throw new DomainError(500, "csi_mobile_guard_config_invalid");
  }
  const client = await pool.connect();
  let locked = false;
  try {
    const lock = await client.query<{ locked: boolean | null }>(LOCK_SQL);
    if (lock.rows[0]?.locked !== true) {
      throw new DomainError(429, "csi_mobile_acquisition_in_progress");
    }
    locked = true;

    const uncertain = await client.query(
      `SELECT 1 FROM audit_events attempt
       WHERE attempt.entity_type=$1 AND attempt.operation=$2
         AND attempt.changes->>'campaignId'=$3
         AND attempt.changes->>'guardJournalVersion'=$4
         AND NOT EXISTS (
           SELECT 1 FROM audit_events outcome
           WHERE outcome.entity_type=attempt.entity_type
             AND outcome.entity_id=attempt.id::text
             AND outcome.operation=$5
         )
       LIMIT 1`,
      [CSI_MOBILE_NETWORK_ENTITY, ATTEMPT_OPERATION, campaign.campaignId, GUARD_JOURNAL_VERSION, ATTEMPT_OUTCOME_OPERATION],
    );
    if ((uncertain.rowCount ?? 0) > 0) {
      throw new DomainError(409, "csi_mobile_guard_state_uncertain");
    }

    const stopped = await client.query(
      `SELECT 1 FROM audit_events stop
       WHERE stop.entity_type=$1 AND stop.operation=$2
         AND (stop.changes->>'campaignId'=$3 OR stop.changes->>'campaignId' IS NULL)
       UNION ALL
       SELECT 1 FROM audit_events attempt
       WHERE attempt.entity_type=$1 AND attempt.operation=$4
         AND (attempt.changes->>'campaignId'=$3 OR attempt.changes->>'campaignId' IS NULL)
         AND (
           attempt.changes->>'status'='stopped'
           OR (attempt.changes->>'status' IS DISTINCT FROM 'completed' AND NOT EXISTS (
             SELECT 1 FROM audit_events outcome
             WHERE outcome.entity_type=attempt.entity_type
               AND outcome.entity_id=attempt.id::text
               AND outcome.operation=$5
           ))
         )
       LIMIT 1`,
      [CSI_MOBILE_NETWORK_ENTITY, STOP_OPERATION, campaign.campaignId, ATTEMPT_OPERATION, ATTEMPT_OUTCOME_OPERATION],
    );
    if ((stopped.rowCount ?? 0) > 0) {
      throw new DomainError(409, "csi_mobile_network_stopped");
    }

    const budget = await client.query<{ attempts: string | number }>(
      `SELECT count(*)::int AS attempts FROM audit_events
       WHERE entity_type=$1 AND operation=$2 AND changes->>'campaignId'=$3`,
      [CSI_MOBILE_NETWORK_ENTITY, ATTEMPT_OPERATION, campaign.campaignId],
    );
    if (Number(budget.rows[0]?.attempts ?? 0) >= campaign.maxAttempts) {
      throw new DomainError(429, "csi_mobile_campaign_budget_exhausted");
    }

    if (cooldownSeconds > 0) {
      // Global, not per binding: any recent attempt on any binding counts, so
      // alternating groups cannot shorten the interval between GETs.
      const cooling = await client.query(
        `SELECT 1 FROM audit_events
           WHERE entity_type=$1 AND operation=$2
             AND recorded_at > now() - make_interval(secs => $3)
           LIMIT 1`,
        [CSI_MOBILE_NETWORK_ENTITY, ATTEMPT_OPERATION, cooldownSeconds],
      );
      if ((cooling.rowCount ?? 0) > 0) {
        throw new DomainError(429, "csi_mobile_cooldown_active");
      }
    }

    const attemptId = randomUUID();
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
        JSON.stringify({ surface: "mobile-api", campaignId: campaign.campaignId, status: "in_progress", guardJournalVersion: GUARD_JOURNAL_VERSION }),
      ],
    );

    return {
      async release(outcome) {
        if (!outcome.ok) {
          const stopRecorded = await recordStop(
            client,
            scopeKey,
            actorSubject,
            campaign.campaignId,
            outcome.reason ?? "acquisition_failed",
          ).then(() => true, () => false);
          if (stopRecorded) {
            await recordAttemptOutcome(client, attemptId, actorSubject, "stopped").catch(() => undefined);
          }
        } else {
          try {
            await recordAttemptOutcome(client, attemptId, actorSubject, "completed");
          } catch {
            // The unresolved attempt remains a durable fail-closed marker.
            await recordStop(client, scopeKey, actorSubject, campaign.campaignId, "guard_journal_write_failed").catch(() => undefined);
          }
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
  outcome: "completed" | "stopped",
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events(id,entity_type,entity_id,operation,source_kind,actor_subject,reason,changes)
     VALUES($1,$2,$3,$4,$5,$6,NULL,$7::jsonb)`,
    [randomUUID(), CSI_MOBILE_NETWORK_ENTITY, attemptId, ATTEMPT_OUTCOME_OPERATION, SOURCE_KIND, actorSubject,
      JSON.stringify({ outcome })],
  );
}

async function recordStop(
  client: PoolClient,
  scopeKey: string,
  actorSubject: string,
  campaignId: string,
  reason: string | undefined,
): Promise<void> {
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
      JSON.stringify({ surface: "mobile-api", campaignId, scope: scopeKey, stop: true }),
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

/**
 * Run exactly one guarded provider acquisition.
 *
 * The lease is taken before `run` builds any transport, so the serial lock, the
 * global gap and the durable stop all apply. A thrown error releases the lease
 * with a stop reason and is mapped to a stable `DomainError`.
 */
export async function withCsiMobileLease<T>(
  pool: Pick<Pool, "connect">,
  scopeKey: string,
  cooldownSeconds: number,
  actorSubject: string,
  campaign: { campaignId: string; maxAttempts: number },
  run: () => Promise<T>,
): Promise<T> {
  const lease = await acquireCsiMobileNetworkLease(pool, scopeKey, cooldownSeconds, actorSubject, campaign);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await lease.release({ ok: false, reason: csiMobileStopReason(error) });
    throw csiMobileAcquisitionError(error);
  }
  await lease.release({ ok: true });
  return result;
}
