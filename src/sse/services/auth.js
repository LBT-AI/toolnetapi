import { getProviderConnections, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil } from "open-sse/services/accountFallback.js";
import {
  MAX_RATE_LIMIT_COOLDOWN_MS,
  ERROR_KIND,
  AUTH_REQUIRED_TEST_STATUS,
  classifyErrorKind,
  isAuthErrorStatus,
} from "open-sse/config/errorConfig.js";
import { resolveProviderId, FREE_PROVIDERS, CLI_FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache } from "./antigravityQuota.js";
import * as log from "../utils/logger.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// Serialize read-modify-write of error state per connection. A successful
// request and a concurrent 401 must not overwrite each other's decision.
const errorStateLocks = new Map();

function withErrorStateLock(connectionId, task) {
  const previous = errorStateLocks.get(connectionId) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  errorStateLocks.set(connectionId, current);
  current.finally(() => {
    if (errorStateLocks.get(connectionId) === current) errorStateLocks.delete(connectionId);
  }).catch(() => {});
  return current;
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const strictConnectionId = options?.strictConnectionId === true && !!preferredConnectionId;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    const isFreeNoAuth = !!FREE_PROVIDERS[providerId]?.noAuth || !!CLI_FREE_PROVIDERS[providerId]?.noAuth;
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    // Guard: an isolated test is pinned to ONE connection. Never fabricate a
    // "public" credential or silently select a different account for it.
    if (strictConnectionId) {
      const pinned = connections.find(c => c.id === preferredConnectionId);
      if (!pinned) {
        return { connectionUnavailable: true, status: 404, reason: "Pinned connection not found or inactive" };
      }
      if (pinned.authRequired) {
        return { connectionUnavailable: true, status: 401, authRequired: true, reason: "Pinned connection requires re-authentication" };
      }
      if (isModelLockActive(pinned, model)) {
        return { connectionUnavailable: true, status: 429, reason: "Model is currently unavailable on the pinned connection" };
      }
    }

    if (connections.length === 0) {
      if (isFreeNoAuth) {
        // Fallback for when no explicit connections are defined in DB
        const settings = await getSettings();
        const override = (settings.providerStrategies || {})[providerId] || {};
        const strategy = override.rotateStrategy || "none";
        let pickedId = override.proxyPoolId || null;
        if (strategy !== "none") {
          const allPools = await getProxyPools({ isActive: true });
          const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
          pickedId = pickProxyPoolId(poolIds, strategy, providerId);
        }
        const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
        return {
          id: "noauth",
          connectionName: "Public",
          isActive: true,
          accessToken: "public",
          apiKey: "public",
          providerSpecificData: {
            connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
            connectionProxyUrl: resolvedProxy.connectionProxyUrl,
            connectionNoProxy: resolvedProxy.connectionNoProxy,
            connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
            vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          },
        };
      }
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;

    // Filter out connections whose token was rejected by upstream. This flag is
    // persistent: a cooldown expiring is NOT evidence the credentials are valid.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (strictConnectionId && c.id !== preferredConnectionId) return false;
      if (c.authRequired) return false;
      if (isModelLockActive(c, model)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const quota = antigravityQuotaCache.get(c.id)?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked || c.authRequired) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${c.authRequired ? "authRequired" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      if (strictConnectionId) {
        return { connectionUnavailable: true, status: 429, reason: "Pinned connection is unavailable for this model" };
      }
      // Re-auth is a terminal state for selection: never silently reuse a
      // rejected token and never report it as a cooldown/model-not-found.
      if (connections.length > 0 && connections.every(c => c.authRequired)) {
        log.warn("AUTH", `${provider} | all ${connections.length} accounts require re-authentication`);
        // Only the chat handler opts into this marker so other modalities keep
        // their existing "no credentials" behaviour with a plain null.
        return options.returnAuthRequiredMarker
          ? { allAuthRequired: true, lastErrorCode: 401 }
          : null;
      }

      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const resetAt = antigravityQuotaCache.get(c.id)?.[model]?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "weighted") {
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;
      const currentWeight = current?.weight || 1;

      if (current && current.lastUsedAt && currentCount < currentWeight) {
        connection = current;
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: currentCount + 1
        });
      } else {
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });
        connection = sortedByOldest[0];
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType || (isFreeNoAuth ? "none" : "apikey"),
      apiKey: connection.apiKey || (isFreeNoAuth ? "public" : ""),
      accessToken: connection.accessToken || (isFreeNoAuth ? "public" : ""),
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
      },
      connectionId: connection.id,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * Error kinds stay in their own scope: a bad model/endpoint never writes a
 * connection error, 401 requires explicit re-auth, and 429 quota never rotates
 * the pool to sidestep the limit.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @param {number|null} resetsAtMs - Precise reset time from upstream (Retry-After/resets_at)
 * @param {{ errorKind?: string }} [options]
 * @returns {{ shouldFallback: boolean, cooldownMs: number, errorKind: string, modelScoped?: boolean }}
 */
