import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ProviderAccessPolicy } from "./provider-service.js";

export interface SchedulerTickResult {
  /** True when the global HOLD makes the job a no-op: no run is even queued. */
  readonly hold: boolean;
  readonly examined: number;
  readonly scheduled: number;
  readonly skipped: number;
}

/**
 * A4.6 — one in-process application job, no additional service and no crawler.
 * It only selects active bindings of active seasons and deduplicates runs.
 *
 * Under the current acquisition HOLD the job performs **no attempt at all**: it
 * does not create `blocked` rows every hour. An explicit admin `sync-now` still
 * records a blocked run, which is the auditable manual signal.
 */
export class ProviderScheduler {
  constructor(
    private readonly pool: Pool,
    private readonly policy: ProviderAccessPolicy,
    private readonly clock: () => Date = () => new Date(),
    /** Runs the queued run in the same process; without it the job only queues. */
    private readonly execute: ((runId: string) => Promise<unknown>) | null = null,
  ) {}

  async runOnce(): Promise<SchedulerTickResult> {
    if (!this.policy.networkEnabled || this.policy.csiMobileCampaignPolicy?.automaticSync === false) {
      return { hold: true, examined: 0, scheduled: 0, skipped: 0 };
    }
    const bindings = await this.pool.query<{ id: string; provider_id: string }>(
      `SELECT b.id, b.provider_id
       FROM provider_bindings b
       JOIN competitions c ON c.id = b.competition_id
       JOIN seasons s ON s.id = c.season_id
       WHERE b.unbound_at_utc IS NULL AND s.status = 'active'
       ORDER BY b.created_at`,
    );
    const now = this.clock();
    const dedupKey = `scheduled:${now.toISOString().slice(0, 13)}`;
    let scheduled = 0;
    let skipped = 0;
    for (const binding of bindings.rows) {
      const existing = await this.pool.query(
        `SELECT 1 FROM provider_sync_runs
         WHERE binding_id=$1 AND (dedup_key=$2 OR state IN ('pending','running'))`,
        [binding.id, dedupKey],
      );
      if (existing.rowCount) {
        skipped += 1;
        continue;
      }
      const runId = randomUUID();
      await this.pool.query(
        `INSERT INTO provider_sync_runs
          (id, binding_id, trigger, state, dedup_key, started_at)
         VALUES ($1, $2, 'scheduled', 'pending', $3, clock_timestamp())`,
        [runId, binding.id, dedupKey],
      );
      scheduled += 1;
      if (this.execute) {
        // Failures are recorded on the run row by the executor itself; one bad
        // binding must not stop the remaining independent bindings.
        await this.execute(runId).catch(() => undefined);
      }
    }
    return { hold: false, examined: bindings.rows.length, scheduled, skipped };
  }
}
