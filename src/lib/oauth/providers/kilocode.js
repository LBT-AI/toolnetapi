import { KILOCODE_CONFIG } from "../constants/oauth.js";

/**
 * Read `exp` from a JWT for informational expiry only. An unexpired JWT is NOT
 * proof the token is still accepted — upstream 401 INVALID_TOKEN remains
 * authoritative and is handled as a persistent re-auth requirement.
 */
export function getTokenExpiresAt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const json = typeof atob === "function"
      ? atob(padded)
      : Buffer.from(padded, "base64").toString("utf8");
    const payload = JSON.parse(json);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    return new Date(payload.exp * 1000).toISOString();
  } catch {
    return null;
  }
}

const kilocode = {
  config: KILOCODE_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const response = await fetch(config.initiateUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    if (!response.ok) {
      if (response.status === 429) {
        throw new Error("Too many pending authorization requests. Please try again later.");
      }
      const error = await response.text();
      throw new Error(`Device auth initiation failed: ${error}`);
    }
    const data = await response.json();
    return {
      device_code: data.code,
      user_code: data.code,
      verification_uri: data.verificationUrl,
      verification_uri_complete: data.verificationUrl,
      expires_in: data.expiresIn || 300,
      interval: 3,
    };
  },
  pollToken: async (config, deviceCode) => {
    const response = await fetch(`${config.pollUrlBase}/${deviceCode}`);
    if (response.status === 202) return { ok: false, data: { error: "authorization_pending" } };
    if (response.status === 403) return { ok: false, data: { error: "access_denied", error_description: "Authorization denied by user" } };
    if (response.status === 410) return { ok: false, data: { error: "expired_token", error_description: "Authorization code expired" } };
    if (!response.ok) return { ok: false, data: { error: "poll_failed", error_description: `Poll failed: ${response.status}` } };
    const data = await response.json();
    if (data.status === "approved" && data.token) {
      // Fetch profile to get orgId for X-Kilocode-OrganizationID header
      let orgId = null;
      try {
        const profileRes = await fetch(`${config.apiBaseUrl}/api/profile`, {
          headers: { "Authorization": `Bearer ${data.token}` }
        });
        if (profileRes.ok) {
          const profile = await profileRes.json();
          orgId = profile.organizations?.[0]?.id || null;
        }
      } catch {}
      return { ok: true, data: { access_token: data.token, _userEmail: data.userEmail, _orgId: orgId } };
    }
    return { ok: false, data: { error: "authorization_pending" } };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: null,
    expiresIn: null,
    // Best-effort metadata from the JWT exp claim. Never used to decide whether
    // the token is valid after an upstream 401.
    expiresAt: tokens.expiresAt || getTokenExpiresAt(tokens.access_token) || null,
    email: tokens._userEmail,
    ...(tokens._orgId ? { providerSpecificData: { orgId: tokens._orgId } } : {}),
  }),
};

export default kilocode;