// Max cooldown for noAuth providers (proxies, not real accounts)
const NOAUTH_MAX_COOLDOWN_MS = 5000;
const NOAUTH_MAX_BACKOFF_LEVEL = 1;

export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, options = {}) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0, errorKind: null };

  const errorKind = options.errorKind || classifyErrorKind(status, errorText);

  // Guard: model/endpoint 404 is deterministic and model-level. Never rotate the
  // connection pool for it and never persist it as a connection auth error.
  if (errorKind === ERROR_KIND.MODEL_NOT_FOUND || errorKind === ERROR_KIND.ENDPOINT_NOT_FOUND) {
    log.warn("AUTH", `${connectionId.slice(0, 8)} | ${errorKind} [${status}] — not a connection error`);
    return {
      shouldFallback: false,
      cooldownMs: 0,
      errorKind,
      modelScoped: errorKind === ERROR_KIND.MODEL_NOT_FOUND
    };
  }

  return withErrorStateLock(connectionId, async () => {
    const connections = await getProviderConnections({ provider });
    const conn = connections.find(c => c.id === connectionId);
    const backoffLevel = conn?.backoffLevel || 0;

    // Detect noAuth providers (opencode, etc.) — connections are proxies, not accounts
    const providerId = resolveProviderId(provider);
    const isFreeNoAuth = !!FREE_PROVIDERS[providerId]?.noAuth || !!CLI_FREE_PROVIDERS[providerId]?.noAuth;

    // GitHub premium-request exhaustion is account-wide until the next UTC month.
    const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
    const check = checkFallbackError(status, errorText, isFreeNoAuth ? 0 : backoffLevel, provider);
    const authRequired = errorKind === ERROR_KIND.AUTH || Boolean(check.authRequired);

    // Provider-specific precise cooldown (e.g. codex resets_at, Retry-After) overrides backoff
    let shouldFallback, cooldownMs, newBackoffLevel;
    if (githubResetAtMs) {
      shouldFallback = true;
      cooldownMs = githubResetAtMs - Date.now();
      newBackoffLevel = 0;
    } else if (resetsAtMs && resetsAtMs > Date.now()) {
      shouldFallback = true;
      // Antigravity quota API provides exact per-model resetAt. Do not truncate it.
      cooldownMs = providerId === "antigravity"
        ? resetsAtMs - Date.now()
        : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
      newBackoffLevel = 0;
    } else {
      ({ shouldFallback, cooldownMs, newBackoffLevel } = check);
    }
    if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0, errorKind };

    // A quota is exhausted for this account, not a signal to spend another
    // account's quota. noAuth proxies keep their designed per-IP rotation.
    const rotationAllowed = errorKind !== ERROR_KIND.QUOTA || isFreeNoAuth;

    // noAuth providers: cap cooldown and backoff — connections are proxies, not quota-bearing accounts.
    // EXCEPTION: an explicit retry-after (resetsAtMs) is honoured in full: that is a
    // per-IP daily quota which should stay locked so rotation drains the pool.
    if (isFreeNoAuth) {
      if (!resetsAtMs || resetsAtMs <= Date.now()) {
        cooldownMs = Math.min(cooldownMs, NOAUTH_MAX_COOLDOWN_MS);
      }
      newBackoffLevel = Math.min(newBackoffLevel ?? 0, NOAUTH_MAX_BACKOFF_LEVEL);
    }

    const reason = typeof errorText === "string" ? errorText.slice(0, 100) : "Provider error";
    const lockUpdate = buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs);
    const updatePayload = {
      ...lockUpdate,
      lastError: reason,
      errorCode: status,
      lastErrorAt: new Date().toISOString(),
      backoffLevel: newBackoffLevel ?? backoffLevel
    };

    // 429/5xx never invalidate credentials. 401/403 require re-auth — a
    // persistent flag that survives the 120s cooldown. Billing (402) and
    // GitHub monthly exhaustion remain account-wide cooldowns as before.
    if (!isFreeNoAuth) {
      // Includes text-only auth signals such as INVALID_TOKEN in a non-401 body.
      if (authRequired) {
        updatePayload.authRequired = true;
        updatePayload.testStatus = AUTH_REQUIRED_TEST_STATUS;
      } else if (status === 402 || githubResetAtMs) {
        updatePayload.testStatus = "unavailable";
      }
    }

    await updateProviderConnection(connectionId, updatePayload);

    const lockKey = Object.keys(lockUpdate)[0];
    const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
    log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]${authRequired ? " REAUTH-REQUIRED" : ""}`);

    if (provider && status && reason) {
      console.error(`❌ ${provider} [${status}]: ${reason}`);
    }

    return { shouldFallback: rotationAllowed, cooldownMs, errorKind };
  });
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded) and expired locks
 * - Clears connection-level errorCode/lastError/lastErrorAt only when both the
 *   error and the success are in scope (no pending auth error, or verified)
 * - A 401/403 is restored ONLY by re-auth or an explicit validation success
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 * @param {{ verified?: boolean }} [options] - verified=true marks a real validation success
 */
export async function clearAccountError(connectionId, currentConnection, model = null, options = {}) {
  if (!connectionId || connectionId === "noauth") return;

  return withErrorStateLock(connectionId, async () => {
    const snapshot = currentConnection?._connection || currentConnection || {};
    const freshList = await getProviderConnections({ provider: snapshot.provider });
    const conn = freshList.find(c => c.id === connectionId) || snapshot;
    const now = Date.now();
    const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));
    const verified = options.verified === true;

    // Keys to clear: current model's lock + all expired locks
    const keysToClear = allLockKeys.filter(k => {
      if (model && k === `modelLock_${model}`) return true; // succeeded model
      if (model && k === "modelLock___all") return true;    // account-level lock
      const expiry = conn[k];
      return expiry && new Date(expiry).getTime() <= now;   // expired
    });

    if (keysToClear.length === 0 && !conn.errorCode && !conn.lastError && !conn.authRequired && !conn.testStatus) return;

    const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));
    const remainingActiveLocks = allLockKeys.filter(k => {
      if (keysToClear.includes(k)) return false;
      const expiry = conn[k];
      return expiry && new Date(expiry).getTime() > now;
    });

    const pendingAuthError = Boolean(conn.authRequired)
      || isAuthErrorStatus(conn.errorCode)
      || conn.testStatus === AUTH_REQUIRED_TEST_STATUS
      || conn.testStatus === "unavailable";

    // A normal successful request does not verify credentials that upstream
    // already rejected. Keep the auth error intact; only reclaim model locks.
    if (pendingAuthError && !verified) {
      if (keysToClear.length === 0) return;
      await updateProviderConnection(connectionId, clearObj);
      return;
    }

    if (verified) {
      const validatedAt = new Date().toISOString();
      if (remainingActiveLocks.length === 0) {
        Object.assign(clearObj, { testStatus: "active", lastError: null, lastErrorAt: null, errorCode: null, backoffLevel: 0, lastValidatedAt: validatedAt });
      } else {
        // Validation is authoritative for the connection even while unrelated
        // models remain locked; it never clears modelLock_* keys.
        Object.assign(clearObj, {
          testStatus: "active",
          lastError: null,
          lastErrorAt: null,
          errorCode: null,
          lastValidatedAt: validatedAt,
        });
      }
      clearObj.authRequired = null;
    } else if (remainingActiveLocks.length === 0) {
      Object.assign(clearObj, { testStatus: "active", lastError: null, lastErrorAt: null, errorCode: null, backoffLevel: 0 });
    }

    await updateProviderConnection(connectionId, clearObj);
  });
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
