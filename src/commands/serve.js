const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fssync = require("node:fs");
const cp = require("node:child_process");

const { resolveTrackerPaths } = require("../lib/tracker-paths");
const {
  createLocalApiHandler,
  normalizeLocalHostAlias,
  parseLocalHosts,
  resolveQueuePath,
} = require("../lib/local-api");
const { ensurePricingLoaded } = require("../lib/pricing");
const { serveStaticFile } = require("../lib/static-server");
const { openInBrowser } = require("../lib/browser-auth");
const { maybeShowStarCta } = require("../lib/star-cta");

const DEFAULT_PORT = 7680;
// Windows Delivery Optimization (DoSvc) listens on 0.0.0.0:7680 on virtually
// every Windows host. Under WSL2 NAT networking the in-WSL bind succeeds (the
// conflict lives on the Windows side of the loopback), but the Windows
// browser reaches DoSvc instead of the dashboard, which accepts the TCP
// connection and drops the HTTP request (#267). The in-WSL "port busy → try
// next" fallback can't see this, so WSL starts one port up by default.
const WSL_DEFAULT_PORT = 7681;
const DEFAULT_MAX_PORT_ATTEMPTS = 20;
const NPM_PACKAGE_NAME = "tokentracker-cli";
const CURRENT_PACKAGE_VERSION = (() => {
  try {
    const manifest = JSON.parse(
      fssync.readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8"),
    );
    return typeof manifest?.version === "string" ? manifest.version.trim() : "";
  } catch (_e) {
    return "";
  }
})();
const LOCAL_BIND_HOST = "127.0.0.1";
const NATIVE_BACKGROUND_SYNC_INTERVAL_MS = 60_000;
const STATIC_ASSET_EXTENSIONS = new Set([
  ".css",
  ".gif",
  ".html",
  ".ico",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".mjs",
  ".png",
  ".svg",
  ".ttf",
  ".txt",
  ".webmanifest",
  ".webp",
  ".woff",
  ".woff2",
  ".xml",
]);

function buildPortInUseHint(port, { replace = true } = {}) {
  const retryFlags = replace
    ? `--port ${port + 1}`
    : `--port ${port + 1} --no-replace`;
  const suffix = replace ? "after cleanup" : "and --no-replace does not evict the listener";
  return `Port ${port} is still in use ${suffix}. Try: npx ${NPM_PACKAGE_NAME} serve ${retryFlags}\n`;
}

function isPortUnavailableError(error) {
  return error?.code === "EADDRINUSE" || error?.code === "EACCES" || error?.code === "EPERM";
}

function getLocalServerUrl(port) {
  return `http://${LOCAL_BIND_HOST}:${port}`;
}

