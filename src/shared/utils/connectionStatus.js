export function getStatusVariant(isActive, effectiveStatus) {
  if (isActive === false) return "default";
  if (effectiveStatus === "active" || effectiveStatus === "success") return "success";
  if (effectiveStatus === "rate-limited") return "warning";
  if (effectiveStatus === "unverified") return "info";
  if (effectiveStatus === "error" || effectiveStatus === "expired" || effectiveStatus === "unavailable" || effectiveStatus === "re-auth-required" || effectiveStatus === "model-unavailable") return "error";
  return "default";
}

export const CONNECTION_STATUS = Object.freeze({
  ACTIVE: "active",
  REAUTH_REQUIRED: "re-auth-required",
  RATE_LIMITED: "rate-limited",
  MODEL_UNAVAILABLE: "model-unavailable",
  UNVERIFIED: "unverified",
  DISABLED: "disabled",
});

function hasActiveLock(connection, nowMs) {
  return Object.entries(connection || {}).some(
    ([key, value]) => key.startsWith("modelLock_") && value && new Date(value).getTime() > nowMs
  );
}

function isAuthCode(code) {
  return code === 401 || code === 403;
}

/**
 * Resolve the *current* connection state. A cooldown expiring is never treated
 * as validation: only an explicit success or re-auth restores "active".
 * Returns a stable key, a human label and a badge variant.
 */
export function resolveConnectionStatus(connection, nowMs = Date.now()) {
  if (!connection) return { key: CONNECTION_STATUS.UNVERIFIED, label: "unverified", variant: "default", errorIsCurrent: false };

  if (connection.isActive === false) {
    return { key: CONNECTION_STATUS.DISABLED, label: "disabled", variant: "default", errorIsCurrent: false };
  }

  const status = String(connection.testStatus || "").toLowerCase();
  const code = Number(connection.errorCode) || null;
  const authRequired = connection.authRequired === true
    || status === "auth-required"
    || status === "invalid_token"
    || status === "expired"
    || isAuthCode(code);

  if (authRequired) {
    return { key: CONNECTION_STATUS.REAUTH_REQUIRED, label: "re-auth required", variant: "error", errorIsCurrent: true };
  }

  if (code === 404 || status === "model-unavailable" || status === "model_not_found") {
    return { key: CONNECTION_STATUS.MODEL_UNAVAILABLE, label: "model unavailable", variant: "error", errorIsCurrent: true };
  }

  if (code === 429 || status === "rate-limited" || hasActiveLock(connection, nowMs)) {
    return { key: CONNECTION_STATUS.RATE_LIMITED, label: "rate limited", variant: "warning", errorIsCurrent: true };
  }

  if (status === "active" || status === "success" || status === "connected") {
    return { key: CONNECTION_STATUS.ACTIVE, label: "active", variant: "success", errorIsCurrent: false };
  }

  return { key: CONNECTION_STATUS.UNVERIFIED, label: "unverified", variant: "info", errorIsCurrent: false };
}

/** Format a stored timestamp for a compact dashboard badge. */
export function formatStatusTime(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleString();
}
