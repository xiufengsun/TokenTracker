"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const {
  commonGlobalBinDirectories,
  statBinaryInDirs,
} = require("../src/lib/command-runner");
const {
  fetchAntigravityLimits,
  readAntigravityCliCache,
  resolveAntigravityBinary,
  resetAntigravityCliCache,
  CLI_CACHE_FILE,
  CLI_CACHE_MAX_AGE_MS,
  CAPABILITY_UNSUPPORTED_TTL_MS,
} = require("../src/lib/antigravity-cli-limits");
const { cloudLimitsSnapshot } = require("../src/lib/cloud-device-limits");
const { recordAntigravityStatusline, readAntigravityStatusline } = require("../src/lib/antigravity-statusline");
const {
  cacheExpiresAtMs,
  getUsageLimits,
  resetUsageLimitsCache,
  USAGE_LIMITS_PROVIDER_IDS,
} = require("../src/lib/usage-limits");

const SKIP_POSIX_EXEC =
  process.platform === "win32" ||
  (typeof process.getuid === "function" && process.getuid() === 0 && "root ignores execute bits");

function makeHome(t, prefix = "tt-agy-cli-") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    resetUsageLimitsCache({ invalidateInFlight: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  resetUsageLimitsCache();
  return home;
}

function writeExecutable(filePath, { content = "#!/bin/sh\n", mode = 0o755 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode });
  return filePath;
}

function makeUsageReport({
  nowMs = Date.now(),
  geminiRemaining = 0.85,
  claudeRemaining = 0.6,
  resetOffsetMs = 3_600_000,
} = {}) {
  const reset = new Date(nowMs + resetOffsetMs).toISOString();
  return {
    status: "SUCCESS",
    response: "private-user@example.invalid secret summary",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            buckets: [
              { id: "gemini-weekly", remaining_fraction: geminiRemaining, reset_time: reset },
              { id: "3p-5h", remaining_fraction: claudeRemaining, reset_time: reset },
            ],
          },
        ],
      },
    },
  };
}

