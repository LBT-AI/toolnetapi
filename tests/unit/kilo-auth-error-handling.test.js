import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
  validateApiKey: mocks.validateApiKey,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: mocks.pickProxyPoolId,
}));

vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  CLI_FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));

vi.mock("@/sse/utils/logger.js", () => mocks.log);

import {
  ERROR_KIND,
  AUTH_REQUIRED_TEST_STATUS,
  canAttemptTokenRefresh,
  classifyErrorKind,
  parseRetryAfterMs,
} from "../../open-sse/config/errorConfig.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import {
  clearAccountError,
  getProviderCredentials,
  markAccountUnavailable,
} from "../../src/sse/services/auth.js";
import { parseUpstreamError, errorResponse } from "../../open-sse/utils/error.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import kilocode, { getTokenExpiresAt } from "../../src/lib/oauth/providers/kilocode.js";

const KILO = "kilo-conn";

let store;

function baseConnection(overrides = {}) {
  return {
    id: KILO,
    provider: "kilocode",
    name: "Kilo test",
    isActive: true,
    authType: "oauth",
    accessToken: "token-a",
    refreshToken: null,
    expiresAt: null,
    backoffLevel: 0,
    ...overrides,
  };
}

function resetStore(connections = [baseConnection()]) {
  store = connections.map((c) => ({ ...c }));
  mocks.getProviderConnections.mockImplementation(async () => store.map((c) => ({ ...c })));
  mocks.updateProviderConnection.mockImplementation(async (id, data) => {
    const conn = store.find((c) => c.id === id);
    if (!conn) return null;
    Object.assign(conn, data);
    return { ...conn };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
  resetStore();
  mocks.getSettings.mockResolvedValue({ fallbackStrategy: "fill-first", providerStrategies: {} });
  mocks.resolveConnectionProxyConfig.mockResolvedValue({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    proxyPoolId: null,
    vercelRelayUrl: "",
  });
});

describe("error classification", () => {
  it("classifies 401 INVALID_TOKEN as auth, not as a cooldown", () => {
    expect(classifyErrorKind(401, "INVALID_TOKEN")).toBe(ERROR_KIND.AUTH);
    const result = checkFallbackError(401, "INVALID_TOKEN");
    expect(result.authRequired).toBe(true);
    expect(result.cooldownMs).toBe(120_000);
  });

  it("separates model_not_found from endpoint_not_found on HTTP 404", () => {
    expect(classifyErrorKind(404, "model kilo-v9 not found")).toBe(ERROR_KIND.MODEL_NOT_FOUND);
    expect(classifyErrorKind(404, "endpoint not found")).toBe(ERROR_KIND.ENDPOINT_NOT_FOUND);
    expect(checkFallbackError(404, "model kilo-v9 not found").shouldFallback).toBe(false);
    expect(checkFallbackError(404, "endpoint not found").shouldFallback).toBe(false);
  });

  it("distinguishes rate limit, shared capacity and quota on HTTP 429", () => {
    expect(classifyErrorKind(429, "rate limit exceeded")).toBe(ERROR_KIND.RATE_LIMIT);
    expect(classifyErrorKind(429, "shared capacity reached")).toBe(ERROR_KIND.SHARED_CAPACITY);
    expect(classifyErrorKind(429, "quota exceeded")).toBe(ERROR_KIND.QUOTA);
  });

  it("parses Retry-After as seconds or HTTP date", () => {
    expect(parseRetryAfterMs("30", 0)).toBe(30_000);
    expect(parseRetryAfterMs("Wed, 06 Dec 2026 00:01:00 GMT", Date.parse("2026-12-06T00:00:00.000Z")))
      .toBe(60_000);
    expect(parseRetryAfterMs("garbage")).toBeNull();
  });
});

describe("401 authentication failure", () => {
  it("marks the connection as requiring re-auth and never as auto-active", async () => {
    const result = await markAccountUnavailable(KILO, 401, "INVALID_TOKEN", "kilocode", "kilo-v9");

    expect(result.shouldFallback).toBe(true);
    expect(store[0].authRequired).toBe(true);
    expect(store[0].testStatus).toBe(AUTH_REQUIRED_TEST_STATUS);
    expect(store[0].errorCode).toBe(401);
    expect(store[0].testStatus).not.toBe("active");

    // Advancing past the 120s cooldown must not clear the auth requirement.
    vi.advanceTimersByTime(121_000);
    expect(store[0].authRequired).toBe(true);
    expect(store[0].testStatus).toBe(AUTH_REQUIRED_TEST_STATUS);
  });

  it("stops selecting the rejected connection after cooldown expires", async () => {
    await markAccountUnavailable(KILO, 401, "INVALID_TOKEN", "kilocode", "kilo-v9");
    vi.advanceTimersByTime(121_000);

    const credentials = await getProviderCredentials("kilocode", null, "kilo-v9", { returnAuthRequiredMarker: true });
    expect(credentials).toEqual({ allAuthRequired: true, lastErrorCode: 401 });
    expect(await getProviderCredentials("kilocode", null, "kilo-v9")).toBeNull();
  });

  it("does not retry refresh for Kilo (no refresh grant / no refresh token)", () => {
    expect(canAttemptTokenRefresh("kilocode", { accessToken: "x", refreshToken: null }, { status: 401 })).toBe(false);
    expect(canAttemptTokenRefresh("codex", { accessToken: "x", refreshToken: "r" }, { status: 401 })).toBe(true);
    expect(canAttemptTokenRefresh("github", { accessToken: "x", refreshToken: null }, { status: 401 })).toBe(true);
  });

  it("Kilo executor refresh is a no-op", async () => {
    const executor = new DefaultExecutor("kilocode");
    expect(await executor.refreshCredentials({ accessToken: "x", refreshToken: null })).toBeNull();
  });
});

describe("404 model and endpoint errors", () => {
  it("does not write a connection error or rotate the pool for a missing model", async () => {
    const result = await markAccountUnavailable(KILO, 404, "model kilo-v9 not found", "kilocode", "kilo-v9");

    expect(result.shouldFallback).toBe(false);
    expect(result.errorKind).toBe(ERROR_KIND.MODEL_NOT_FOUND);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
    expect(store[0].lastError).toBeUndefined();
    expect(store[0].errorCode).toBeUndefined();
    expect(store[0].testStatus).toBeUndefined();
  });

  it("classifies endpoint 404 without locking the account", async () => {
    const result = await markAccountUnavailable(KILO, 404, "endpoint not found", "kilocode", "kilo-v9");
    expect(result.errorKind).toBe(ERROR_KIND.ENDPOINT_NOT_FOUND);
    expect(result.shouldFallback).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("returns the exact client error code for each 404 kind", async () => {
    const modelRes = await parseUpstreamError(
      new Response(JSON.stringify({ error: { message: "model kilo-v9 not found" } }), { status: 404 })
    );
    const endpointRes = await parseUpstreamError(
      new Response(JSON.stringify({ error: { message: "endpoint not found" } }), { status: 404 })
    );
    expect(modelRes.errorCode).toBe("model_not_found");
    expect(endpointRes.errorCode).toBe("endpoint_not_found");
    expect((await errorResponse(404, "endpoint not found", "endpoint_not_found")).status).toBe(404);
  });
});

describe("429 rate limits and quota", () => {
  it("does not invalidate the token and does not rotate accounts on quota exhaustion", async () => {
    const result = await markAccountUnavailable(
      KILO, 429, "quota exceeded for this account", "kilocode", "kilo-v9", null,
      { errorKind: ERROR_KIND.QUOTA }
    );

    expect(result.shouldFallback).toBe(false);
    expect(result.errorKind).toBe(ERROR_KIND.QUOTA);
    expect(store[0].authRequired).toBeUndefined();
    expect(store[0].testStatus).toBeUndefined();
    expect(store[0].errorCode).toBe(429);
    expect(store[0].lastError).toContain("quota exceeded");
  });

  it("honours Retry-After from upstream, capped at the configured maximum", async () => {
    const response = new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
      status: 429,
      headers: { "Retry-After": "90" },
    });
    const parsed = await parseUpstreamError(response);
    expect(parsed.retryAfterSec).toBe(90);
    expect(parsed.resetsAtMs).toBe(Date.now() + 90_000);

    const res = errorResponse(429, "rate limit exceeded", null, parsed.retryAfterSec);
    expect(res.headers.get("Retry-After")).toBe("90");

    const result = await markAccountUnavailable(KILO, 429, "rate limit exceeded", "kilocode", "kilo-v9", parsed.resetsAtMs);
    expect(result.shouldFallback).toBe(true);
    expect(store[0].authRequired).toBeUndefined();
    expect(new Date(store[0]["modelLock_kilo-v9"]).getTime()).toBe(Date.now() + 90_000);
  });

  it("caps an upstream reset beyond the provider cooldown limit", async () => {
    const result = await markAccountUnavailable(
      KILO, 429, "rate limit", "kilocode", "kilo-v9", Date.now() + 6 * 60 * 60 * 1000
    );
    expect(result.shouldFallback).toBe(true);
    expect(new Date(store[0]["modelLock_kilo-v9"]).getTime()).toBeLessThanOrEqual(Date.now() + 30 * 60 * 1000);
  });
});

describe("JWT expiry metadata", () => {
  it("stores expiresAt from the JWT exp claim but never as a refresh token", () => {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    const token = `header.${payload}.signature`;
    const mapped = kilocode.mapTokens({ access_token: token, _userEmail: "a@b.c" });

    expect(mapped.refreshToken).toBeNull();
    expect(mapped.expiresAt).toBe(new Date(Date.now() + 3600_000).toISOString());
    expect(getTokenExpiresAt("not-a-jwt")).toBeNull();
  });

  it("an unexpired JWT does not restore a connection rejected with 401", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
    const expiresAt = new Date(exp * 1000).toISOString();
    resetStore([baseConnection({
      expiresAt,
      authRequired: true,
      testStatus: AUTH_REQUIRED_TEST_STATUS,
      errorCode: 401,
      lastError: "INVALID_TOKEN",
      lastErrorAt: new Date().toISOString(),
    })]);

    await clearAccountError(KILO, { _connection: store[0] }, "kilo-v9");

    expect(store[0].authRequired).toBe(true);
    expect(store[0].testStatus).toBe(AUTH_REQUIRED_TEST_STATUS);
    expect(store[0].errorCode).toBe(401);
    expect(store[0].expiresAt).toBe(expiresAt);
  });
});

