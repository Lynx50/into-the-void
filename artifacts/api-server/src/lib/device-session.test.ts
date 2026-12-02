import assert from "node:assert/strict";
import test from "node:test";
import { ACCESS_MS, credentialHash, issueDeviceAccess, verifyDeviceAccess } from "./device-session.ts";

const id = "usr_" + "a".repeat(32);
const key = "isolated-fixture-key-not-a-production-credential";
const now = 2000;

test("v2 access has a bounded lifetime and cannot be verified with the legacy or wrong key", () => {
  const { sessionToken, expiresAt } = issueDeviceAccess(id, key, now);
  assert.equal(expiresAt, now + ACCESS_MS);
  assert.equal(verifyDeviceAccess(sessionToken, key, expiresAt - 1), id);
  assert.equal(verifyDeviceAccess(sessionToken, key, expiresAt), null);
  assert.equal(verifyDeviceAccess(sessionToken, key, now - 1), null);
  assert.equal(verifyDeviceAccess(sessionToken, key + "a", now), null);
  assert.equal(verifyDeviceAccess(sessionToken + ".extra", key, now), null);
});

test("device credentials require the full format and are stored as a hash", () => {
  const value = "12".repeat(32);
  assert.notEqual(credentialHash(value), value);
  assert.equal(credentialHash(value)?.length, 64);
  for (const invalid of [null, id, 123, "", "f".repeat(65), "g".repeat(64)]) {
    assert.equal(credentialHash(invalid), null);
  }
});
