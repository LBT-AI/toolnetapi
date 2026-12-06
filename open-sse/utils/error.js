import {
  ERROR_TYPES,
  DEFAULT_ERROR_MESSAGES,
  ERROR_KIND,
  MODEL_NOT_FOUND_CODE,
  ENDPOINT_NOT_FOUND_CODE,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  classifyErrorKind,
  parseRetryAfterMs,
} from "../config/errorConfig.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message, errorCodeOverride = null) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorCodeOverride || errorInfo.code
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, errorCode = null, retryAfterSec = null) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  };
  if (statusCode === 429 && retryAfterSec !== null && retryAfterSec !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(retryAfterSec)));
  }
  return new Response(JSON.stringify(buildErrorBody(statusCode, message, errorCode)), {
    status: statusCode,
    headers
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number, errorKind?: string, errorCode?: string, retryAfterSec?: number}>}
 */
export async function parseUpstreamError(response, executor = null) {
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  if (executor && typeof executor.parseError === "function") {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        const msg = parsed.message || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
        return withErrorMetadata({
          statusCode: parsed.status || response.status,
          message: msg,
          resetsAtMs: parsed.resetsAtMs
        }, response, msg);
      }
    } catch { /* fall through to default parsing */ }
  }

  let message = "";
  try {
    const json = JSON.parse(bodyText);
    message = json.error?.message || json.message || json.error || bodyText;
  } catch {
    message = bodyText;
  }

  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;

  return withErrorMetadata({ statusCode: response.status, message: finalMessage }, response, finalMessage);
}

/**
 * Attach provider-agnostic classification plus Retry-After to a parsed error.
 * An executor-provided reset time always wins; otherwise Retry-After is honoured.
 */
function withErrorMetadata(result, response, message) {
  const errorKind = classifyErrorKind(result.statusCode, message);
  const retryAfterMs = parseRetryAfterMs(response?.headers?.get?.("Retry-After"));

  let errorCode;
  if (errorKind === ERROR_KIND.MODEL_NOT_FOUND) errorCode = MODEL_NOT_FOUND_CODE;
  else if (errorKind === ERROR_KIND.ENDPOINT_NOT_FOUND) errorCode = ENDPOINT_NOT_FOUND_CODE;

  return {
    ...result,
    errorKind,
    errorCode,
    retryAfterSec: retryAfterMs === null ? undefined : Math.ceil(retryAfterMs / 1000),
    resetsAtMs: result.resetsAtMs ?? (retryAfterMs === null
      ? undefined
      : Date.now() + Math.min(retryAfterMs, MAX_RATE_LIMIT_COOLDOWN_MS))
  };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @param {{ errorKind?: string, errorCode?: string, retryAfterSec?: number }} [meta]
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, meta = {}) {
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    errorKind: meta.errorKind,
    errorCode: meta.errorCode,
    retryAfterSec: meta.retryAfterSec,
    response: errorResponse(statusCode, message, meta.errorCode, meta.retryAfterSec)
  };
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman) {
  const retryAfterSec = Math.max(Math.ceil((new Date(retryAfter).getTime() - Date.now()) / 1000), 1);
  const msg = `${message} (${retryAfterHuman})`;
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    {
      status: statusCode,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(retryAfterSec)
      }
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  return `[${code}] [${provider}/${model}]: ${message}${causeStr}`;
}