function okRunner(reportOrFn) {
  const calls = [];
  const runner = (command, args, opts) => {
    calls.push({ command, args, opts });
    if (args.includes("--help")) {
      const name = /\.exe$/i.test(command) ? "agy.exe" : "agy";
      return { status: 0, stdout: "", stderr: `Usage: ${name} usage [flags]\n` };
    }
    const payload = typeof reportOrFn === "function" ? reportOrFn(command, args, opts) : reportOrFn;
    return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  return { calls, runner };
}

describe("command-runner unified discovery", () => {
  it("gates /opt/homebrew/bin on platform === darwin in commonGlobalBinDirectories", (t) => {
    const home = makeHome(t);
    assert.ok(commonGlobalBinDirectories({ home, platform: "darwin" }).includes("/opt/homebrew/bin"));
    assert.ok(!commonGlobalBinDirectories({ home, platform: "linux" }).includes("/opt/homebrew/bin"));
    assert.ok(!commonGlobalBinDirectories({ home, platform: "win32" }).includes("/opt/homebrew/bin"));
  });

  it("skips non-executable files on POSIX and finds a later executable binary", { skip: SKIP_POSIX_EXEC }, (t) => {
    const home = makeHome(t);
    const dirA = path.join(home, "dir-a");
    const dirB = path.join(home, "dir-b");
    writeExecutable(path.join(dirA, "agy"), { mode: 0o644 });
    const execPath = writeExecutable(path.join(dirB, "agy"), { mode: 0o755 });

    assert.equal(statBinaryInDirs("agy", [dirA, dirB], "darwin"), execPath);
    assert.equal(statBinaryInDirs("agy", [dirA], "linux"), null);
  });

  it("enforces native-only .exe on Windows when allowCmdShim is false and avoids double extensions", (t) => {
    const home = makeHome(t);
    const binDir = path.join(home, "win-bin");
    fs.mkdirSync(binDir, { recursive: true });
    // Drop non-executable files (no 0o755): Windows platform check must NOT require POSIX X_OK.
    fs.writeFileSync(path.join(binDir, "agy"), "extensionless", { mode: 0o644 });
    fs.writeFileSync(path.join(binDir, "agy.cmd"), "@echo off\r\n", { mode: 0o644 });
    fs.writeFileSync(path.join(binDir, "agy.ps1"), "Write-Host hi\r\n", { mode: 0o644 });
    fs.writeFileSync(path.join(binDir, "agy.exe.cmd"), "@echo off\r\n", { mode: 0o644 });
    fs.writeFileSync(path.join(binDir, "agy.exe.exe"), "double", { mode: 0o644 });

    // Native-only lookups must refuse extensionless, .cmd, .ps1, .exe.cmd, and .exe.exe.
    assert.equal(statBinaryInDirs("agy", [binDir], "win32", { allowCmdShim: false }), null);
    assert.equal(statBinaryInDirs("agy.exe", [binDir], "win32", { allowCmdShim: false }), null);
    assert.equal(statBinaryInDirs("agy.ps1", [binDir], "win32", { allowCmdShim: false }), null);
    // Even default allowCmdShim:true must NOT append .cmd/.exe when binary already has an extension.
    assert.equal(statBinaryInDirs("agy.exe", [binDir], "win32"), null);
    // Default allowCmdShim:true still resolves bare npm shims like arkcli.cmd.
    const arkCmd = path.join(binDir, "arkcli.cmd");
    fs.writeFileSync(arkCmd, "@echo off\r\n", { mode: 0o644 });
    assert.equal(statBinaryInDirs("arkcli", [binDir], "win32"), arkCmd);

    // Once real agy.exe exists, native-only lookup finds it cleanly.
    const realExe = path.join(binDir, "agy.exe");
    fs.writeFileSync(realExe, "MZ", { mode: 0o644 });
    assert.equal(statBinaryInDirs("agy", [binDir], "win32", { allowCmdShim: false }), realExe);
    assert.equal(statBinaryInDirs("agy.exe", [binDir], "win32", { allowCmdShim: false }), realExe);
  });
});

describe("Antigravity CLI discovery & precedence", () => {
  it("discovers agy via globalBinDirs (Homebrew-style) and spawns with resolvedCliEnvironment", { skip: process.platform === "win32" }, async (t) => {
    const home = makeHome(t);
    const brewBin = path.join(home, "opt", "homebrew", "bin");
    const agy = writeExecutable(path.join(brewBin, "agy"));
    const nowMs = Date.now();
    const { calls, runner } = okRunner(makeUsageReport({ nowMs }));

    const result = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [brewBin],
      commandRunner: runner,
      nowMs,
    });

    assert.equal(result.configured, true);
    assert.equal(result.source, "official-cli");
    assert.equal(result.stale, false);
    assert.equal(result.cached, undefined);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command, agy);
    assert.ok(
      calls[0].opts.env.PATH.split(":").includes(brewBin),
      "resolvedCliEnvironment must prepend the binary's directory to PATH",
    );
    assert.ok(
      calls[0].opts.env.PATH.split(":").includes(path.dirname(process.execPath)),
      "resolvedCliEnvironment must include the running Node directory as fallback",
    );
  });

  it("follows override > env.PATH > installDir > globalBinDirs precedence on POSIX", { skip: process.platform === "win32" }, (t) => {
    const home = makeHome(t);
    const overrideBin = writeExecutable(path.join(home, "custom", "agy"));
    const pathDir = path.join(home, "path-bin");
    const pathBin = writeExecutable(path.join(pathDir, "agy"));
    const installBin = writeExecutable(path.join(home, ".local", "bin", "agy"));
    const globalDir = path.join(home, "global-bin");
    const globalBin = writeExecutable(path.join(globalDir, "agy"));

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "darwin",
        env: { TOKENTRACKER_ANTIGRAVITY_CLI_PATH: overrideBin, PATH: pathDir },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: overrideBin },
    );

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "darwin",
        env: { TOKENTRACKER_ANTIGRAVITY_CLI_PATH: "   ", PATH: pathDir },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: pathBin },
    );

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "darwin",
        env: { PATH: "" },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: installBin },
    );

    fs.rmSync(installBin);
    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "darwin",
        env: { PATH: "" },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: globalBin },
    );
  });

  it("follows override > Path > LOCALAPPDATA\\agy\\bin > globalBinDirs precedence on Windows", (t) => {
    const home = makeHome(t);
    const localAppData = path.join(home, "AppData", "Local");
    const overrideExe = writeExecutable(path.join(home, "custom", "agy.exe"), { mode: 0o644 });
    const pathDir = path.join(home, "path-bin");
    const pathExe = writeExecutable(path.join(pathDir, "agy.exe"), { mode: 0o644 });
    const installExe = writeExecutable(path.join(localAppData, "agy", "bin", "agy.exe"), { mode: 0o644 });
    const globalDir = path.join(home, "global-bin");
    const globalExe = writeExecutable(path.join(globalDir, "agy.exe"), { mode: 0o644 });

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "win32",
        env: {
          TOKENTRACKER_ANTIGRAVITY_CLI_PATH: `"${overrideExe}"`,
          Path: `"${pathDir}"`,
          LOCALAPPDATA: localAppData,
        },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: overrideExe },
    );

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "win32",
        env: {
          TOKENTRACKER_ANTIGRAVITY_CLI_PATH: "   ",
          Path: `"${pathDir}"`,
          LOCALAPPDATA: localAppData,
        },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: pathExe },
    );

    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "win32",
        env: { Path: "", LOCALAPPDATA: localAppData },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: installExe },
    );

    fs.rmSync(installExe);
    assert.deepEqual(
      resolveAntigravityBinary({
        home,
        platform: "win32",
        env: { Path: "", LOCALAPPDATA: localAppData },
        globalBinDirs: [globalDir],
      }),
      { kind: "found", binary: globalExe },
    );
  });

  it("parses Windows case-insensitive quoted Path entries with semicolon delimiter and rejects .cmd", (t) => {
    const home = makeHome(t);
    const badDir = path.join(home, "cmd-only");
    const goodDir = path.join(home, "real-agy");
    fs.mkdirSync(badDir, { recursive: true });
    fs.mkdirSync(goodDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, "agy.cmd"), "@echo off\r\n");
    fs.writeFileSync(path.join(badDir, "agy.exe.cmd"), "@echo off\r\n");
    const goodExe = path.join(goodDir, "agy.exe");
    fs.writeFileSync(goodExe, "MZ");

    const resolved = resolveAntigravityBinary({
      home,
      platform: "win32",
      env: { Path: `relative\\dir;"${badDir}";"${goodDir}"` },
      globalBinDirs: [],
    });
    assert.deepEqual(resolved, { kind: "found", binary: goodExe });
  });

  it("fails closed on invalid TOKENTRACKER_ANTIGRAVITY_CLI_PATH without falling back or reporting not_installed", async (t) => {
    const home = makeHome(t);
    const nowMs = Date.now();
    // Install a valid working agy in ~/.local/bin and globalBinDirs to prove we NEVER fall back to it.
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nonExec = writeExecutable(path.join(home, "non-exec-agy"), { mode: 0o644 });
    const dirPath = path.join(home, "just-a-dir");
    fs.mkdirSync(dirPath, { recursive: true });

    let spawns = 0;
    const runner = () => {
      spawns += 1;
      return { status: 0, stdout: "", stderr: "" };
    };

    const invalidPaths = [
      path.join(home, "does-not-exist", "agy"),
      dirPath,
      "relative/agy",
      ...(SKIP_POSIX_EXEC ? [] : [nonExec]),
    ];

    for (const badPath of invalidPaths) {
      const result = await fetchAntigravityLimits({
        home,
        env: { TOKENTRACKER_ANTIGRAVITY_CLI_PATH: badPath },
        platform: "darwin",
        globalBinDirs: [],
        commandRunner: runner,
        nowMs,
      });
      assert.deepEqual(result, { configured: false, limits_status: "unavailable" });
    }

    // Windows override pointing to .cmd must also fail closed.
    const cmdPath = path.join(home, "agy.cmd");
    fs.writeFileSync(cmdPath, "@echo off\r\n");
    const winBad = await fetchAntigravityLimits({
      home,
      env: { TOKENTRACKER_ANTIGRAVITY_CLI_PATH: cmdPath },
      platform: "win32",
      globalBinDirs: [],
      commandRunner: runner,
      nowMs,
    });
    assert.deepEqual(winBad, { configured: false, limits_status: "unavailable" });
    assert.equal(spawns, 0, "invalid override must never spawn any binary");

    // When a valid non-expired official-cli disk cache exists, an invalid override serves it as stale fallback.
    const validRes = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: okRunner(makeUsageReport({ nowMs })).runner,
      nowMs,
    });
    assert.equal(validRes.configured, true);

    const fallbackRes = await fetchAntigravityLimits({
      home,
      env: { TOKENTRACKER_ANTIGRAVITY_CLI_PATH: path.join(home, "missing-agy") },
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      nowMs: nowMs + 10_000,
    });
    assert.equal(fallbackRes.configured, true);
    assert.equal(fallbackRes.cached, true);
    assert.equal(fallbackRes.stale, true);
    assert.equal(fallbackRes.source, "official-cli");
    assert.equal(spawns, 0);
  });

  it("skips a non-executable agy earlier in PATH in favor of an executable binary later", { skip: SKIP_POSIX_EXEC }, async (t) => {
    const home = makeHome(t);
    const badPathDir = path.join(home, "bad-path");
    writeExecutable(path.join(badPathDir, "agy"), { mode: 0o644 });
    const goodBin = writeExecutable(path.join(home, ".local", "bin", "agy"), { mode: 0o755 });
    const nowMs = Date.now();
    const { calls, runner } = okRunner(makeUsageReport({ nowMs }));

    const result = await fetchAntigravityLimits({
      home,
      env: { PATH: badPathDir },
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      nowMs,
    });

    assert.equal(result.configured, true);
    assert.equal(calls[0].command, goodBin);
  });
});