async function cmdServe(argv) {
  const opts = parseArgs(argv);

  // An explicit port may already belong to this exact installation (for
  // example a duplicate CLI launch or a native wake/retry). Detect that before
  // init/sync/runtime repair so the duplicate is a true no-op.
  if (opts.portExplicit && opts.replace !== false && await isHealthySameInstallation(opts.port)) {
    writeHealthyDuplicateNotice(opts.port);
    return;
  }

  // Resolve paths early so the HTTP listener can bind before first-run init.
  // Native hosts (Windows especially) probe health with a hard deadline; if we
  // block on init+first-sync before listen, that deadline kills the child and
  // the setup never commits cursors.json (#961).
  const { trackerDir, binDir } = await resolveTrackerPaths();

  // All runtime maintenance and initial sync run after listen. The dashboard
  // is served from this package, not the hook runtime installed in trackerDir.
  const needsFirstRunSetup = !fssync.existsSync(path.join(trackerDir, "cursors.json"));

  // Resolve paths
  const queuePath = resolveQueuePath();
  const dashboardDir = resolveDashboardDir();

  // 2.1 Refresh LiteLLM pricing data in the background. The seed snapshot is
  //     already loaded synchronously at require-time, so cost calculation is
  //     functional right now; ensurePricingLoaded() only upgrades to fresh
  //     disk cache or upstream data. Awaiting it here would block startup
  //     for the full 10s fetch timeout when offline / behind a firewall.
  const { cacheDir } = await resolveTrackerPaths();
  ensurePricingLoaded({ cachePath: path.join(cacheDir, "pricing.json") }).catch(
    (e) => process.stdout.write(`Pricing refresh warning: ${e?.message || e}\n`),
  );

  if (!dashboardDir) {
    process.stderr.write(
      [
        "Dashboard not found.",
        "",
        "If you cloned the repo, run:",
        "  cd dashboard && npm run build",
        "",
        "If you installed via npm, the package may be missing dashboard/dist/.",
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  // 3. Create handler
  const handleApi = createLocalApiHandler({
    queuePath,
    // Snapshot the package version at process start. If this installation is
    // upgraded in place while an old server is still alive, that old process
    // keeps reporting its old runtime version instead of reading the new
    // package.json from disk.
    serverVersion: CURRENT_PACKAGE_VERSION,
    localHosts: opts.localHostsExplicit ? opts.localHosts : null,
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (!handleApi.isAllowedRequestHost(req.headers)) {
        res.writeHead(403, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ code: "untrusted_host", error: "Host not allowed." }));
        return;
      }
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      // CORS preflight
      if (req.method === "OPTIONS" && !url.pathname.startsWith("/api/auth/")) {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        });
        res.end();
        return;
      }

      // API routes
      if (
        url.pathname.startsWith("/functions/")
        || url.pathname.startsWith("/api/")
        || url.pathname.startsWith("/proxy/")
      ) {
        const handled = await handleApi(req, res, url);
        if (handled) return;
      }

      // Static files
      const acceptEncoding = req.headers["accept-encoding"] || "";
      const served = await serveStaticFile(dashboardDir, url.pathname, res, { localRuntimeConfig: true, acceptEncoding });
      if (served) return;

      // SPA fallback
      if (shouldServeSpaFallback(req, url)) {
        await serveStaticFile(dashboardDir, "/index.html", res, { localRuntimeConfig: true, acceptEncoding });
        return;
      }

      sendNotFound(res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal Server Error");
      }
    }
  });

  // 4. Listen. Default startup follows README behavior and picks the next
  // available port; an explicit --port/PORT remains strict.
  if (opts.wslDefaultPort) {
    process.stdout.write(
      `Running under WSL: using port ${opts.port} (7680 is held by the Windows Delivery Optimization service on the host — see issue #267). Pass --port to override.\n`,
    );
  }
  let port;
  try {
    port = await listenOnAvailablePort(server, opts.port, {
      allowFallback: !opts.portExplicit,
      ensurePortFreeFn: opts.portExplicit && opts.replace !== false ? ensurePortFree : null,
      onRetry: (failedPort) => {
        process.stdout.write(`Port ${failedPort} unavailable, trying ${failedPort + 1}...\n`);
      },
    });
  } catch (e) {
    if (isPortUnavailableError(e)) {
      process.stderr.write(buildPortInUseHint(opts.port, opts));
    } else {
      process.stderr.write(`Server error: ${e.message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  {
    const url = getLocalServerUrl(port);
    process.stdout.write(
      [
        "",
        `  tokentracker dashboard running at:`,
        "",
        `    ${url}`,
        "",
        `  Data: ${queuePath}`,
        `  Press Ctrl+C to stop.`,
        "",
      ].join("\n"),
    );

    if (opts.open) {
      openInBrowser(url);
    }
  }

  void require("../lib/update-notice").printUpdateNotice({ trackerDir });

  // A large Windows runtime copy can take tens of seconds. Health probes and
  // the dashboard must already work while maintenance is in progress.
  try {
    const { installLocalTrackerApp, repairRuntimeIntegrations } = require("./init");
    await installLocalTrackerApp({ appDir: path.join(trackerDir, "app") });
    const repairResult = await repairRuntimeIntegrations({ trackerDir, binDir, safeMode: true });
    for (const warning of repairResult?.warnings || []) {
      process.stdout.write(
        `Runtime integration repair warning (${warning.integration}): ${warning.error}\n`,
      );
    }
  } catch (e) {
    process.stdout.write(`Runtime refresh warning: ${e?.message || e}\n`);
  }

  if (opts.sync && !needsFirstRunSetup) {
    process.stdout.write("Syncing local data...\n");
    try {
      const { cmdSync } = require("./sync");
      await cmdSync(["--auto"]);
      process.stdout.write("Sync done.\n");
    } catch (e) {
      process.stdout.write(`Sync warning: ${e?.message || e}\n`);
    }
  }

  // First-time setup AFTER the listener is accepting health probes. Init still
  // runs inline (including first sync) so the dashboard fills in, but native
  // hosts can mark the server Running without racing that sync (#961).
  if (needsFirstRunSetup) {
    process.stdout.write("First time? Setting up Token Tracker...\n\n");
    try {
      const { cmdInit } = require("./init");
      await cmdInit(["--yes"]);
    } catch (e) {
      process.stdout.write(`Init warning: ${e?.message || e}\n`);
    }
  }

  await maybeShowStarCta({ trackerDir });

  // Warm the local sessions sidecar and default browser payload after startup
  // maintenance + initial sync complete so opening the Sessions tab hits memory
  // without contending with the startup sync pass.
  if (process.env.TOKENTRACKER_DISABLE_SESSIONS_PREWARM !== "1" && typeof handleApi.warmSessionsCache === "function") {
    setTimeout(() => {
      handleApi.warmSessionsCache().catch(() => {});
    }, 500).unref();
  }

  // Opt-in Ollama usage proxy (`tracker ollama-proxy enable`); idle until enabled.
  const ollamaProxy = startConfiguredOllamaProxy(trackerDir);

  // The Windows desktop app keeps this server alive even when the dashboard
  // window is closed. Provider hooks are the fast path, but they can be removed
  // by a tool update or skipped by a provider. Scan every local source once a
  // minute as a bounded fallback so the queue cannot remain stale indefinitely.
  // `--no-sync` still skips the blocking startup sync; this periodic pass is
  // Windows-only and uses the lightweight local mode (no cloud upload, Cursor
  // network request, or deep Codex archive scan). The macOS app owns its own
  // wake-aware refresh loop; running both loops made sync.lock nearly
  // continuous and starved provider notify syncs.
  const nativeBackgroundSync = startNativeBackgroundSync({
    onError: (e) =>
      process.stdout.write(`Background local sync warning: ${e?.message || e}\n`),
  });

  // Anonymous daily heartbeat (see src/lib/telemetry.js for the privacy
  // contract). Fire-and-forget at startup, then re-checked every 6 hours so
  // long-lived embedded-app servers still count on later days; the shared
  // 24h throttle state guarantees at most one send per day.
  {
    const { maybeSendHeartbeat } = require("../lib/telemetry");
    const { trackerDir: heartbeatTrackerDir } = await resolveTrackerPaths();
    const sendHeartbeat = () =>
      maybeSendHeartbeat({ trackerDir: heartbeatTrackerDir }).catch(() => {});
    sendHeartbeat();
    setInterval(sendHeartbeat, 6 * 60 * 60 * 1000).unref();
  }

  server.on("error", (e) => {
    process.stderr.write(`Server error: ${e.message}\n`);
    process.exitCode = 1;
  });

  // 5. Graceful shutdown
  const shutdown = () => {
    process.stdout.write("\nShutting down...\n");
    nativeBackgroundSync?.stop();
    ollamaProxy?.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep process alive
  await new Promise(() => {});
}

function startNativeBackgroundSync({
  appShell = process.env.TOKENTRACKER_APP_SHELL,
  nativeSyncOwner = process.env.TOKENTRACKER_NATIVE_SYNC_OWNER,
  intervalMs = NATIVE_BACKGROUND_SYNC_INTERVAL_MS,
  runSync,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onError = () => {},
} = {}) {
  const normalizedShell = String(appShell || "").trim().toLowerCase();
  if (normalizedShell !== "windows") return null;
  // The Windows tray host owns its five-minute background sync timer and
  // receives completion events for the UI. Running this server-side fallback
  // as well creates two independent sync producers that contend on sync.lock,
  // leaving refreshes stale and needlessly expensive.
  if (String(nativeSyncOwner || "").trim().toLowerCase() === "windows-host") return null;

  // Run the periodic fallback sync in a child process, not in-process:
  // several provider parsers read SQLite databases via execFileSync, which
  // would otherwise freeze this server's event loop (and every dashboard
  // endpoint) once a minute. sync.lock is file-based, so the child contends
  // with hook-fired syncs exactly like an in-process run did.
  const sync = runSync || ((args, { env } = {}) => new Promise((resolve, reject) => {
    const child = cp.spawn(
      process.execPath,
      [path.join(__dirname, "..", "..", "bin", "tracker.js"), "sync", ...args],
      { stdio: ["ignore", "ignore", "inherit"], windowsHide: true, env },
    );
    child.unref();
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`background sync exited with ${code ?? `signal ${signal}`}`));
      }
    });
  }));
  let inFlight = null;
  const run = () => {
    if (inFlight) return inFlight;
    // WSL UNC metadata probes can wake WSLg and create an invisible msrdc
    // RemoteApp window that steals focus. This one-minute fallback owns native
    // local freshness only; explicit/manual syncs and provider hooks retain the
    // user's configured WSL mode.
    const backgroundEnv = {
      ...process.env,
      TOKENTRACKER_WSL_MODE: "native-only",
    };
    const pending = Promise.resolve()
      .then(() => sync(["--auto", "--background", "--all-local-sources"], { env: backgroundEnv }))
      .catch((error) => {
        try { onError(error); } catch (_e) {}
      })
      .finally(() => {
        if (inFlight === pending) inFlight = null;
      });
    inFlight = pending;
    return pending;
  };

  const timer = setIntervalFn(() => {
    void run();
  }, intervalMs);
  timer?.unref?.();

  return {
    run,
    stop() {
      clearIntervalFn(timer);
    },
  };
}

// `-sTCP:LISTEN` matters: `lsof -i tcp:<port>` matches any socket with that
// port as its LOCAL *or* REMOTE endpoint, so without it a browser merely
// connected to the dashboard is reported alongside the server that owns it.
function findPidOnPort(port) {
  try {
    const out = cp.execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const pids = out.trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    return pids;
  } catch (_e) {
    return [];
  }
}

function readProcessCommand(pid) {
  try {
    return cp
      .execFileSync("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 5000,
      })
      .trim();
  } catch (_e) {
    return "";
  }
}

// A TokenTracker server is always `node <somewhere>/bin/<entry> serve`: either
// the real script (npm global, embedded desktop runtime, repo checkout) or one
// of the published npm bin shims, which `ps` reports by the shim path rather
// than the resolved script. Requiring the `bin/` component keeps an unrelated
// `node /srv/other/tracker.js serve` from looking like ours.
const TRACKER_ENTRY_RE = new RegExp(
  String.raw`(?:^|[\\/])\.?bin[\\/](?:tracker\.js|tokentracker-cli|tokentracker-tracker|tokentracker|tracker)$`,
  "i",
);
const NODE_EXECUTABLE_RE = /(?:^|[\\/])node(?:\.exe)?$/i;
// Every `serve` token that could be the subcommand rather than part of a path.
const SERVE_BOUNDARY_RE = /\s+serve(?=\s|$)/g;

// The tracker entry path a `node ... serve` command would run, or null.
//
// `ps -o command=` joins argv with spaces and drops all quoting, so the script
// path is only delimited by the `serve` argument after it -- splitting on
// whitespace would reject an install under `~/Token Tracker/`. But `serve` can
// occur inside the install path too, so every boundary is tried and the one
// whose prefix is actually a tracker entry wins; taking the first would parse
// `~/my serve dir/bin/tracker.js` as `~/my`.
function parseServeScriptPath(command) {
  const value = String(command || "").replaceAll("\0", " ").trim();
  if (!value) return null;

  const firstToken = /^\S+(?=\s)/.exec(value)?.[0];
  let executable = null;
  // ps also removes quoting from the executable itself (TokenTracker Dev.app).
  // Prefer the longest existing Node-file prefix: splitting at the first space
  // loses the real executable, while blindly consuming through a later "node"
  // argument could misidentify a non-Node process. Directories do not qualify.
  const boundaries = [...value.matchAll(/\s+/g)];
  for (let i = boundaries.length - 1; i >= 0; i--) {
    const prefix = value.slice(0, boundaries[i].index);
    const candidate = prefix.replace(/^(["'])(.*)\1$/, "$2");
    if (!NODE_EXECUTABLE_RE.test(candidate)) continue;
    try {
      if (!fssync.statSync(candidate).isFile()) continue;
      executable = prefix;
      break;
    } catch (_e) { /* Unreadable/missing prefixes are not an identity proof. */ }
  }
  // Retain bare `node` and the existing no-space command forms. Spaced paths
  // have no such fallback: without a real file they remain unverified.
  if (!executable && firstToken && NODE_EXECUTABLE_RE.test(firstToken)) executable = firstToken;
  if (!executable) return null;
  const rest = value.slice(executable.length);

  SERVE_BOUNDARY_RE.lastIndex = 0;
  for (let match = SERVE_BOUNDARY_RE.exec(rest); match; match = SERVE_BOUNDARY_RE.exec(rest)) {
    const candidate = rest
      .slice(0, match.index)
      .trim()
      .replace(/^["']/, "")
      .replace(/["']$/, "");
    if (TRACKER_ENTRY_RE.test(candidate)) return candidate;
  }
  return null;
}

// How far above the entry script a package.json may sit. `bin/tracker.js` puts
// it one level up; the npm bin shims resolve into
// `node_modules/<pkg>/bin/tracker.js`, which is the same shape.
const TRACKER_PACKAGE_SEARCH_DEPTH = 3;

function isTrackerPackageRoot(dir) {
  try {
    const manifest = JSON.parse(fssync.readFileSync(path.join(dir, "package.json"), "utf8"));
    return manifest?.name === NPM_PACKAGE_NAME;
  } catch (_e) {
    return false;
  }
}

function normalizePackageRoot(dir) {
  try {
    return fssync.realpathSync(dir);
  } catch (_e) {
    return path.resolve(dir);
  }
}

const CURRENT_PACKAGE_ROOT = normalizePackageRoot(path.resolve(__dirname, "..", ".."));

// The path shape alone is not identifying: plenty of unrelated projects ship a
// `bin/tracker.js`, and matching on that would signal one of them. Resolve the
// script and require a real `${NPM_PACKAGE_NAME}` package around it.
//
// Return the resolved package root as well as proving identity. A healthy
// TokenTracker from another installation is still stale from the perspective
// of a newly launched bundled/native copy and must be replaceable.
//
// Fails closed. A server whose script cannot be resolved -- deleted, or in a
// mount namespace this process cannot read -- is left alone, so the worst case
// is a failed bind rather than a killed stranger.
function resolveTokenTrackerPackageRoot(command) {
  const script = parseServeScriptPath(command);
  if (!script) return null;

  let resolved;
  try {
    resolved = fssync.realpathSync(script);
  } catch (_e) {
    return null;
  }

  let dir = path.dirname(path.dirname(resolved));
  for (let depth = 0; depth < TRACKER_PACKAGE_SEARCH_DEPTH; depth++) {
    if (isTrackerPackageRoot(dir)) return normalizePackageRoot(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isTokenTrackerServeCommand(command) {
  return Boolean(resolveTokenTrackerPackageRoot(command));
}

async function isHealthyTokenTrackerServer(port, expectedVersion = CURRENT_PACKAGE_VERSION) {
  if (!expectedVersion) return false;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const req = http.get(
        "http://127.0.0.1:" + port + "/api/local-auth",
        { timeout: 1500 },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            finish(false);
            return;
          }

          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
            if (body.length > 4096) {
              req.destroy();
              finish(false);
            }
          });
          res.on("end", () => {
            try {
              const payload = JSON.parse(body);
              finish(payload?.serverVersion === expectedVersion);
            } catch (_e) {
              finish(false);
            }
          });
          res.on("error", () => finish(false));
        },
      );
      req.on("error", () => finish(false));
      req.on("timeout", () => {
        req.destroy();
        finish(false);
      });
    });
  } catch (_e) {
    return false;
  }
}

function tokenTrackerTargetsOnPort(port) {
  const self = process.pid;
  return findPidOnPort(port)
    .filter((pid) => pid !== self)
    .map((pid) => ({
      pid,
      packageRoot: resolveTokenTrackerPackageRoot(readProcessCommand(pid)),
    }))
    .filter((target) => target.packageRoot);
}

async function isHealthySameInstallation(port, currentPackageRoot = CURRENT_PACKAGE_ROOT) {
  const expectedRoot = normalizePackageRoot(currentPackageRoot);
  const hasSameInstallation = tokenTrackerTargetsOnPort(port)
    .some((target) => target.packageRoot === expectedRoot);
  return hasSameInstallation && await isHealthyTokenTrackerServer(port);
}

function writeHealthyDuplicateNotice(port) {
  process.stdout.write(
    `TokenTracker is already active and healthy on port ${port}. Exiting duplicate server smoothly.\n`,
  );
}

async function ensurePortFree(
  port,
  {
    currentPackageRoot = CURRENT_PACKAGE_ROOT,
    exitFn = (code) => process.exit(code),
  } = {},
) {
  const targets = tokenTrackerTargetsOnPort(port);
  if (targets.length === 0) return;

  // Reuse only a healthy server from this exact installation. Another
  // TokenTracker package may be an older global/native bundle; the desktop apps
  // intentionally replace those so an update cannot keep serving stale code.
  const expectedRoot = normalizePackageRoot(currentPackageRoot);
  if (
    targets.some((target) => target.packageRoot === expectedRoot)
    && await isHealthyTokenTrackerServer(port)
  ) {
    writeHealthyDuplicateNotice(port);
    exitFn(0);
    return;
  }

  process.stdout.write(`Stopping previous server on port ${port} (pid ${targets.map((target) => target.pid).join(", ")})...\n`);
  for (const { pid } of targets) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (_e) {}
  }

  // Wait briefly for port to free up
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (findPidOnPort(port).length === 0) return;
  }

  // Re-check identity before escalating: the pid may have exited during the
  // wait above and been recycled by an unrelated process.
  for (const { pid } of targets) {
    if (!isTokenTrackerServeCommand(readProcessCommand(pid))) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch (_e) {}
  }
  await new Promise((r) => setTimeout(r, 500));
}

function startConfiguredOllamaProxy(trackerDir) {
  const { readOllamaProxyConfig, startOllamaProxy } = require("../lib/ollama-proxy");
  const config = readOllamaProxyConfig(trackerDir);
  try {
    // Binds nothing while disabled; the config is re-read so enable/disable
    // apply to this running server without a restart.
    return startOllamaProxy({
      trackerDir,
      upstream: config.upstream,
      isEnabled: () => readOllamaProxyConfig(trackerDir).enabled,
      log: (line) => process.stdout.write(`${line}\n`),
    });
  } catch (e) {
    process.stdout.write(`Ollama proxy warning: ${e?.message || e}\n`);
    return null;
  }
}

function isApiPath(pathname) {
  return (
    pathname.startsWith("/api/")
    || pathname.startsWith("/functions/")
    || pathname.startsWith("/proxy/")
  );
}

function isStaticAssetPath(pathname) {
  if (pathname.startsWith("/assets/")) return true;
  return STATIC_ASSET_EXTENSIONS.has(path.posix.extname(pathname).toLowerCase());
}

function shouldServeSpaFallback(req, url) {
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;

  const pathname = url.pathname || "/";
  if (isApiPath(pathname) || isStaticAssetPath(pathname)) return false;

  const accept = String(req.headers?.accept || "");
  return !accept || accept.includes("text/html") || accept.includes("*/*");
}

function sendNotFound(res) {
  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end("Not Found");
}

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      server.off("listening", onListening);
      server.off("error", onError);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onListening = () => finish(resolve);
    const onError = (error) => finish(reject, error);

    server.once("listening", onListening);
    server.once("error", onError);
    try {
      server.listen(port, host);
    } catch (error) {
      finish(reject, error);
    }
  });
}

async function listenOnAvailablePort(
  server,
  startPort,
  {
    host = LOCAL_BIND_HOST,
    allowFallback = false,
    maxAttempts = DEFAULT_MAX_PORT_ATTEMPTS,
    ensurePortFreeFn = null,
    onRetry = null,
  } = {},
) {
  const attempts = allowFallback ? Math.max(1, maxAttempts) : 1;
  let port = startPort;
  let lastError = null;

  for (let i = 0; i < attempts && port < 65536; i++, port++) {
    if (ensurePortFreeFn) {
      await ensurePortFreeFn(port);
    }

    try {
      await listenOnce(server, port, host);
      return port;
    } catch (error) {
      lastError = error;
      if (!allowFallback || !isPortUnavailableError(error) || port >= 65535) {
        throw error;
      }
      if (typeof onRetry === "function") {
        onRetry(port, error);
      }
    }
  }

  throw lastError || new Error(`No available port found from ${startPort}`);
}

function resolveDashboardDir() {
  const candidates = [
    path.resolve(__dirname, "../../dashboard/dist"),
    path.resolve(__dirname, "../dashboard/dist"),
  ];
  for (const dir of candidates) {
    if (fssync.existsSync(path.join(dir, "index.html"))) return dir;
  }
  return null;
}

function parsePort(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : null;
}

function isRunningUnderWsl(env = process.env, readFileFn = fssync.readFileSync) {
  if (process.platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(String(readFileFn("/proc/version", "utf8")));
  } catch (_e) {
    return false;
  }
}

function resolveDefaultPort(env = process.env, readFileFn) {
  return isRunningUnderWsl(env, readFileFn) ? WSL_DEFAULT_PORT : DEFAULT_PORT;
}

function addCliLocalHosts(target, rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    throw new Error("--local-host requires a non-empty hostname");
  }
  const parts = rawValue.split(",");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Invalid --local-host value: "${rawValue}" contains an empty hostname`);
    }
    const normalized = normalizeLocalHostAlias(trimmed);
    if (!normalized) {
      throw new Error(`Invalid --local-host hostname: "${trimmed}"`);
    }
    if (!target.includes(normalized)) {
      target.push(normalized);
    }
  }
}

