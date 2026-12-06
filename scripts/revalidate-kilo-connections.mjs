#!/usr/bin/env node
/**
 * Kilo connection revalidation script.
 * Uses Task 2 isolated validation: issues short-lived HMAC pin, validates
 * a single connection without fallback, and only clears errors on verified
 * success. Dry-run by default (use --apply to persist changes).
 */
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { argv } from "process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");

async function main() {
  const apply = argv.includes("--apply");
  const dryRun = !apply;
  const concurrency = Number(argv.find((a) => a.startsWith("--concurrency="))?.split("=")[1] ?? 2);
  const maxRetries = Number(argv.find((a) => a.startsWith("--max-retries="))?.split("=")[1] ?? 1);
  const help = argv.includes("--help") || argv.includes("-h");

  if (help) {
    console.log(`
Usage: node scripts/revalidate-kilo-connections.mjs [options]
  --apply              Actually persist changes (default: dry-run)
  --concurrency=N      Max concurrent validations (default: 2)
  --max-retries=N      Retries on transient failures (default: 1)
  --help, -h           Show this help

Reads connections from localDb, validates only kilocode/kilo-gateway
connections that are NOT in authRequired/401/403 state. Uses isolated
HMAC pin validation (Task 2). Only clears errors on verified success.
Respects Retry-After headers and caps concurrency.
`);
    return;
  }

  console.log(`\n🔍 Kilo connection revalidation ${dryRun ? "(DRY-RUN)" : "(APPLY)"}`);
  console.log(`   concurrency: ${concurrency}, maxRetries: ${maxRetries}\n`);

  // Lazy imports to avoid circular deps
  const { getProviderConnections, updateProviderConnection } = await import(`${ROOT}/src/lib/localDb.js`);
  const { resolveTestConnection } = await import(`${ROOT}/src/lib/auth/testConnection.js`);
  const { issueTestConnectionToken } = await import(`${ROOT}/src/lib/auth/testConnectionToken.js`);
  const { clearAccountError } = await import(`${ROOT}/src/sse/services/auth.js`);
  const { pingModelByKind } = await import(`${ROOT}/src/app/api/models/test/ping.js`);
  const { parseRetryAfterMs } = await import(`${ROOT}/open-sse/config/errorConfig.js`);

  // Load all kilo connections
  const allConns = await getProviderConnections({ isActive: true });
  const kiloConns = allConns.filter((c) => c.provider === "kilocode" || c.provider === "kilo-gateway");
  console.log(`Found ${kiloConns.length} active Kilo connections (kilocode + kilo-gateway)`);

  // Categorize
  const authRequiredConns = [];
  const eligibleConns = [];

  for (const c of kiloConns) {
    if (c.authRequired === true || c.testStatus === "auth-required" || c.errorCode === 401 || c.errorCode === 403) {
      authRequiredConns.push(c);
    } else {
      eligibleConns.push(c);
    }
  }

  console.log(`  - ${authRequiredConns.length} connections in authRequired/401/403 state (will SKIP)`);
  console.log(`  - ${eligibleConns.length} connections eligible for revalidation\n`);

  if (eligibleConns.length === 0) {
    console.log("No eligible connections to validate.");
    return;
  }

  // Concurrency queue
  const queue = [...eligibleConns];
  const active = new Set();
  const results = [];

  async function runNext() {
    if (queue.length === 0) return;
    const conn = queue.shift();
    active.add(conn.id);

    try {
      const result = await validateConnection(conn);
      results.push({ conn, ...result });
    } catch (err) {
      results.push({ conn, ok: false, error: err.message, fatal: true });
    } finally {
      active.delete(conn.id);
      runNext();
    }
  }

  async function validateConnection(conn) {
    const pinToken = issueTestConnectionToken(conn.id, conn.provider);
    if (!pinToken) return { ok: false, error: "Failed to issue pin token" };

    let lastErr = null;
    for (let attempt = 0; attempt <= 1; attempt++) {
      // Try a small probe (chat/completions) to verify the connection works
      try {
        const probeRes = await pingModelByKind(`${conn.provider}/test-model`, "llm", "http://localhost", pinToken);
        if (probeRes.ok) {
          // Verified success
          if (!dryRun) {
            const validatedAt = new Date().toISOString();
            await clearAccountError(conn.id, { _connection: conn }, null, { verified: true });
            await updateProviderConnection(conn.id, { lastValidatedAt: validatedAt });
          }
          return { ok: true, verified: true, validatedAt: new Date().toISOString() };
        }
        lastErr = `probe status ${probeRes.status}: ${probeRes.error}`;
        if (probeRes.status === 429 && probeRes.retryAfterSec) {
          const waitMs = parseRetryAfterMs(probeRes.retryAfterSec);
          console.log(`  ⏳ ${conn.id.slice(0,8)} rate limited, waiting ${waitMs}ms`);
          await new Promise((r) => setTimeout(r, waitMs));
          continue; // retry after wait
        }
      } catch (e) {
        lastErr = e.message;
      }
    }
    return { ok: false, error: lastErr };
  }

  // Start workers
  const workers = Array.from({ length: concurrency }, () => runNext());
  await Promise.all(workers);

  // Summary
  const verified = results.filter((r) => r.ok && r.verified).length;
  const failed = results.filter((r) => !r.ok).length;
  const skipped = authRequiredConns.length;

  console.log("\n📊 Summary:");
  console.log(`  Verified (cleared errors): ${verified}`);
  console.log(`  Failed (kept errors):      ${failed}`);
  console.log(`  Skipped (authRequired):    ${skipped}`);
  console.log(`  Total connections:         ${kiloConns.length}`);

  if (dryRun) {
    console.log("\n⚠️  DRY-RUN: No changes persisted. Re-run with --apply to apply changes.");
  }

  // Print failures for review
  const failures = results.filter((r) => !r.ok);
  if (failures.length) {
    console.log("\n❌ Failures:");
    for (const r of failures) {
      console.log(`  - ${r.conn.id.slice(0,8)} (${r.conn.provider}): ${r.error}`);
    }
  }
}

main().catch((e) => {
  console.error("❌ Fatal error:", e);
  process.exit(1);
});