describe("Antigravity capability probe cache", () => {
  it("caches supported probe by binary fingerprint, invalidates on binary change, and resets via resetUsageLimitsCache", async (t) => {
    const home = makeHome(t);
    const agy = writeExecutable(path.join(home, ".local", "bin", "agy"), { content: "#!/bin/sh\n# v1\n" });
    const nowMs = Date.now();
    const { calls, runner } = okRunner(makeUsageReport({ nowMs }));

    // 1st call probes --help and runs --json.
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      nowMs,
    });
    assert.deepEqual(calls.map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);

    // An ordinary refresh discards quota, but keeps the capability for the same binary.
    resetUsageLimitsCache();
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      forceRefresh: true,
      nowMs: nowMs + 1000,
    });
    assert.deepEqual(calls.map((c) => c.args), [
      ["usage", "--help"],
      ["usage", "--json"],
      ["usage", "--json"],
    ]);

    // Modifying the binary invalidates the fingerprint and triggers a fresh --help probe.
    fs.writeFileSync(agy, "#!/bin/sh\n# upgraded version 2\n", { mode: 0o755 });
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      forceRefresh: true,
      nowMs: nowMs + 2000,
    });
    assert.deepEqual(calls.slice(-2).map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);

    // Full invalidation also clears the capability cache for the unchanged file.
    resetUsageLimitsCache({ invalidateInFlight: true });
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      forceRefresh: true,
      nowMs: nowMs + 3000,
    });
    assert.deepEqual(calls.slice(-2).map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);
  });

  it("never caches timeouts, signal kills, aborts, or crash errors in capability cache", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    const transientResponses = [
      { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn agy ETIMEDOUT"), { code: "ETIMEDOUT" }) },
      { status: null, stdout: "", stderr: "" },
      { status: null, stdout: "", stderr: "", error: Object.assign(new Error("aborted"), { name: "AbortError" }) },
      { status: 127, stdout: "", stderr: "dyld: Library not loaded" },
    ];

    for (const [idx, response] of transientResponses.entries()) {
      resetAntigravityCliCache();
      fs.rmSync(path.join(home, ".tokentracker", "tracker", CLI_CACHE_FILE), { force: true });
      let helpCount = 0;
      const failRes = await fetchAntigravityLimits({
        home,
        env: {},
        platform: "darwin",
        globalBinDirs: [],
        nowMs: nowMs + idx * 1000,
        commandRunner() {
          helpCount += 1;
          return response;
        },
      });
      assert.equal(failRes.limits_status, "unavailable");
      assert.equal(helpCount, 1);

      // Next call must re-probe --help and succeed once the transient issue clears.
      const { calls, runner } = okRunner(makeUsageReport({ nowMs: nowMs + idx * 1000 + 100 }));
      const okRes = await fetchAntigravityLimits({
        home,
        env: {},
        platform: "darwin",
        globalBinDirs: [],
        forceRefresh: true,
        nowMs: nowMs + idx * 1000 + 100,
        commandRunner: runner,
      });
      assert.equal(okRes.configured, true);
      assert.deepEqual(calls.map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);
    }
  });

  it("caches definitive unsupported with finite TTL, bypasses on forceRefresh, and does not mask with stale cli cache", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    // Seed an existing official-cli disk cache first.
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs,
      commandRunner: okRunner(makeUsageReport({ nowMs })).runner,
    });
    resetAntigravityCliCache();

    // Now the binary reports explicit unknown subcommand on the next poll.
    let calls = 0;
    const stalePollNow = nowMs + 10_000;
    const unsupported1 = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: stalePollNow,
      commandRunner() {
        calls += 1;
        return { status: 2, stdout: "", stderr: 'Error: unknown command "usage" for "agy"\n' };
      },
    });
    assert.deepEqual(unsupported1, { configured: false, limits_status: "unavailable" });
    assert.equal(calls, 1);

    // Within unsupported TTL: zero spawns, still unavailable (does NOT mask with stale cli cache).
    const unsupported2 = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: stalePollNow + 60_000,
      commandRunner() {
        calls += 1;
        return { status: 0, stdout: "", stderr: "Usage: agy usage [flags]" };
      },
    });
    assert.deepEqual(unsupported2, { configured: false, limits_status: "unavailable" });
    assert.equal(calls, 1, "cached unsupported must skip spawning inside TTL");

    // forceRefresh bypasses cached unsupported and recovers if wrapper upgraded.
    const { calls: refreshCalls, runner: goodRunner } = okRunner(makeUsageReport({ nowMs: stalePollNow + 61_000 }));
    const recovered = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs: stalePollNow + 61_000,
      commandRunner: goodRunner,
    });
    assert.equal(recovered.configured, true);
    assert.deepEqual(refreshCalls.map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);

    // After unsupported TTL expires, a normal poll also re-probes.
    resetAntigravityCliCache();
    let probeCalls = 0;
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs: stalePollNow + 100_000,
      commandRunner() {
        probeCalls += 1;
        return { status: 0, stdout: "Usage of agy:\n", stderr: "" };
      },
    });
    assert.equal(probeCalls, 1);
    const afterTtlNow = stalePollNow + 100_000 + CAPABILITY_UNSUPPORTED_TTL_MS + 1000;
    const { calls: afterTtlCalls, runner: afterTtlRunner } = okRunner(makeUsageReport({ nowMs: afterTtlNow }));
    const afterTtlRes = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: afterTtlNow,
      commandRunner: afterTtlRunner,
    });
    assert.equal(afterTtlRes.configured, true);
    assert.deepEqual(afterTtlCalls.map((c) => c.args), [["usage", "--help"], ["usage", "--json"]]);
  });
});

