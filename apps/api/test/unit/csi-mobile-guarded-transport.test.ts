import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { encodeCsiMobileRef } from "@myteam/integrations";
import { createCsiMobileGuardedTransport } from "../../src/platform/providers/csi-mobile-guarded-transport.js";
import type { CsiMobileCampaignPolicy } from "../../src/platform/csi-mobile-campaign.js";
import { DomainError } from "../../src/platform/errors.js";

const now = new Date("2026-11-23T12:00:00.000Z");
const policy: CsiMobileCampaignPolicy = {
  enabled: true,
  campaignId: "offline-transport-policy-test",
  scope: { committeeCode: "024", sportCode: "MAS", competitionCode: "203", groupCode: "F" },
  operations: ["discover", "snapshot"],
  expiresAt: "2030-11-22T13:00:00.000Z",
  maxAttempts: 8,
  automaticSync: false,
};

function deniedTransport(overrides: { campaign?: CsiMobileCampaignPolicy; now?: () => Date } = {}) {
  const state = { connects: 0, fetches: 0 };
  const transport = createCsiMobileGuardedTransport({
    pool: {
      async connect() {
        state.connects += 1;
        throw new Error("denied request must not acquire a database lease");
      },
    } as unknown as Pick<Pool, "connect">,
    campaign: overrides.campaign ?? policy,
    cooldownSeconds: 45,
    now: overrides.now ?? (() => now),
    fetchImpl: async () => {
      state.fetches += 1;
      throw new Error("denied request must not call upstream");
    },
  });
  return { transport, state };
}

const matchingCommittee = { kind: "committee" as const, code: "024" };
const verifiedContext = { now, actorSubject: "admin:offline-test" };

function isHold(error: unknown): boolean {
  return error instanceof DomainError && error.statusCode === 503 && error.code === "provider_access_hold";
}

test("guarded CSI discovery rejects an out-of-campaign scope before acquiring a lease", async () => {
  const { transport, state } = deniedTransport();
  await assert.rejects(
    () => transport.discover({ envelope: { kind: "committee", code: "025" }, context: verifiedContext }),
    isHold,
  );
  assert.deepEqual(state, { connects: 0, fetches: 0 });
});

test("guarded CSI discovery requires the server-verified actor before lease or fetch", async () => {
  const { transport, state } = deniedTransport();
  await assert.rejects(
    () => transport.discover({ envelope: matchingCommittee, context: { now } }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 401 && error.code === "authentication_required",
  );
  assert.deepEqual(state, { connects: 0, fetches: 0 });
});

test("expired campaign and not-yet-mappable snapshots stay HOLD without lease or fetch", async () => {
  const expired = { ...policy, expiresAt: "2020-01-01T00:00:00.000Z" };
  const { transport, state } = deniedTransport({ campaign: expired });
  const groupRef = encodeCsiMobileRef({
    kind: "group", code: policy.scope.groupCode,
    parent: { kind: "competition", code: policy.scope.competitionCode,
      parent: { kind: "sport", code: policy.scope.sportCode,
        parent: { kind: "committee", code: policy.scope.committeeCode } } },
  });
  await assert.rejects(
    () => transport.discover({ envelope: matchingCommittee, context: verifiedContext }),
    isHold,
  );
  await assert.rejects(
    () => transport.snapshot({ scopeRef: groupRef, context: verifiedContext }),
    isHold,
  );
  assert.deepEqual(state, { connects: 0, fetches: 0 });
});


test("terminal group discovery is scoped and authenticated before returning an empty page", async () => {
  const { transport, state } = deniedTransport();
  const group = {
    kind: "group" as const,
    code: "F",
    parent: {
      kind: "competition" as const,
      code: "203",
      parent: { kind: "sport" as const, code: "MAS", parent: matchingCommittee },
    },
  };
  const page = await transport.discover({ envelope: group, context: verifiedContext });
  assert.deepEqual(page, { items: [], stale: false, diagnostics: [] });
  await assert.rejects(
    () => transport.discover({ envelope: group, context: { now } }),
    (error: unknown) => error instanceof DomainError && error.statusCode === 401 && error.code === "authentication_required",
  );
  await assert.rejects(
    () => transport.discover({ envelope: { ...group, code: "OUTSIDE" }, context: verifiedContext }),
    isHold,
  );
  assert.deepEqual(state, { connects: 0, fetches: 0 }, "terminal pages never acquire a lease or call upstream");
});
