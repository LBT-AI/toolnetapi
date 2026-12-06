import { createHmac, timingSafeEqual } from "node:crypto";

export const TEST_CONNECTION_HEADER = "x-toolnet-test-connection";

const TOKEN_TTL_MS = 5 * 60 * 1000;

function getSecret() {
  return process.env.API_KEY_SECRET
    || process.env.MACHINE_ID_SALT
    || process.env.JWT_SECRET
    || "toolnet-test-connection-local";
}

function sign(payload) {
  return createHmac("sha256", getSecret()).update(payload).digest("base64url");
}

/**
 * Server-issued, short-lived token binding one connection + provider.
 * A public API client cannot mint one, so a connectionId header alone is never
 * enough to select an internal connection.
 */
export function issueTestConnectionToken(connectionId, provider, expiresAtMs = Date.now() + TOKEN_TTL_MS) {
  if (!connectionId || !provider) return null;
  const payload = Buffer.from(JSON.stringify({
    cid: connectionId,
    p: provider,
    exp: expiresAtMs,
  })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Verify signature and expiry, returning the bound connection/provider. */
export function decodeTestConnectionToken(token, nowMs = Date.now()) {
  if (typeof token !== "string") return null;
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return null;

  const expected = sign(payload);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.cid || !data.p || !Number.isFinite(data.exp) || data.exp <= nowMs) return null;
    return { connectionId: data.cid, provider: data.p };
  } catch {
    return null;
  }
}
