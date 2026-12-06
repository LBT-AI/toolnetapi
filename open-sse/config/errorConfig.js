// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Connection state used when upstream rejected the credentials (401 INVALID_TOKEN).
// Unlike a cooldown, it never expires on its own — only re-auth or an explicit,
// verified validation success may restore the connection.
export const AUTH_REQUIRED_TEST_STATUS = "auth-required";
export const MODEL_NOT_FOUND_CODE = "model_not_found";
export const ENDPOINT_NOT_FOUND_CODE = "endpoint_not_found";

export const ERROR_KIND = Object.freeze({
  AUTH: "auth",
  MODEL_NOT_FOUND: "model_not_found",
  ENDPOINT_NOT_FOUND: "endpoint_not_found",
  RATE_LIMIT: "rate_limit",
  SHARED_CAPACITY: "shared_capacity",
  QUOTA: "quota",
  CLIENT: "client",
  TRANSIENT: "transient"
});

// Providers with no refresh grant (Kilo uses a device-code token that cannot be
// refreshed). Never retry a refresh for these, even on 401.
export const NO_REFRESH_PROVIDERS = new Set(["kilocode"]);
// Refresh that legitimately works without a refresh token (GitHub Copilot token
// exchange from the existing access token).
export const REFRESH_WITHOUT_TOKEN_PROVIDERS = new Set(["github"]);

export function isAuthErrorStatus(status) {
  return Number(status) === 401 || Number(status) === 403;
}

/**
 * Classify an upstream failure into a stable, provider-agnostic kind.
 * Text signals take precedence over status so a 404 carrying an explicit
 * "endpoint not found" body is not mislabelled as a missing model.
 */
export function classifyErrorKind(status, errorText) {
  const text = String(errorText || "").toLowerCase();

  if (isAuthErrorStatus(status) || text.includes("invalid_token") || text.includes("invalid api key") || text.includes("unauthorized")) {
    return ERROR_KIND.AUTH;
  }

  if (Number(status) === 404) {
    if (/model[_ -]?not[_ -]?found|unknown model|invalid model|model\s+[^"'\s]+\s+(?:not found|not exist|does not exist)/.test(text)) {
      return ERROR_KIND.MODEL_NOT_FOUND;
    }
    if (/endpoint|route|path|page not found|resource not found|\bnot found\b/.test(text)) {
      return ERROR_KIND.ENDPOINT_NOT_FOUND;
    }
    return ERROR_KIND.ENDPOINT_NOT_FOUND;
  }

  const limitSignal = /rate limit|too many requests|quota|usage limit|capacity|overloaded|free limit|free usage|ip limit|spending limit|credit|concurrent/.test(text);
  if (Number(status) === 429 || limitSignal) {
    if (/quota|usage limit|spending limit|credit|monthly|exhausted|free limit|free usage|has been used up|has run out|balance|arrearage|token quota|free tier/.test(text)) {
      return ERROR_KIND.QUOTA;
    }
    if (/capacity|overloaded|shared|concurrent/.test(text)) {
      return ERROR_KIND.SHARED_CAPACITY;
    }
    return ERROR_KIND.RATE_LIMIT;
  }

  if (Number(status) >= 400 && Number(status) < 500) return ERROR_KIND.CLIENT;
  return ERROR_KIND.TRANSIENT;
}

/** Parse Retry-After (delta seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  const str = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(str)) return Math.max(0, Number(str) * 1000);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? Math.max(0, parsed - nowMs) : null;
}

/**
 * Whether a 401/403 may attempt a token refresh. Guards prevent pointless
 * retries for Kilo (device-code token) and for connections without any token.
 */
export function canAttemptTokenRefresh(provider, credentials, options = {}) {
  if (options.noAuth) return false;
  if (options.status !== undefined && !isAuthErrorStatus(options.status)) return false;
  if (!credentials) return false;
  if (NO_REFRESH_PROVIDERS.has(provider)) return false;
  if (credentials.refreshToken) return true;
  if (REFRESH_WITHOUT_TOKEN_PROVIDERS.has(provider) && credentials.accessToken) return true;
  return false;
}

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 */
export const ERROR_RULES = [
  // --- Text-based rules (checked first, order = priority) ---
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "usage limit",              backoff: true },
  { text: "free limit",               backoff: true },
  { text: "free usage",               backoff: true },
  { text: "ip limit",                 backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },
  // NVIDIA NIM returns 400 with "degraded" when specific model cluster is unhealthy.
  // Lock only the degraded model (modelScoped: true) without locking the API key.
  { provider: "nvidia", text: "degraded", cooldownMs: 15 * 60 * 1000, modelScoped: true },
  // --- Alibaba DashScope free-tier / balance exhausted (HTTP 400, must override status rule) ---
  { text: "has been used up",         cooldownMs: COOLDOWN.long },  // "Free quota for model X has been used up"
  { text: "has run out",              cooldownMs: COOLDOWN.long },  // "Free quota has run out"
  { text: "insufficient balance",     cooldownMs: COOLDOWN.long },  // account balance
  { text: "arrearage",                cooldownMs: COOLDOWN.long },  // account in arrears
  { text: "token quota",              cooldownMs: COOLDOWN.long },  // "token quota has been exceeded"
  { text: "free tier",                cooldownMs: COOLDOWN.long },  // generic free tier exhausted

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 400, shouldFallback: false }, // Client request errors do not failover
  { status: 401, cooldownMs: COOLDOWN.long, authRequired: true },
  { status: 402, cooldownMs: COOLDOWN.long },
  { status: 403, cooldownMs: COOLDOWN.long, authRequired: true },
  // A missing model/endpoint is deterministic: retrying another account cannot fix it.
  { status: 404, shouldFallback: false, cooldownMs: 0 },
  { status: 429, backoff: true },
];

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
