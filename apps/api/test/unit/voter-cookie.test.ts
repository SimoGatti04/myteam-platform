import assert from "node:assert/strict";
import { test } from "node:test";
import { issueVoterToken, readVoterToken, serializeVoterCookie } from "../../src/platform/voter-cookie.js";

const firstPoll = "11111111-1111-4111-8111-111111111111";
const secondPoll = "22222222-2222-4222-8222-222222222222";
const key = Buffer.alloc(32, 1);
const now = new Date("2026-11-19T10:00:00Z");

test("a signed voter token is usable only in its own poll", () => {
  const token = issueVoterToken(firstPoll, key);
  assert.notEqual(token, issueVoterToken(firstPoll, key));
  const cookie = `mp_voter_${firstPoll}=${token}`;
  assert.equal(readVoterToken(cookie, firstPoll, key)?.token, token);
  assert.equal(readVoterToken(cookie, firstPoll, Buffer.alloc(32, 2)), null);
  assert.equal(readVoterToken(`mp_voter_${secondPoll}=${token}`, secondPoll, key), null);
  assert.equal(readVoterToken(`${cookie}; ${cookie}`, firstPoll, key), null);
});

test("the cookie path and expiry are restricted to the poll and its effective closure", () => {
  const token = issueVoterToken(firstPoll, key);
  const closed = serializeVoterCookie(firstPoll, token, now, now, true);
  assert.match(closed, new RegExp(`Path=/api/v1/public/polls/${firstPoll};`));
  assert.match(closed, /Max-Age=1296000; HttpOnly; SameSite=Lax; Secure$/);
  assert.match(
    serializeVoterCookie(firstPoll, token, "2026-11-18T10:00:00Z", now, true),
    /Max-Age=1209600;/,
  );
  assert.match(
    serializeVoterCookie(firstPoll, token, "2026-11-03T10:00:00Z", now, true),
    /Max-Age=0;/,
  );
});
