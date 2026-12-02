import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";

const legacyContainment = process.argv.includes("--containment");
const base = legacyContainment ? "http://127.0.0.1:55483/api" : "http://127.0.0.1:55482/api";
const db = new pg.Client({
  host: "127.0.0.1", port: 55481, database: "itv_auth_isolated", user: "orbit_fixture",
});
const secret = () => randomBytes(32).toString("hex");
const id = () => "usr_" + randomBytes(16).toString("hex");
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function call(path, status, access, body) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(access ? { "x-void-session": access } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(response.status, status, path.split("?")[0]);
  return status === 204 ? undefined : response.json();
}

await db.connect();
try {
  if (legacyContainment) {
    const owner = id();
    const recipient = id();
    const a = await call("/session", 201, null, { userId: owner });
    const b = await call("/session", 201, null, { userId: recipient });
    assert.equal(a.userId, owner);
    const t = await call("/thoughts", 201, a.sessionToken, { userId: owner, content: "A synthetic thought from the old client flow." });
    await call(`/thoughts/${t.id}/react`, 404, b.sessionToken, { userId: recipient, reactionType: "felt_this" });
    await db.query("INSERT INTO receives(user_id,thought_id) VALUES($1,$2)", [recipient, t.id]);
    const reacted = await call(`/thoughts/${t.id}/react`, 200, b.sessionToken, { userId: recipient, reactionType: "felt_this" });
    assert.equal(reacted.id, t.id);
    assert.equal(reacted.feltThisCount, 1);
    assert.equal("userId" in reacted, false);
    await call("/thoughts/held-reaction-counts", 503, b.sessionToken, { thoughtIds: [t.id] });
    const token = "synthetic-notification-" + secret();
    await call("/notifications/device", 204, a.sessionToken, { token });
    await call("/notifications/device", 204, a.sessionToken, { token });
    await call("/notifications/device", 409, b.sessionToken, { token });
    console.log("PASS: legacy request shapes still issue and react under containment; no author ID, push-token transfer, or Held lookup.");
  } else {
  const legacy = id();
  const proofOwner = id();
  const proof = secret();
  await db.query("INSERT INTO anonymous_users (id) VALUES ($1), ($2)", [legacy, proofOwner]);
  await db.query("INSERT INTO anonymous_device_sessions VALUES ($1, $2, now() + interval '7 days')", [proofOwner, hash(proof)]);
  const owned = await db.query(
    "INSERT INTO thoughts(user_id,content) VALUES($1,'An independently enrolled fixture memory.') RETURNING id", [proofOwner],
  );
  await call("/session", 403, null, { userId: legacy });
  await call("/thoughts/my?userId=" + legacy, 401);
  await call("/thoughts/my?userId=" + legacy, 401, "invalid");
  await call("/session/device", 401, null, { userId: legacy, credential: secret(), nextCredential: secret() });
  assert.equal((await db.query("SELECT count(*)::int AS count FROM anonymous_users WHERE id=$1", [legacy])).rows[0].count, 1);
  const renewed = await call("/session/device", 200, null, { userId: proofOwner, credential: proof, nextCredential: secret() });
  assert.equal(renewed.userId, proofOwner);
  assert.ok((await call("/thoughts/my?userId=" + proofOwner, 200, renewed.sessionToken)).some((row) => row.id === owned.rows[0].id));

  const initial = secret();
  const [a, replayedEnrollment] = await Promise.all([
    call("/session/device", 201, null, { credential: initial }),
    call("/session/device", 201, null, { credential: initial }),
  ]);
  assert.equal(a.userId, replayedEnrollment.userId);
  const b = await call("/session/device", 201, null, { credential: secret() });
  const c = await call("/session/device", 201, null, { credential: secret() });
  await call("/thoughts/my?userId=" + a.userId, 401, b.sessionToken);
  await call("/thoughts/receive", 403, b.sessionToken, { userId: b.userId });
  await call("/thoughts/my?userId=" + a.userId, 401, a.sessionToken + ".modified");
  const firstRotation = { userId: a.userId, credential: initial, nextCredential: secret() };
  const [rotation, replayedRotation] = await Promise.all([
    call("/session/device", 200, null, firstRotation),
    call("/session/device", 200, null, firstRotation),
  ]);
  assert.equal(rotation.userId, a.userId);
  assert.equal(replayedRotation.userId, a.userId);
  await call("/session/device", 401, null, { ...firstRotation, nextCredential: secret() });
  await call("/session/device", 401, null, { ...firstRotation, userId: b.userId });
  await db.query("UPDATE anonymous_device_sessions SET expires_at = now() - interval '1 second' WHERE user_id=$1", [proofOwner]);
  await call("/session/device", 401, null, { userId: proofOwner, credential: proof, nextCredential: secret() });

  const t = await call("/thoughts", 201, rotation.sessionToken, { userId: a.userId, content: "The long walk home felt quiet this afternoon." });
  const token = "synthetic-notification-" + secret();
  await call("/notifications/device", 204, rotation.sessionToken, { token });
  await call("/notifications/device", 409, b.sessionToken, { token });
  await call("/notifications/device", 401, null, { token });
  assert.equal((await db.query("SELECT user_id FROM notification_devices WHERE token=$1", [token])).rows[0].user_id, a.userId);
  await call("/notifications/void-preference", 204, b.sessionToken, { enabled: false, userId: a.userId });
  assert.equal((await db.query("SELECT void_notifications_enabled FROM notification_devices WHERE token=$1", [token])).rows[0].void_notifications_enabled, true);
  await call(`/thoughts/${t.id}/react`, 404, b.sessionToken, { userId: b.userId, reactionType: "felt_this" });
  await call(`/thoughts/${t.id}/report`, 404, b.sessionToken, { userId: b.userId });
  const holds = () => call("/thoughts/held-reaction-counts", 200, b.sessionToken, { thoughtIds: [t.id, owned.rows[0].id] });
  assert.deepEqual((await holds()).counts, []);
  await call("/thoughts/held-reaction-counts", 401, null, { thoughtIds: [t.id] });
  await call("/thoughts", 201, b.sessionToken, { userId: b.userId, content: "A cup of tea made the rainy morning feel calmer." });
  const unlocked = await call("/thoughts/receive-count?userId=" + b.userId, 200, b.sessionToken);
  assert.equal(unlocked.unlockedToday, true);
  assert.equal(unlocked.remaining, 3);
  await call("/thoughts", 201, c.sessionToken, { userId: c.userId, content: "I found a familiar book in the waiting room today." });
  const excluded = (await db.query("SELECT id FROM thoughts WHERE user_id <> '__seed__' AND id <> $1", [t.id])).rows.map(({ id }) => id);
  assert.equal((await call("/thoughts/receive", 200, b.sessionToken, { userId: b.userId, excludeThoughtIds: excluded })).id, t.id);
  assert.equal((await call("/thoughts/receive", 200, c.sessionToken, { userId: c.userId, excludeThoughtIds: excluded })).id, t.id);
  const react = () => call(`/thoughts/${t.id}/react`, 200, c.sessionToken, { userId: c.userId, reactionType: "felt_this" });
  const [reaction, duplicate] = await Promise.all([react(), react()]);
  assert.equal(reaction.feltThisCount, 1);
  assert.equal(duplicate.feltThisCount, 1);
  assert.equal("userId" in reaction, false);
  assert.deepEqual((await holds()).counts, [{ thoughtId: t.id, feltThisCount: 1, madeThinkCount: 0 }]);
  const quotaCandidates = await Promise.all([
    "The evening sun reached across the empty pavement.",
    "I heard rain on the skylight while reading a book.",
    "There was an old guitar beside the garden gate.",
    "My brother made us tea before the early train.",
  ].map((content) => call("/thoughts", 201, a.sessionToken, { userId: a.userId, content })));
  const statuses = await Promise.all(quotaCandidates.map(async ({ id }) => {
    const response = await fetch(base + "/thoughts/receive-claim", {
      method: "POST", headers: { "content-type": "application/json", "x-void-session": b.sessionToken },
      body: JSON.stringify({ userId: b.userId, thoughtId: id }),
    });
    return response.status;
  }));
  assert.deepEqual(statuses.sort(), [200, 200, 429, 429]);
  const remaining = await call("/thoughts/receive-count?userId=" + b.userId, 200, b.sessionToken);
  assert.equal(remaining.remaining, 0);
  const requestId = () => randomBytes(16).toString("hex");
  const release = { userId: a.userId, content: "A quiet light was still on by the window.", requestId: requestId() };
  // Discard the first response after the successful write, then retry the same action.
  await call("/thoughts/release-once", 201, a.sessionToken, release);
  const releasedAgain = await call("/thoughts/release-once", 200, a.sessionToken, release);
  assert.equal((await db.query("SELECT count(*) FROM thoughts WHERE user_id=$1 AND release_request_id=$2",
    [a.userId, release.requestId])).rows[0].count, "1");
  await call("/thoughts/release-once", 409, a.sessionToken, { ...release, content: "A different action must not replay an old one." });
  const claim = { userId: c.userId, thoughtId: releasedAgain.id, requestId: requestId() };
  await call("/thoughts/receive-claim-once", 200, c.sessionToken, claim);
  assert.equal((await call("/thoughts/receive-claim-once", 200, c.sessionToken, claim)).id, releasedAgain.id);
  const receiveOnce = { userId: c.userId, requestId: requestId() };
  const third = await call("/thoughts/receive-once", 200, c.sessionToken, receiveOnce);
  const replayAtLimit = await call("/thoughts/receive-once", 200, c.sessionToken, receiveOnce);
  assert.equal(third.id, replayAtLimit.id);
  assert.equal(replayAtLimit.receiveState.count, 3);
  assert.equal("userId" in replayAtLimit, false);
  assert.equal((await call("/thoughts/receive-count?userId=" + c.userId, 200, c.sessionToken)).remaining, 0);
  await call("/thoughts/receive-once", 429, c.sessionToken, { ...receiveOnce, requestId: requestId() });
  await db.query("UPDATE thoughts SET moderation_status='quarantined' WHERE id=$1", [releasedAgain.id]);
  await call("/thoughts/receive-claim-once", 410, c.sessionToken, claim);
  console.log("PASS: durable Release, cached claim and direct Receive replay after a committed write; three-receive cap and moderation preserved.");
  await db.query("UPDATE thoughts SET moderation_status='quarantined' WHERE id=$1", [t.id]);
  assert.deepEqual((await holds()).counts, []);
  await call(`/thoughts/${t.id}/react`, 404, c.sessionToken, { userId: c.userId, reactionType: "made_think" });
  await db.query("UPDATE thoughts SET moderation_status='deleted' WHERE id=$1", [t.id]);
  assert.deepEqual((await holds()).counts, []);
  console.log("PASS: strict auth, legacy proof/no-proof, concurrent enrollment/rotation, expiry, cross-user scope, notification ownership, and Held moderation/aggregate counts.");
  }
} finally {
  await db.end();
}
