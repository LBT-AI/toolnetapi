import { cpSync, existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export function copyStandaloneAssets({ projectRoot = process.cwd(), distDir = process.env.NEXT_DIST_DIR || ".next" } = {}) {
  if (process.env.NEXT_TRACING_ROOT_MODE === "workspace") {
    console.log("[standalone-assets] Skipping workspace-traced CLI build; CLI packaging handles assets");
    return;
  }

  const buildDir = resolve(projectRoot, distDir);
  const standaloneDir = resolve(buildDir, "standalone");

  if (!existsSync(standaloneDir)) {
    console.log(`[standalone-assets] No standalone build found at ${standaloneDir}`);
    return;
  }

  const staticSource = resolve(buildDir, "static");
  const staticDestination = resolve(standaloneDir, distDir, "static");
  if (existsSync(staticSource)) {
    cpSync(staticSource, staticDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied static assets to ${staticDestination}`);
  }

  const publicSource = resolve(projectRoot, "public");
  const publicDestination = resolve(standaloneDir, "public");
  if (existsSync(publicSource)) {
    cpSync(publicSource, publicDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied public assets to ${publicDestination}`);
  }

  // Without it beside server.js the standalone build serves requests unsanitized.
  const serverWrapperSource = resolve(projectRoot, "custom-server.js");
  const serverWrapperDestination = resolve(standaloneDir, "custom-server.js");
  if (existsSync(serverWrapperSource)) {
    cpSync(serverWrapperSource, serverWrapperDestination, { force: true });
    console.log(`[standalone-assets] Copied custom-server.js to ${serverWrapperDestination}`);
  }

  // Copy node-pty native addons into standalone bundle
  const ptyBuildSource = resolve(projectRoot, "node_modules", "node-pty", "build");
  const ptyBuildDestination = resolve(standaloneDir, "node_modules", "node-pty", "build");
  if (existsSync(ptyBuildSource)) {
    let same = false;
    try {
      if (existsSync(ptyBuildDestination) && realpathSync(ptyBuildSource) === realpathSync(ptyBuildDestination)) {
        same = true;
      }
    } catch {
      // ignore
    }
    if (!same) {
      cpSync(ptyBuildSource, ptyBuildDestination, { recursive: true, force: true });
      console.log(`[standalone-assets] Copied node-pty build to ${ptyBuildDestination}`);
    } else {
      console.log(`[standalone-assets] Skipping node-pty build copy (source and destination are identical)`);
    }
  }

  // Ensure connectionStatus.js is included in standalone build (Next.js file tracing may miss it)
  const connectionStatusSource = resolve(projectRoot, "src", "shared", "utils", "connectionStatus.js");
  const connectionStatusDestination = resolve(standaloneDir, "src", "shared", "utils", "connectionStatus.js");
  if (existsSync(connectionStatusSource)) {
    cpSync(connectionStatusSource, connectionStatusDestination, { force: true });
    console.log(`[standalone-assets] Copied connectionStatus.js to ${connectionStatusDestination}`);
  } else {
    console.warn("[standalone-assets] WARNING: connectionStatus.js not found at source, skipping copy");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "copy-standalone-assets.mjs")) {
  copyStandaloneAssets();
}
