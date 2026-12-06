import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  getComboByName: vi.fn(async () => null),
  getProviderNodes: vi.fn(async () => []),
  resolveConnectionProxyConfig: vi.fn(),
  pickProxyPoolId: vi.fn(),
  validateApiKey: vi.fn(async () => true),
  getApiKeys: vi.fn(async () => [{ key: "internal-key", isActive: true }]),
  getConsistentMachineId: vi.fn(async () => "cli-token"),
  auth: {
    getProviderCredentials: vi.fn(),
    markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
    clearAccountError: vi.fn(async () => {}),
    extractApiKey: vi.fn(() => null),
    isValidApiKey: vi.fn(async () => true),
  },
  checkAndRefreshToken: vi.fn(async (_p, c) => c),
  updateProviderCredentials: vi.fn(async () => {}),
  handleChatCore: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  fetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
  getComboByName: mocks.getComboByName,
  getProviderNodes: mocks.getProviderNodes,
  validateApiKey: mocks.validateApiKey,
  getApiKeys: mocks.getApiKeys,
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: mocks.pickProxyPoolId,
}));

vi.mock("@/shared/constants/providers.js", async (importOriginal) => ({
  ...(await importOriginal()),
  FREE_PROVIDERS: {},
  CLI_FREE_PROVIDERS: {},
  resolveProviderId: (p) => p,
}));

vi.mock("@/sse/utils/logger.js", () => mocks.log);
vi.mock("@/sse/services/auth.js", () => mocks.auth);
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: mocks.updateProviderCredentials,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("@/shared/utils/machineId.js", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));

import {
  resolveConnectionStatus,
  getStatusVariant,
  formatStatusTime,
} from "../../src/shared/utils/connectionStatus.js";
import {
  issueTestConnectionToken,
  decodeTestConnectionToken,
  TEST_CONNECTION_HEADER,
} from "../../src/lib/auth/testConnectionToken.js";
import { resolveTestConnection } from "../../src/lib/auth/testConnection.js";
const { getProviderCredentials, clearAccountError } = await vi.importActual("../../src/sse/services/auth.js");
import { pingModelByKind } from "../../src/app/api/models/test/ping.js";
import { handleChat } from "../../src/sse/handlers/chat.js";
import { errorResponse } from "../../open-sse/utils/error.js";

const CONN_A = "conn-a";
const CONN_B = "conn-b";

function conn(id, overrides = {}) {
  return { id, provider: "kilocode", isActive: true, name: id, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = mocks.fetch;
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }));
  mocks.getSettings.mockResolvedValue({ requireApiKey: false, fallbackStrategy: "fill-first", providerStrategies: {} });
  mocks.getProxyPools.mockResolvedValue([]);
  mocks.resolveConnectionProxyConfig.mockResolvedValue({
    connectionProxyEnabled: false, connectionProxyUrl: "", connectionNoProxy: "", proxyPoolId: null, vercelRelayUrl: "",
  });
  mocks.getProviderConnections.mockResolvedValue([conn(CONN_A), conn(CONN_B)]);
  mocks.getProviderConnectionById.mockImplementation(async (id) => (id === CONN_A ? conn(CONN_A) : null));
  mocks.auth.getProviderCredentials.mockResolvedValue({ connectionId: CONN_A, connectionName: CONN_A, providerSpecificData: {} });
  mocks.handleChatCore.mockResolvedValue({
    success: true,
    response: new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
});

