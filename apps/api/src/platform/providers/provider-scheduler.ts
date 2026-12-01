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
 * binding; the PostgreSQL daily key also deduplicates across API replicas.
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
    const campaignSyncAllowed = campaign?.automaticSync === true
      && Date.parse(campaign.expiresAt) > now.getTime();
    const genericSyncAllowed = this.policy.networkEnabled && campaign === undefined;
    if (!campaignSyncAllowed && !genericSyncAllowed) {
      return { hold: true, examined: 0, scheduled: 0, skipped: 0 };
    }
    const localDate = scheduledLocalDate(now);
    if (localDate === null) return { hold: false, examined: 0, scheduled: 0, skipped: 0 };

    const bindings = await this.pool.query<{ id: string; provider_id: string; source_ref: unknown }>(
      `SELECT b.id, b.provider_id, b.source_ref
       FROM provider_bindings b
       JOIN competitions c ON c.id = b.competition_id
       JOIN seasons s ON s.id = c.season_id
       WHERE b.unbound_at_utc IS NULL AND s.status = 'active'
       ORDER BY b.created_at`,
    );
    const dedupKey = `scheduled:${localDate}`;
    let scheduled = 0;
    let skipped = 0;
    for (const binding of bindings.rows) {
      if (genericSyncAllowed && binding.provider_id === CSI_MOBILE_PROVIDER_ID) {
        skipped += 1;
        continue;
      }
      if (campaignSyncAllowed && !csiMobileCampaignAllowsBindingSnapshot(
        campaign, binding.provider_id, binding.source_ref, now,
      )) {
        skipped += 1;
        continue;
      }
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
        // binding must not stop the remaining independent bindings.
        await this.execute(runId).catch(() => undefined);
      }
    }
    return { hold: false, examined: bindings.rows.length, scheduled, skipped };
  }
}

function scheduledLocalDate(now: Date): string | null {
  const fields = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now).filter((part) => part.type !== "literal").map(({ type, value }) => [type, value]));
  if (Number(fields.hour) < 23) return null;
  return `${fields.year}-${fields.month}-${fields.day}`;
}
