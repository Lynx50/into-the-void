import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const ACCESS_MS = 15 * 60_000;
export const DEVICE_MS = 180 * 86_400_000;
export const USER_ID_PATTERN = /^usr_[a-f0-9]{32}$/;
export const strictSessions = () => process.env.ITV_SESSION_MODE === "strict";
export const containment = () => strictSessions() || process.env.ITV_AUTH_CONTAINMENT === "true";

export function getDeviceSessionSigningKey() {
  const value = process.env.SESSION_V2_SECRET?.trim();
  if (!value || value.length < 32 || value === process.env.SESSION_SECRET?.trim()) return null;
  return value;
}

export function credentialHash(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) return null;
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const sign = (body: string, secret: string) =>
  createHmac("sha256", secret).update("itv-device-access-v2.").update(body).digest();

export function issueDeviceAccess(userId: string, secret: string, now = Date.now()) {
  const expiresAt = now + ACCESS_MS;
  const payload = Buffer.from(JSON.stringify({ sub: userId, iat: now, exp: expiresAt })).toString("base64url");
  return { userId, expiresAt, sessionToken: `v2.${payload}.${sign(payload, secret).toString("base64url")}` };
}

export function verifyDeviceAccess(token: string, secret: string, now = Date.now()): string | null {
  if (token.length > 512) return null;
  const [version, payload, mac, extra] = token.split(".");
  if (version !== "v2" || !payload || !/^[\w-]+$/.test(payload) || !mac || !/^[\w-]{43}$/.test(mac) || extra !== undefined) return null;
  const actual = Buffer.from(mac, "base64url");
  if (actual.toString("base64url") !== mac || !timingSafeEqual(actual, sign(payload, secret))) return null;
  try {
    const { sub, iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof sub === "string" && USER_ID_PATTERN.test(sub) &&
      Number.isSafeInteger(iat) && Number.isSafeInteger(exp) &&
      iat <= now && exp === iat + ACCESS_MS && now < exp ? sub : null;
  } catch { return null; }
}
