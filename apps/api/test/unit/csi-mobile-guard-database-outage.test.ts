import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { createCsiMobileGuardedTransport } from "../../src/platform/providers/csi-mobile-guarded-transport.js";
import type { CsiMobileCampaignPolicy } from "../../src/platform/csi-mobile-campaign.js";

test("CSI mobile acquisition fails closed before fetch when PostgreSQL is unavailable", async () => {
  let connectionAttempts = 0;
  let fetches = 0;
  const campaign: CsiMobileCampaignPolicy = {
    enabled: true,
    campaignId: "offline-database-outage-test",
    scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
    operations: ["discover"],
    expiresAt: "2030-11-22T13:00:00.000Z",
    maxAttempts: 8,
    automaticSync: false,
  };
  const transport = createCsiMobileGuardedTransport({
    pool: {
      async connect() {
        connectionAttempts += 1;
        throw new Error("simulated PostgreSQL outage");
      },
    } as unknown as Pick<Pool, "connect">,
    campaign,
    cooldownSeconds: 45,
    fetchImpl: async () => {
      fetches += 1;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  await assert.rejects(() => transport.discover({
    envelope: { kind: "committee", code: "024" },
    context: { now: new Date("2026-11-23T12:00:00.000Z"), actorSubject: "admin:offline-test" },
  }), /simulated PostgreSQL outage/);
  assert.equal(connectionAttempts, 1);
  assert.equal(fetches, 0, "without the durable PostgreSQL lease no CSI request may start");
});