describe("Antigravity budgeted timeouts & abort fallback", () => {
  it("does not hold up the poll for a cold macOS probe or start a late quota request", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls = [];
    const options = {
      home, env: {}, platform: "darwin", globalBinDirs: [],
      commandRunner(_cmd, args, opts) {
        calls.push(args[1]);
        if (args[1] === "--help") {
          assert.equal(opts.timeout, 25_000);
          return new Promise((resolve) => {
            setTimeout(() => resolve({ status: 0, stderr: "Usage: agy usage [flags]" }), 19_500);
          });
        }
        return { status: 0, stdout: JSON.stringify(makeUsageReport()) };
      },
    };
    const first = fetchAntigravityLimits(options);
    t.mock.timers.tick(8_000);
    assert.equal((await first).limits_status, "unavailable");
    resetUsageLimitsCache();
    const retry = fetchAntigravityLimits(options);
    t.mock.timers.tick(8_000);
    assert.equal((await retry).limits_status, "unavailable");
    t.mock.timers.tick(3_500);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["--help"]);
    assert.equal(readAntigravityCliCache({ home }), null);
    assert.equal((await fetchAntigravityLimits(options)).configured, true);
    assert.deepEqual(calls, ["--help", "--json"]);
  });

  it("limits foreground probes and gives --json the remaining guarded budget", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    // A foreground-only probe shares the 15s budget with --json.
    const defaultTimeouts = [];
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "linux",
      globalBinDirs: [],
      nowMs,
      commandRunner(_cmd, args, opts) {
        defaultTimeouts.push({ args, timeout: opts.timeout });
        if (args.includes("--help")) return { status: 0, stderr: "Usage: agy usage [flags]" };
        return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs })) };
      },
    });
    assert.equal(defaultTimeouts[0].timeout, 8_000);
    assert.ok(defaultTimeouts[1].timeout > 12_000 && defaultTimeouts[1].timeout <= 13_500);

    // Constrained 3_500ms budget where --help spends ~250ms -> --help <= 2000ms, --json shrinks further.
    resetUsageLimitsCache({ invalidateInFlight: true });
    const tightTimeouts = [];
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      providerTimeoutMs: 3_500,
      nowMs,
      async commandRunner(_cmd, args, opts) {
        tightTimeouts.push({ args, timeout: opts.timeout });
        if (args.includes("--help")) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { status: 0, stderr: "Usage: agy usage [flags]" };
        }
        return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs })) };
      },
    });
    assert.ok(tightTimeouts[0].timeout > 0 && tightTimeouts[0].timeout <= 2_000);
    assert.ok(tightTimeouts[1].timeout > 0 && tightTimeouts[1].timeout < tightTimeouts[0].timeout);
  });

  it("preserves statusLine or official-cli disk cache when outer withAbortableProviderTimeout fires", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    // Populate official-cli disk cache first.
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs,
      commandRunner: okRunner(makeUsageReport({ nowMs, geminiRemaining: 0.7 })).runner,
    });
    resetUsageLimitsCache();

    // Force a refresh with a runner that ignores timeout/signal and hangs past providerTimeoutMs.
    const hanging = await getUsageLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      providerTimeoutMs: 1_800,
      nowMs: nowMs + 10_000,
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
      commandRunner() {
        return new Promise(() => {});
      },
      fetchImpl() {
        assert.fail("unexpected network fetch");
      },
    });

    assert.equal(hanging.antigravity.configured, true);
    assert.equal(hanging.antigravity.cached, true);
    assert.equal(hanging.antigravity.stale, true);
    assert.equal(hanging.antigravity.source, "official-cli");
    assert.equal(hanging.antigravity.tertiary_window.used_percent, 30);
    assert.equal(hanging.antigravity.provenance.stale, true);
  });
});