function parseArgs(argv, env = process.env) {
  const envPort = parsePort(env.PORT);
  const defaultPort = resolveDefaultPort(env);
  const cliLocalHosts = [];
  let localHostsExplicit = false;
  const opts = {
    port: envPort || defaultPort,
    portExplicit: Boolean(envPort),
    wslDefaultPort: !envPort && defaultPort === WSL_DEFAULT_PORT,
    open: !["macos", "windows", "linux"].includes(env.TOKENTRACKER_APP_SHELL),
    sync: true,
    replace: true,
    localHosts: [],
    localHostsExplicit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      const n = parsePort(argv[++i]);
      if (n) {
        opts.port = n;
        opts.portExplicit = true;
        opts.wslDefaultPort = false;
      }
    } else if (arg === "--no-open") {
      opts.open = false;
    } else if (arg === "--no-sync") {
      opts.sync = false;
    } else if (arg === "--no-replace") {
      opts.replace = false;
    } else if (arg === "--local-host") {
      if (i + 1 >= argv.length) {
        throw new Error("--local-host requires a hostname");
      }
      localHostsExplicit = true;
      addCliLocalHosts(cliLocalHosts, argv[++i]);
    } else if (arg.startsWith("--local-host=")) {
      localHostsExplicit = true;
      addCliLocalHosts(cliLocalHosts, arg.slice("--local-host=".length));
    }
  }
  opts.localHostsExplicit = localHostsExplicit;
  opts.localHosts = localHostsExplicit
    ? cliLocalHosts
    : parseLocalHosts(env.TOKENTRACKER_LOCAL_HOSTS);
  return opts;
}

module.exports = {
  cmdServe,
  buildPortInUseHint,
  NPM_PACKAGE_NAME,
  LOCAL_BIND_HOST,
  isPortUnavailableError,
  listenOnAvailablePort,
  getLocalServerUrl,
  parseArgs,
  ensurePortFree,
  isHealthySameInstallation,
  isRunningUnderWsl,
  isTokenTrackerServeCommand,
  parseServeScriptPath,
  resolveTokenTrackerPackageRoot,
  resolveDefaultPort,
  shouldServeSpaFallback,
  startNativeBackgroundSync,
  NATIVE_BACKGROUND_SYNC_INTERVAL_MS,
};