describe("clearAccountError scoping and concurrency", () => {
  it("clears errorCode, lastError and lastErrorAt on verified validation success", async () => {
    resetStore([baseConnection({
      authRequired: true,
      testStatus: AUTH_REQUIRED_TEST_STATUS,
      errorCode: 401,
      lastError: "INVALID_TOKEN",
      lastErrorAt: new Date().toISOString(),
      "modelLock_kilo-v9": new Date(Date.now() + 60_000).toISOString(),
    })]);

    await clearAccountError(KILO, { _connection: store[0] }, "kilo-v9", { verified: true });

    expect(store[0].authRequired).toBeNull();
    expect(store[0].testStatus).toBe("active");
    expect(store[0].errorCode).toBeNull();
    expect(store[0].lastError).toBeNull();
    expect(store[0].lastErrorAt).toBeNull();
    expect(store[0].backoffLevel).toBe(0);
  });

  it("keeps another model's lock while restoring a verified connection", async () => {
    const otherLock = new Date(Date.now() + 120_000).toISOString();
    resetStore([baseConnection({
      authRequired: true,
      testStatus: AUTH_REQUIRED_TEST_STATUS,
      errorCode: 401,
      modelLock_other: otherLock,
    })]);

    await clearAccountError(KILO, { _connection: store[0] }, "kilo-v9", { verified: true });

    expect(store[0].modelLock_other).toBe(otherLock);
    expect(store[0].authRequired).toBeNull();
  });

  it("clears only model locks on an unverified request success", async () => {
    const otherLock = new Date(Date.now() + 120_000).toISOString();
    resetStore([baseConnection({
      authRequired: true,
      testStatus: AUTH_REQUIRED_TEST_STATUS,
      errorCode: 401,
      lastError: "INVALID_TOKEN",
      "modelLock_kilo-v9": new Date(Date.now() + 5_000).toISOString(),
      modelLock_other: otherLock,
    })]);

    await clearAccountError(KILO, { _connection: store[0] }, "kilo-v9");

    expect(store[0]["modelLock_kilo-v9"]).toBeNull();
    expect(store[0].modelLock_other).toBe(otherLock);
    expect(store[0].authRequired).toBe(true);
    expect(store[0].errorCode).toBe(401);
  });

  it("scopes non-auth error cleanup to a fully recovered connection", async () => {
    resetStore([baseConnection({
      errorCode: 429,
      lastError: "rate limit",
      lastErrorAt: new Date().toISOString(),
      backoffLevel: 3,
    })]);

    await clearAccountError(KILO, { _connection: store[0] }, "kilo-v9");

    expect(store[0].errorCode).toBeNull();
    expect(store[0].lastError).toBeNull();
    expect(store[0].lastErrorAt).toBeNull();
    expect(store[0].backoffLevel).toBe(0);
  });

  it("serializes concurrent success and failure updates", async () => {
    resetStore([baseConnection({
      authRequired: true,
      testStatus: AUTH_REQUIRED_TEST_STATUS,
      errorCode: 401,
      "modelLock_kilo-v9": new Date(Date.now() + 5_000).toISOString(),
    })]);

    await Promise.all([
      clearAccountError(KILO, { _connection: store[0] }, "kilo-v9"),
      markAccountUnavailable(KILO, 429, "rate limit", "kilocode", "kilo-v9"),
    ]);

    expect(store[0].authRequired).toBe(true);
    expect(store[0].errorCode).toBe(429);
  });
});