describe("Antigravity official-cli fallback and precedence", () => {
  it("writes PII-free quota data and serves even a recent CLI cache only as stale fallback", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();
    const { calls, runner } = okRunner(makeUsageReport({ nowMs, geminiRemaining: 0.8, claudeRemaining: 0.5 }));

    // 1. Live fetch writes antigravity-cli-quota.json and returns Live shape (no cached:true).
    const live = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      commandRunner: runner,
      nowMs,
    });
    assert.equal(live.configured, true);
    assert.equal(live.source, "official-cli");
    assert.equal(live.stale, false);
    assert.equal(live.cached, undefined);
    assert.equal(live.tertiary_window.used_percent, 20);
    assert.equal(live.secondary_window.used_percent, 50);

    const cachePath = path.join(home, ".tokentracker", "tracker", CLI_CACHE_FILE);
    const rawDisk = fs.readFileSync(cachePath, "utf8");
    assert.doesNotMatch(rawDisk, /private-user|secret summary/);
    const parsedDisk = JSON.parse(rawDisk);
    assert.deepEqual(Object.keys(parsedDisk).sort(), [
      "cached_at",
      "primary_window",
      "quaternary_window",
      "secondary_window",
      "tertiary_window",
    ]);

    // 2. Even a ten-second-old disk record is only a fallback.
    let spawnCount = 0;
    const staleNow = nowMs + 10_000;
    const staleHit = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: staleNow,
      commandRunner() {
        spawnCount += 1;
        return { status: 1, stdout: "", stderr: "temporary network error" };
      },
    });
    assert.equal(spawnCount, 1, "only --json should run because --help is cached");
    assert.equal(staleHit.cached, true);
    assert.equal(staleHit.stale, true);
    assert.equal(staleHit.source, "official-cli");
    assert.equal(staleHit.tertiary_window.used_percent, 20);

    // Aggregate cacheExpiresAtMs caps cached official-cli snapshot at cached_at + 30 min.
    const ageExpiry = Date.parse(staleHit.cached_at) + CLI_CACHE_MAX_AGE_MS;
    assert.equal(cacheExpiresAtMs({ antigravity: staleHit }, ageExpiry - 1_000), ageExpiry);

    // The hard bound applies even when no other failure cleared the file.
    assert.equal(readAntigravityCliCache({ home, nowMs: ageExpiry + 1 }), null);

    // 3. Explicit not-signed-in error must NOT be masked by stale official-cli cache.
    const signedOut = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: staleNow + 1_000,
      commandRunner() {
        return { status: 1, stdout: "", stderr: "Not signed in. Run agy login." };
      },
    });
    assert.deepEqual(signedOut, { configured: false, limits_status: "unavailable" });

    assert.equal(readAntigravityCliCache({ home, nowMs: staleNow + 2_000 }), null);
    assert.equal(calls.length, 2);
  });

  it("prefers a newer, fresh statusLine over the CLI fallback and respects forceRefresh", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    // Write official-cli disk cache (gemini = 20% used).
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs,
      commandRunner: okRunner(makeUsageReport({ nowMs, geminiRemaining: 0.8 })).runner,
    });

    // Write fresh statusLine snapshot (gemini = 45% used).
    recordAntigravityStatusline(
      {
        product: "antigravity",
        quota: {
          "gemini-weekly": { remaining_fraction: 0.55, reset_time: new Date(nowMs + 3_600_000).toISOString() },
        },
      },
      { home, nowMs: nowMs + 1_000 },
    );

    let spawns = 0;
    const chosen = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 2_000,
      commandRunner() {
        spawns += 1;
        return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs: nowMs + 2_000, geminiRemaining: 0.1 })) };
      },
    });
    assert.equal(spawns, 0);
    assert.equal(chosen.source, "local-statusline");
    assert.equal(chosen.tertiary_window.used_percent, 45);

    // forceRefresh bypasses the fresh statusLine and runs the live CLI.
    const forced = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs: nowMs + 3_000,
      commandRunner() {
        spawns += 1;
        return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs: nowMs + 3_000, geminiRemaining: 0.1 })) };
      },
    });
    assert.equal(spawns, 1);
    assert.equal(forced.source, "official-cli");
    assert.equal(forced.cached, undefined);
    assert.equal(forced.tertiary_window.used_percent, 90);
  });

  it("uses the aggregate TTL for repeated timeouts and retries at the next normal poll", async (t) => {
    const { poll, report, calls } = quotaFixture(t);
    const timeout = { status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) };
    await poll(0, report(20));
    for (const offset of [121_000, 242_000]) {
      const failed = await poll(offset, timeout);
      assert.equal(failed.antigravity.stale, true);
      assert.equal(await poll(offset + 10_000, timeout), failed);
    }
    const recovered = await poll(363_000, report(75));
    assert.equal(recovered.antigravity.secondary_window.used_percent, 75);
    assert.equal(recovered.antigravity.cached, undefined);
    assert.deepEqual(calls, ["--help", "--json", "--json", "--json", "--json"]);
  });

  it("plumbs globalBinDirs in getUsageLimits so isolated tests never touch host Homebrew binaries", async (t) => {
    const home = makeHome(t);
    const called = [];
    const data = await getUsageLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter(
        (id) => !["antigravity", "codingPlan", "agentPlan", "muse", "kiro"].includes(id),
      ),
      commandRunner(command, args) {
        called.push([command, ...(args || [])]);
        return { status: 1, stdout: "", stderr: "" };
      },
      fetchImpl() {
        assert.fail("unexpected network fetch");
      },
    });

    assert.deepEqual(data.antigravity, { configured: false, limits_status: "not_installed" });
    assert.deepEqual(data.codingPlan, { configured: false });
    assert.deepEqual(data.agentPlan, { configured: false });
    assert.deepEqual(data.muse, { configured: false });
    // Only Kiro's `which`/`where` probe may run; no agy/arkcli/muse from host Homebrew.
    assert.equal(called.every(([cmd]) => cmd === "which" || cmd === "where"), true,
      `unexpected commands spawned: ${JSON.stringify(called)}`,
    );
  });

  it("clears antigravity-cli-quota.json on sign-out, unsupported CLI, and uninstall so old quotas never resurrect", async (t) => {
    const home = makeHome(t);
    const agy = writeExecutable(path.join(home, ".local", "bin", "agy"));
    const cachePath = path.join(home, ".tokentracker", "tracker", CLI_CACHE_FILE);
    const statuslinePath = path.join(home, ".tokentracker", "tracker", "antigravity-statusline-quota.json");
    const nowMs = Date.now();

    // Scenario A: T=0 live write -> T=2m forceRefresh hits sign-out -> clears CLI disk cache ->
    // T=2m10s normal poll must NOT resurrect stale:false cached bars from the signed-out account.
    const live = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs,
      commandRunner: okRunner(makeUsageReport({ nowMs, geminiRemaining: 0.7 })).runner,
    });
    assert.equal(live.configured, true);
    assert.equal(fs.existsSync(cachePath), true);

    const signedOut = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs: nowMs + 2 * 60_000,
      commandRunner() {
        return { status: 0, stdout: JSON.stringify({ status: "ERROR", error: "Not signed in" }), stderr: "" };
      },
    });
    assert.deepEqual(signedOut, { configured: false, limits_status: "unavailable" });
    assert.equal(fs.existsSync(cachePath), false, "sign-out must clear antigravity-cli-quota.json");

    // Subsequent non-forced poll hitting a transient failure must NOT resurrect the cleared cache.
    const afterTransient = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 2 * 60_000 + 10_000,
      commandRunner() {
        return {
          status: null,
          stdout: "",
          stderr: "",
          error: Object.assign(new Error("spawn agy ETIMEDOUT"), { code: "ETIMEDOUT" }),
        };
      },
    });
    assert.deepEqual(afterTransient, { configured: false, limits_status: "unavailable" });

    // Scenario B: uninstall immediately clears CLI cache and returns not_installed,
    // while preserving any existing statusLine file.
    resetAntigravityCliCache();
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 3 * 60_000,
      commandRunner: okRunner(makeUsageReport({ nowMs: nowMs + 3 * 60_000 })).runner,
    });
    assert.equal(fs.existsSync(cachePath), true);
    recordAntigravityStatusline(
      {
        product: "antigravity",
        quota: {
          "gemini-weekly": { remaining_fraction: 0.6, reset_time: new Date(nowMs + 3_600_000).toISOString() },
        },
      },
      { home, nowMs: nowMs - 5 * 60_000 }, // stale (>2m) so fresh statusLine shortcut doesn't fire
    );
    assert.equal(fs.existsSync(statuslinePath), true);

    fs.rmSync(agy);
    const uninstalledWithStatusline = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 3 * 60_000 + 5_000,
      commandRunner() {
        assert.fail("uninstalled binary must not spawn");
      },
    });
    assert.equal(fs.existsSync(cachePath), false, "uninstall must clear antigravity-cli-quota.json");
    assert.equal(fs.existsSync(statuslinePath), true, "statusLine snapshot file must be preserved");
    assert.equal(uninstalledWithStatusline.source, "local-statusline");

    fs.rmSync(statuslinePath);
    const uninstalledNoStatusline = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 3 * 60_000 + 6_000,
    });
    assert.deepEqual(uninstalledNoStatusline, { configured: false, limits_status: "not_installed" });

    // Scenario C: cached-unsupported binary is not masked by recent CLI cache, and clears CLI cache.
    const olderAgy = writeExecutable(path.join(home, ".local", "bin", "agy"), { content: "#!/bin/sh\n# old\n" });
    resetAntigravityCliCache();
    // Seed a recent CLI disk cache on disk before downgrading to olderAgy.
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 4 * 60_000,
      commandRunner: okRunner(makeUsageReport({ nowMs: nowMs + 4 * 60_000 })).runner,
    });
    assert.equal(fs.existsSync(cachePath), true);
    resetAntigravityCliCache();
    // Force refresh probes olderAgy and caches unsupported + clears CLI disk cache.
    const downgraded = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs: nowMs + 4 * 60_000 + 1_000,
      commandRunner() {
        return { status: 0, stdout: "Usage of agy:\n", stderr: "" };
      },
    });
    assert.deepEqual(downgraded, { configured: false, limits_status: "unavailable" });
    assert.equal(fs.existsSync(cachePath), false);
    assert.ok(fs.existsSync(olderAgy));

    // Even if a recent CLI disk cache file exists on disk while olderAgy is cached
    // as unsupported, a non-forced poll must check capability first, clear it, and return unavailable.
    fs.writeFileSync(cachePath, JSON.stringify({
      cached_at: new Date(nowMs + 4 * 60_000 + 2_000).toISOString(),
      tertiary_window: { used_percent: 25, reset_at: new Date(nowMs + 3_600_000).toISOString(), limit_window_seconds: 604800 },
    }));
    let cachedUnsupportedSpawns = 0;
    const maskedCheck = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 4 * 60_000 + 3_000,
      commandRunner() {
        cachedUnsupportedSpawns += 1;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(maskedCheck, { configured: false, limits_status: "unavailable" });
    assert.equal(cachedUnsupportedSpawns, 0);
    assert.equal(fs.existsSync(cachePath), false);
  });

  it("skips spawning under a tiny budget and resumes when the budget permits", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"));
    const nowMs = Date.now();

    // Warm the supported capability cache.
    await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs,
      commandRunner: okRunner(makeUsageReport({ nowMs })).runner,
    });

    // A tiny providerTimeoutMs leaves no time after the cleanup guard.
    let spawns = 0;
    const nextPoll = nowMs + 10_000;
    for (let i = 0; i < 3; i += 1) {
      const res = await fetchAntigravityLimits({
        home,
        env: {},
        platform: "darwin",
        globalBinDirs: [],
        providerTimeoutMs: 1_000,
        nowMs: nextPoll + i * 1_000,
        commandRunner() {
          spawns += 1;
          return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs: nextPoll })) };
        },
      });
      assert.equal(res.cached, true);
      assert.equal(res.stale, true);
    }
    assert.equal(spawns, 0);

    // A normal-budget poll can retry immediately.
    const resumed = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nextPoll + 5_000,
      commandRunner() {
        spawns += 1;
        return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs: nextPoll + 5_000, geminiRemaining: 0.4 })) };
      },
    });
    assert.equal(spawns, 1);
    assert.equal(resumed.cached, undefined);
    assert.equal(resumed.tertiary_window.used_percent, 60);
  });
});