describe("connection status display", () => {
  it("keeps re-auth-required visible after the cooldown expires", () => {
    const status = resolveConnectionStatus(conn(CONN_A, {
      authRequired: true,
      testStatus: "unavailable",
      errorCode: 401,
      lastError: "INVALID_TOKEN",
      lastErrorAt: "2026-12-01T00:00:00.000Z",
      modelLock_kilo_v9: "2026-12-01T00:02:00.000Z",
    }));
    expect(status.key).toBe("re-auth-required");
    expect(status.label).toBe("re-auth required");
    expect(status.errorIsCurrent).toBe(true);
    expect(getStatusVariant(true, status.key)).toBe("error");
  });

  it("reports rate limited while a model lock is active, then clears after validation", () => {
    const limited = resolveConnectionStatus(conn(CONN_A, {
      testStatus: "active", errorCode: 429, lastError: "rate limit", modelLock_kilo_v9: "2999-01-01T00:00:00.000Z",
    }));
    expect(limited.key).toBe("rate-limited");
    expect(getStatusVariant(true, limited.key)).toBe("warning");

    const recovered = resolveConnectionStatus(conn(CONN_A, {
      testStatus: "active", lastValidatedAt: "2026-12-06T00:00:00.000Z", modelLock_kilo_v9: "2020-01-01T00:00:00.000Z",
    }));
    expect(recovered.key).toBe("active");
    expect(formatStatusTime(recovered.key && "2026-12-06T00:00:00.000Z")).toBeTruthy();
  });

  it("marks a 404 as model unavailable and distinguishes historical errors", () => {
    expect(resolveConnectionStatus(conn(CONN_A, { errorCode: 404, testStatus: "active" })).key)
      .toBe("model-unavailable");

    const historical = resolveConnectionStatus(conn(CONN_A, {
      testStatus: "active", lastError: "old failure", lastErrorAt: "2026-12-01T00:00:00.000Z",
      lastValidatedAt: "2026-12-05T00:00:00.000Z",
    }));
    expect(historical.key).toBe("active");
    expect(historical.errorIsCurrent).toBe(false);
  });

  it("reports unverified and disabled separately", () => {
    expect(resolveConnectionStatus(conn(CONN_A, { testStatus: "unknown" })).key).toBe("unverified");
    expect(resolveConnectionStatus(conn(CONN_A, { isActive: false, testStatus: "active" })).key).toBe("disabled");
  });
});

describe("test connection token", () => {
  it("issues and verifies a provider-bound token, rejecting tampering and expiry", () => {
    const token = issueTestConnectionToken(CONN_A, "kilocode", Date.now() + 60_000);
    expect(decodeTestConnectionToken(token)).toMatchObject({ connectionId: CONN_A, provider: "kilocode" });
    expect(decodeTestConnectionToken(`${token}tampered`)).toBeNull();
    expect(decodeTestConnectionToken(issueTestConnectionToken(CONN_A, "kilocode", Date.now() - 1))).toBeNull();
  });

  it("rejects a raw connectionId supplied by a public caller", async () => {
    const request = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { [TEST_CONNECTION_HEADER]: CONN_B },
    });
    const result = await resolveTestConnection(request, "kilocode");
    expect(result.error.status).toBe(401);
    expect(result.credentialsOptions).toBeUndefined();
  });

  it("accepts a signed token only for an existing active connection of that provider", async () => {
    const token = issueTestConnectionToken(CONN_A, "kilocode");
    const request = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { [TEST_CONNECTION_HEADER]: token },
    });
    expect(await resolveTestConnection(request, "kilocode")).toMatchObject({
      active: true,
      connectionId: CONN_A,
      credentialsOptions: { preferredConnectionId: CONN_A, strictConnectionId: true },
    });
    expect((await resolveTestConnection(request, "openai")).error.status).toBe(401);
  });
});

describe("pinned credential selection", () => {
  it("never falls back from connection A to connection B", async () => {
    const credentials = await getProviderCredentials("kilocode", null, "kilo-v9", {
      preferredConnectionId: CONN_A,
      strictConnectionId: true,
    });
    expect(credentials.id || credentials.connectionId).toBe(CONN_A);
  });

  it("returns a marker instead of another account when the pinned one is unavailable", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      conn(CONN_A, { authRequired: true }),
      conn(CONN_B),
    ]);
    const credentials = await getProviderCredentials("kilocode", null, "kilo-v9", {
      preferredConnectionId: CONN_A,
      strictConnectionId: true,
    });
    expect(credentials).toMatchObject({ connectionUnavailable: true, status: 401 });
  });

  it("keeps ordinary (non-test) pool selection unchanged", async () => {
    const credentials = await getProviderCredentials("kilocode", null, "kilo-v9");
    expect(credentials.id || credentials.connectionId).toBe(CONN_A);
  });
});

