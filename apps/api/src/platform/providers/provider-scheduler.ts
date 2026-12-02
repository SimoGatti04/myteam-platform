import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { CSI_MOBILE_PROVIDER_ID } from "@myteam/integrations";
import { csiMobileCampaignAllowsBindingSnapshot } from "../csi-mobile-campaign.js";
import type { ProviderAccessPolicy } from "./provider-service.js";

export interface SchedulerTickResult {
  /** True when the global HOLD makes the job a no-op: no run is even queued. */
  readonly hold: boolean;
  readonly examined: number;
  readonly scheduled: number;
  readonly skipped: number;
}

/**
 * One in-process daily job. CSI campaigns can schedule only the exact authorized
 * binding; PostgreSQL slot keys deduplicate execution across API replicas.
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
    const now = this.clock();
    const campaign = this.policy.csiMobileCampaignPolicy;
    const campaignSyncAllowed = campaign?.enabled === true && campaign.automaticSync;
    const genericSyncAllowed = this.policy.networkEnabled && campaign === undefined;
    if (!campaignSyncAllowed && !genericSyncAllowed) {
      return { hold: true, examined: 0, scheduled: 0, skipped: 0 };
    }
    const localTime = scheduledLocalDateTime(now);
    if (localTime === null) return { hold: false, examined: 0, scheduled: 0, skipped: 0 };

    const bindings = await this.pool.query<{
      id: string; provider_id: string; source_ref: unknown; daily_sync_times: string[];
    }>(
      `SELECT b.id, b.provider_id, b.source_ref, b.daily_sync_times
       FROM provider_bindings b
       JOIN competitions c ON c.id = b.competition_id
       JOIN seasons s ON s.id = c.season_id
       WHERE b.unbound_at_utc IS NULL AND cardinality(b.daily_sync_times) > 0 AND s.status = 'active'
       ORDER BY b.created_at`,
    );
    let scheduled = 0;
    let skipped = 0;
    for (const binding of bindings.rows) {
      if (genericSyncAllowed && binding.provider_id === CSI_MOBILE_PROVIDER_ID) {
        skipped += 1;
        continue;
      }
      if (campaignSyncAllowed && !csiMobileCampaignAllowsBindingSnapshot(
        campaign, binding.provider_id, binding.source_ref,
      )) {
        skipped += 1;
        continue;
      }
      const dueSlots = binding.daily_sync_times.filter((slot) => slot <= localTime.time).sort();
      for (const slot of dueSlots) {
        const dedupKey = `scheduled:${localTime.date}:${slot}`;
        const legacyDailyKey = `scheduled:${localTime.date}`;
        const existing = await this.pool.query(
          `SELECT 1 FROM provider_sync_runs
           WHERE binding_id=$1
             AND (dedup_key=$2 OR dedup_key=$3)`,
          [binding.id, dedupKey, legacyDailyKey],
        );
        if (existing.rowCount) {
          skipped += 1;
          continue;
        }
        const runId = randomUUID();
        const inserted = await this.pool.query(
          `INSERT INTO provider_sync_runs
            (id, binding_id, trigger, state, dedup_key, started_at)
           VALUES ($1, $2, 'scheduled', 'pending', $3, clock_timestamp())
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [runId, binding.id, dedupKey],
        );
        if (!inserted.rowCount) {
          skipped += 1;
          continue;
        }
        scheduled += 1;
        if (this.execute) {
          // Failures are recorded on the run row by the executor itself; one bad
          // binding must not stop the remaining independent runs.
          await this.execute(runId).catch(() => undefined);
        }
      }
    }
    return { hold: false, examined: bindings.rows.length, scheduled, skipped };
  }
}

function scheduledLocalDateTime(now: Date): { date: string; time: string } | null {
  const fields = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now).filter((part) => part.type !== "literal").map(({ type, value }) => [type, value]));
  if (!fields.year || !fields.month || !fields.day || !fields.hour || !fields.minute) return null;
  return {
    date: `${fields.year}-${fields.month}-${fields.day}`,
    time: `${fields.hour}:${fields.minute}`,
  };
}
