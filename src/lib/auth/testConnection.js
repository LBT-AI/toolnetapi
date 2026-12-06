import { getProviderConnectionById } from "@/lib/localDb";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { TEST_CONNECTION_HEADER, decodeTestConnectionToken } from "./testConnectionToken.js";

/**
 * Resolve a server-issued test pin from the request. Returns either an error
 * (invalid/forged token, wrong provider, missing/disabled connection) or a
 * strict credential-selection option that must never fall back to another
 * connection.
 */
export async function resolveTestConnection(request, provider) {
  const token = request?.headers?.get?.(TEST_CONNECTION_HEADER);
  if (!token) return { active: false, credentialsOptions: {} };

  const payload = decodeTestConnectionToken(token);
  if (!payload) {
    return { active: false, error: { status: 401, message: "Invalid test connection token" } };
  }

  const expectedProvider = resolveProviderId(provider);
  if (payload.provider !== expectedProvider) {
    return { active: false, error: { status: 401, message: "Test connection token does not match this provider" } };
  }

  const connection = await getProviderConnectionById(payload.connectionId);
  if (!connection) {
    return { active: false, error: { status: 404, message: "Test connection not found" } };
  }
  if (connection.provider !== expectedProvider) {
    return { active: false, error: { status: 401, message: "Test connection token does not match this connection" } };
  }
  if (connection.isActive === false) {
    return { active: false, error: { status: 403, message: "Test connection is disabled" } };
  }

  return {
    active: true,
    connectionId: payload.connectionId,
    credentialsOptions: {
      preferredConnectionId: payload.connectionId,
      strictConnectionId: true,
    },
  };
}