function quotaFixture(t) {
  const home = makeHome(t);
  writeExecutable(path.join(home, ".local", "bin", "agy"));
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const options = {
    home, env: {}, platform: "darwin", globalBinDirs: [],
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
  };
  const report = (percent, resetOffset = 3_600_000) => {
    const result = makeUsageReport({ nowMs: start, claudeRemaining: 1 - percent / 100 });
    result.command.data.groups[0].buckets[1].reset_time = new Date(start + resetOffset).toISOString();
    return { status: 0, stdout: JSON.stringify(result) };
  };
  const poll = async (offset, response, extra = {}) => {
    now = start + offset;
    return getUsageLimits({
      ...options,
      commandRunner(_cmd, args) {
        calls.push(args[1]);
        if (args[1] === "--help") return { status: 0, stderr: "Usage: agy usage [flags]" };
        return typeof response === "function" ? response() : response;
      },
      ...extra,
    });
  };
  const statusLine = (offset, percent, resetOffset = 3_600_000) => {
    recordAntigravityStatusline({
      product: "antigravity",
      quota: {
        "3p-5h": { remaining_fraction: 1 - percent / 100, reset_time: new Date(start + resetOffset).toISOString() },
        "gemini-weekly": { remaining_fraction: 0.7, reset_time: new Date(start + 86_400_000).toISOString() },
      },
    }, { home, nowMs: start + offset });
  };
  return { home, calls, poll, report, statusLine };
}