describe("validation cleanup", () => {
  it("stamps lastValidatedAt and clears only the validated connection's errors", async () => {
    const store = [
      conn(CONN_A, { authRequired: true, testStatus: "auth-required", errorCode: 401, lastError: "INVALID_TOKEN", lastErrorAt: "2026-12-01T00:00:00.000Z" }),
      conn(CONN_B, { provider: "opencode", authRequired: true, errorCode: 401, lastError: "keep me" }),
    ];
    mocks.getProviderConnections.mockImplementation(async () => store.map((c) => ({ ...c })));
    mocks.updateProviderConnection.mockImplementation(async (id, data) => {
      const target = store.find((c) => c.id === id);
      if (target) Object.assign(target, data);
      return target;
    });

    await clearAccountError(CONN_A, { _connection: store[0] }, null, { verified: true });

    expect(store[0]).toMatchObject({ authRequired: null, testStatus: "active", errorCode: null, lastError: null, lastErrorAt: null });
    expect(store[0].lastValidatedAt).toBeTruthy();
    expect(store[1]).toMatchObject({ authRequired: true, errorCode: 401, lastError: "keep me" });
  });
});

describe("isolated model test requests", () => {
  function makeRequest(token = null) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers[TEST_CONNECTION_HEADER] = token;
    return new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "kilocode/kilo-v9", messages: [{ role: "user", content: "hi" }] }),
    });
  }

  it("forwards the signed pin, never a raw connectionId, on model probes", async () => {
    const token = issueTestConnectionToken(CONN_A, "kilocode");
    await pingModelByKind("kilocode/kilo-v9", "llm", "http://localhost", token);

    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toContain("/api/v1/chat/completions");
    expect(init.headers[TEST_CONNECTION_HEADER]).toBe(token);
    expect(init.headers["x-connection-id"]).toBeUndefined();
  });

  it("uses only the pinned connection and returns 404 without touching other connections", async () => {
    const token = issueTestConnectionToken(CONN_A, "kilocode");
    mocks.handleChatCore.mockResolvedValue({
      success: false,
      status: 404,
      error: "model kilo-v9 not found",
      response: errorResponse(404, "model kilo-v9 not found", "model_not_found"),
    });

    const response = await handleChat(makeRequest(token));
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe("model_not_found");
    expect(mocks.auth.getProviderCredentials).toHaveBeenCalledWith(
      "kilocode",
      expect.any(Set),
      "kilo-v9",
      expect.objectContaining({ preferredConnectionId: CONN_A, strictConnectionId: true })
    );
    expect(mocks.auth.markAccountUnavailable).not.toHaveBeenCalled();
    expect(mocks.auth.clearAccountError).not.toHaveBeenCalled();
    expect(mocks.auth.getProviderCredentials).toHaveBeenCalledTimes(1);
  });

  it("a 401 token error is reported but does not mark any account active", async () => {
    const token = issueTestConnectionToken(CONN_A, "kilocode");
    mocks.handleChatCore.mockResolvedValue({
      success: false,
      status: 401,
      error: "INVALID_TOKEN",
      response: errorResponse(401, "INVALID_TOKEN"),
    });

    const response = await handleChat(makeRequest(token));
    expect(response.status).toBe(401);
    expect(mocks.auth.markAccountUnavailable).not.toHaveBeenCalled();
    expect(mocks.auth.clearAccountError).not.toHaveBeenCalled();
  });

  it("rejects a forged pin before any credential lookup", async () => {
    const response = await handleChat(makeRequest("forged.token"));
    expect(response.status).toBe(401);
    expect(mocks.auth.getProviderCredentials).not.toHaveBeenCalled();
  });
});
