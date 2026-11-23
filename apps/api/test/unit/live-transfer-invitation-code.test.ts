import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveLiveTransferInvitationCode,
  digestLiveTransferInvitationCode,
  generateLiveTransferInvitationCode,
  liveTransferInvitationDigestMatches,
  normalizeLiveTransferInvitationCode,
} from "../../src/platform/live-transfer-invitation-code.js";

const key = "0123456789abcdef".repeat(4);

test("A3 invitation codes use the unambiguous alphabet and display grouping", () => {
  const code = generateLiveTransferInvitationCode();
  assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
  assert.equal(normalizeLiveTransferInvitationCode(code), code.replace("-", ""));
});


test("A3 invitation display codes are deterministically recoverable for create retries", () => {
  const invitationId = "8f8e8383-4f28-4fc4-9d95-48d97b160c60";
  const first = deriveLiveTransferInvitationCode(invitationId, 0, key);
  assert.match(first ?? "", /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
  assert.equal(deriveLiveTransferInvitationCode(invitationId, 0, key), first);
  assert.notEqual(deriveLiveTransferInvitationCode(invitationId, 1, key), first);
  assert.notEqual(deriveLiveTransferInvitationCode(invitationId, 0, "f".repeat(64)), first);
  assert.equal(deriveLiveTransferInvitationCode("not-a-uuid", 0, key), undefined);
  assert.equal(deriveLiveTransferInvitationCode(invitationId, -1, key), undefined);
  assert.equal(deriveLiveTransferInvitationCode(invitationId, 0, "bad-key"), undefined);
});

test("A3 code normalization accepts only case and the optional canonical separator", () => {
  assert.equal(normalizeLiveTransferInvitationCode("abcde-fghjk"), "ABCDEFGHJK");
  assert.equal(normalizeLiveTransferInvitationCode("ABCDEFGHJK"), "ABCDEFGHJK");
  for (const invalid of [" ABCDE-FGHJK", "ABCDE--FGHJK", "ABCD-EFGHJK", "ABCDEFGHJI", "ABCDE-FGHJ0"]) {
    assert.equal(normalizeLiveTransferInvitationCode(invalid), undefined);
  }
});

test("A3 invitation digest is domain-keyed, canonicalized, and compared safely", () => {
  const digest = digestLiveTransferInvitationCode("abcde-fghjk", key);
  assert.match(digest ?? "", /^[a-f0-9]{64}$/);
  assert.equal(digestLiveTransferInvitationCode("ABCDEFGHJK", key), digest);
  assert.equal(liveTransferInvitationDigestMatches(digest!, digest!), true);
  assert.equal(liveTransferInvitationDigestMatches(digest!, "f".repeat(64)), false);
  assert.equal(digestLiveTransferInvitationCode("ABCDE-FGHJK", "not-a-key"), undefined);
  assert.equal(digestLiveTransferInvitationCode("invalid", key), undefined);
});