const signedOutResponse = { status: 1, stderr: "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in." };
const networkFailure = { status: 1, stderr: "network unavailable" };

describe("Antigravity quota across polls", () => {
  it("never rolls back from a newer statusLine to an older CLI reading when their TTLs differ", async (t) => {
    const { poll, report, statusLine, calls } = quotaFixture(t);
    assert.equal((await poll(0, report(10))).antigravity.secondary_window.used_percent, 10);
    statusLine(110_000, 85);
    assert.equal((await poll(121_000, report(90))).antigravity.secondary_window.used_percent, 85);
    const next = await poll(242_000, report(90));
    assert.equal(next.antigravity.secondary_window.used_percent, 90);
    assert.deepEqual(calls, ["--help", "--json", "--json"]);
  });

  it("an older statusLine cannot undo a manual refresh, and a failed live read is stale", async (t) => {
    const { poll, report, statusLine } = quotaFixture(t);
    statusLine(0, 40);
    await poll(10_000, report(90), { forceRefresh: true });
    resetUsageLimitsCache();
    const next = await poll(20_000, networkFailure);
    assert.equal(next.antigravity.secondary_window.used_percent, 90);
    assert.equal(next.antigravity.stale, true);
    assert.equal(cloudLimitsSnapshot(next), null);
  });

  for (const source of ["CLI", "statusLine"]) {
    it(`re-queries after one ${source} window resets even if the weekly window survives`, async (t) => {
      const { poll, report, statusLine, calls } = quotaFixture(t);
      if (source === "statusLine") statusLine(0, 98, 60_000);
      const first = await poll(0, report(98, 60_000));
      assert.equal(first.antigravity.secondary_window.used_percent, 98);
      assert.equal(await poll(30_000, report(99)), first);
      const next = await poll(70_000, report(1));
      assert.equal(next.antigravity.secondary_window?.used_percent, 1);
      assert.equal(next.antigravity.cached, undefined);
      assert.equal(calls.at(-1), "--json");
    });
  }

  it("only returns surviving windows as stale if the reset refresh fails", async (t) => {
    const { poll, report } = quotaFixture(t);
    await poll(0, report(98, 60_000));
    const next = await poll(70_000, networkFailure);
    assert.equal(next.antigravity.secondary_window, null);
    assert.equal(next.antigravity.tertiary_window.used_percent, 15);
    assert.equal(next.antigravity.stale, true);
    assert.equal(cloudLimitsSnapshot(next), null);
  });

  it("explicit sign-out invalidates both snapshots and other selections", async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    await poll(0, report(35));
    statusLine(1_000, 70);
    const next = await poll(2_000, signedOutResponse, { forceRefresh: true, devinEnabled: true });
    assert.equal(next.antigravity.limits_status, "unavailable");
    assert.equal(cloudLimitsSnapshot(next), null);
    assert.equal(readAntigravityCliCache({ home }), null);
    assert.equal(readAntigravityStatusline({ home }), null);
    assert.equal((await poll(3_000, networkFailure)).antigravity.limits_status, "unavailable");
  });

  it("does not resurrect a previous reading after a successful report with no quota", async (t) => {
    const { poll, report, home } = quotaFixture(t);
    await poll(0, report(98));
    resetUsageLimitsCache();
    const empty = { status: "SUCCESS", command: { name: "usage", data: { groups: [] } } };
    await poll(10_000, { status: 0, stdout: JSON.stringify(empty) }, { forceRefresh: true });
    assert.equal(readAntigravityCliCache({ home }), null);
    assert.equal((await poll(140_000, networkFailure)).antigravity.limits_status, "unavailable");
  });

  for (const invalidate of [false, true]) {
    it(`rejects a late write after sign-out with ${invalidate ? "generation invalidation" : "a different selection"}`, async (t) => {
      const { home, poll, report } = quotaFixture(t);
      let started, finish;
      const ready = new Promise((resolve) => { started = resolve; });
      const slow = new Promise((resolve) => { finish = resolve; });
      const first = poll(0, () => { started(); return slow; });
      await ready;
      if (invalidate) resetUsageLimitsCache({ invalidateInFlight: true });
      const fresh = await poll(1_000, signedOutResponse, { forceRefresh: true, devinEnabled: !invalidate });
      assert.equal(fresh.antigravity.limits_status, "unavailable");
      finish(report(98));
      const old = await first;
      assert.equal(old.antigravity.configured, false);
      assert.equal(readAntigravityCliCache({ home }), null);
      assert.equal((await poll(122_000, networkFailure)).antigravity.limits_status, "unavailable");
    });
  }
});
