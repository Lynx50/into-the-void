import { Router, type IRouter } from "express";
import { db, anonymousUsersTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { credentialHash, DEVICE_MS, getDeviceSessionSigningKey, issueDeviceAccess, strictSessions } from "../lib/device-session";
import {
  createSessionToken,
  generateAnonymousUserId,
  isValidAnonymousUserId,
} from "../lib/session";

const router: IRouter = Router();

// Limit work by the socket-derived Express IP; never trust a caller-supplied forwarding header.
const buckets = new Map<string, number>();
let resetAt = 0;
function allowSessionRequest(ip: string, now = Date.now()) {
  if (now >= resetAt) { buckets.clear(); resetAt = now + 60_000; }
  if (buckets.size >= 4096 && !buckets.has(ip)) return false;
  const count = buckets.get(ip) ?? 0;
  if (count >= 60) return false;
  buckets.set(ip, count + 1);
  return true;
}

router.post("/session/device", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const secret = getDeviceSessionSigningKey();
  if (!strictSessions() || !secret) {
    res.status(503).json({ code: "device_session_unavailable", error: "Secure sessions are not available." });
    return;
  }
  if (!allowSessionRequest(req.ip ?? req.socket.remoteAddress ?? "unknown")) {
    res.status(429).json({ error: "Please wait before trying to reconnect." });
    return;
  }
  const { userId, credential, nextCredential } = req.body ?? {};
  const current = credentialHash(credential);
  const next = credentialHash(nextCredential);
  const enrollment = userId === undefined && nextCredential === undefined;
  if (!current || (!enrollment && (typeof userId !== "string" || !isValidAnonymousUserId(userId) || !next || current === next))) {
    res.status(400).json({ error: "Invalid device session request." });
    return;
  }
  try {
    const expires = new Date(Date.now() + DEVICE_MS).toISOString();
    const result = await db.transaction(async (tx) => {
      if (enrollment) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${current}))`);
        const prior = await tx.execute<{ user_id: string; active: boolean }>(sql`
          SELECT user_id, expires_at > now() AS active
          FROM anonymous_device_sessions WHERE credential_hash = ${current}`);
        if (prior.rows[0]) return prior.rows[0].active ? prior.rows[0].user_id : null;
        const id = generateAnonymousUserId();
        await tx.insert(anonymousUsersTable).values({ id });
        await tx.execute(sql`INSERT INTO anonymous_device_sessions (user_id, credential_hash, expires_at)
          VALUES (${id}, ${current}, ${expires}::timestamptz)`);
        return id;
      }
      const rotated = await tx.execute<{ user_id: string }>(sql`
        UPDATE anonymous_device_sessions
        SET credential_hash = ${next}, expires_at = ${expires}::timestamptz
        WHERE user_id = ${userId} AND credential_hash = ${current} AND expires_at > now()
        RETURNING user_id`);
      if (rotated.rows[0]) return rotated.rows[0].user_id;
      // A lost response is recoverable only with possession of the exact current credential.
      const retry = await tx.execute<{ user_id: string }>(sql`
        SELECT user_id FROM anonymous_device_sessions
        WHERE user_id = ${userId} AND credential_hash = ${next} AND expires_at > now()`);
      return retry.rows[0]?.user_id ?? null;
    });
    if (!result) {
      res.status(401).json({ code: "recovery_required", error: "This device cannot prove access to the saved identity. Your local thoughts are still here." });
      return;
    }
    res.status(enrollment ? 201 : 200).json(issueDeviceAccess(result, secret));
  } catch {
    res.status(503).json({ error: "Could not reconnect securely. Please try again." });
  }
});

async function ensureAnonymousUser(userId: string): Promise<void> {
  const [existing] = await db
    .select({ id: anonymousUsersTable.id })
    .from(anonymousUsersTable)
    .where(eq(anonymousUsersTable.id, userId))
    .limit(1);

  if (!existing) {
    await db.insert(anonymousUsersTable).values({
      id: userId,
      lastSeenAt: new Date(),
    });
    return;
  }

  await db
    .update(anonymousUsersTable)
    .set({ lastSeenAt: new Date() })
    .where(eq(anonymousUsersTable.id, userId));
}

router.post("/session", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (strictSessions()) {
    res.status(403).json({ code: "secure_upgrade_required", error: "Update the app to reconnect securely. Your saved thoughts have not been deleted." });
    return;
  }
  const requestedUserId = req.body?.userId;
  const safeRequestedUserId =
    typeof requestedUserId === "string" && isValidAnonymousUserId(requestedUserId)
      ? requestedUserId
      : null;

  const userId = safeRequestedUserId ?? generateAnonymousUserId();

  try {
    await ensureAnonymousUser(userId);

    res.status(201).json({
      userId,
      sessionToken: createSessionToken(userId),
    });
  } catch (error) {
    console.error("POST /session ERROR:", error);
    res.status(500).json({ error: "Failed to create anonymous session" });
  }
});

export default router;
