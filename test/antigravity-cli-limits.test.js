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
  readAntigravityFallback,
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

  it("accepts antigravity usage help banner from Homebrew agy on macOS", { skip: process.platform === "win32" }, async (t) => {
    const home = makeHome(t);
    const brewBin = path.join(home, "opt", "homebrew", "bin");
    const agy = writeExecutable(path.join(brewBin, "agy"));
    const nowMs = Date.now();
    const calls = [];
    const runner = (command, args) => {
      calls.push({ command, args });
      if (args.includes("--help")) {
        return { status: 0, stdout: "Usage: antigravity usage [flags]\n", stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify(makeUsageReport({ nowMs })), stderr: "" };
    };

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
    assert.deepEqual(
      calls.map((c) => c.args),
      [["usage", "--help"], ["usage", "--json"]],
    );
    assert.equal(calls[0].command, agy);
    assert.equal(result.secondary_window?.used_percent, 40);
    assert.equal(result.tertiary_window?.used_percent, 15);
  });

  it("rejects unrelated, non-exact, and top-level help banners without invoking usage --json", { skip: process.platform === "win32" }, async (t) => {
    const home = makeHome(t);
    const brewBin = path.join(home, "opt", "homebrew", "bin");
    writeExecutable(path.join(brewBin, "agy"));
    const nowMs = Date.now();

    for (const helpResult of [
      { status: 0, stdout: "Usage: other usage [flags]\n", stderr: "" },
      { status: 0, stdout: "Usage: antigravity-foo usage [flags]\n", stderr: "" },
      { status: 0, stdout: "Usage: antigravity [flags]\n", stderr: "" },
      { status: 2, stdout: "", stderr: "Usage: antigravity [flags]\n" },
    ]) {
      resetAntigravityCliCache();
      const calls = [];
      const result = await fetchAntigravityLimits({
        home,
        env: {},
        platform: "darwin",
        globalBinDirs: [brewBin],
        nowMs,
        commandRunner(command, args) {
          calls.push({ command, args });
          if (args.includes("--help")) return helpResult;
          assert.fail(`unexpected command after rejected help banner: ${args.join(" ")}`);
        },
      });

      assert.deepEqual(result, { configured: false, limits_status: "unavailable" });
      assert.deepEqual(
        calls.map((c) => c.args),
        [["usage", "--help"]],
      );
    }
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

    // Scenario C: cached-unsupported binary clears CLI disk cache on downgrade.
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
  });

  it("clears a stray CLI disk cache when the binary is cached as unsupported without spawning", async (t) => {
    const home = makeHome(t);
    writeExecutable(path.join(home, ".local", "bin", "agy"), { content: "#!/bin/sh\n# old\n" });
    const cachePath = path.join(home, ".tokentracker", "tracker", CLI_CACHE_FILE);
    const nowMs = Date.now();

    resetAntigravityCliCache();
    const downgraded = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      forceRefresh: true,
      nowMs,
      commandRunner() {
        return { status: 0, stdout: "Usage of agy:\n", stderr: "" };
      },
    });
    assert.deepEqual(downgraded, { configured: false, limits_status: "unavailable" });

    // Exclusive create ("wx") verifies no cache file exists without a check-then-use pattern.
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify({
      cached_at: new Date(nowMs + 1_000).toISOString(),
      tertiary_window: { used_percent: 25, reset_at: new Date(nowMs + 3_600_000).toISOString(), limit_window_seconds: 604800 },
    }), { flag: "wx" });

    let cachedUnsupportedSpawns = 0;
    const maskedCheck = await fetchAntigravityLimits({
      home,
      env: {},
      platform: "darwin",
      globalBinDirs: [],
      nowMs: nowMs + 2_000,
      commandRunner() {
        cachedUnsupportedSpawns += 1;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(maskedCheck, { configured: false, limits_status: "unavailable" });
    assert.equal(cachedUnsupportedSpawns, 0);
    assert.equal(readAntigravityCliCache({ home, nowMs: nowMs + 2_000 }), null);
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

  it("returns the newer Antigravity reading instead of unavailable when superseded while waiting on other providers", async (t) => {
    const { poll, report } = quotaFixture(t);
    let releaseOtherProvider;
    const otherProviderReady = new Promise((resolve) => {
      releaseOtherProvider = resolve;
    });
    let otherProviderStarted;
    const otherStarted = new Promise((resolve) => { otherProviderStarted = resolve; });

    // Poll 1 (menu-bar-like selection) finishes Antigravity quickly with 50%,
    // then stays in flight waiting on DeepSeek.
    const poll1 = poll(0, report(50), {
      env: { DEEPSEEK_API_KEY: "test-key" },
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      fetchImpl: async () => {
        otherProviderStarted();
        await otherProviderReady;
        return { ok: false, status: 503 };
      },
    });
    await otherStarted;

    // Poll 2 (dashboard-like different selection) finishes with a newer 65% live reading.
    const poll2 = await poll(2_000, report(65), { devinEnabled: true });
    assert.equal(poll2.antigravity.configured, true);
    assert.equal(poll2.antigravity.secondary_window.used_percent, 65);
    assert.equal(poll2.antigravity.stale, false);

    // Poll 1 completes later: must return Poll 2's 65% (not "unavailable"),
    // preserve Poll 2's capture time, and skip caching its superseded aggregate.
    releaseOtherProvider();
    const res1 = await poll1;
    assert.equal(res1.antigravity.configured, true);
    assert.equal(res1.antigravity.limits_status, undefined);
    assert.equal(res1.antigravity.secondary_window.used_percent, 65);
    assert.equal(res1.antigravity.stale, false);
    assert.equal(res1.antigravity.provenance.captured_at, poll2.antigravity.provenance.captured_at);

    // Because Poll 1 skipped writing its cache partition, a follow-up with Poll 1's
    // selection executes freshly rather than returning Poll 1's aggregate.
    const followUp = await poll(3_000, report(70), {
      env: { DEEPSEEK_API_KEY: "test-key" },
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(followUp.antigravity.secondary_window.used_percent, 70);
  });

  it("filters expired windows when substituting a newer Antigravity observation into a superseded poll", async (t) => {
    const { poll, report } = quotaFixture(t);
    let started, finish;
    const ready = new Promise((resolve) => { started = resolve; });
    const slow = new Promise((resolve) => { finish = resolve; });

    const first = poll(0, () => { started(); return slow; });
    await ready;

    // Poll 2 succeeds at t=1s with a 5h window resetting at t=5s and a surviving weekly window.
    const second = await poll(1_000, report(60, 5_000), { devinEnabled: true });
    assert.equal(second.antigravity.secondary_window.used_percent, 60);

    // Advance clock past the 5h window's reset before Poll 1 completes.
    await poll(10_000, report(75), {
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS, // advance clock via fixture without polling Antigravity
    });
    finish(report(20));
    const old = await first;
    assert.equal(old.antigravity.configured, true);
    assert.equal(old.antigravity.secondary_window, null);
    assert.equal(old.antigravity.tertiary_window.used_percent, 15);
    assert.equal(old.antigravity.stale, true);
    assert.equal(cloudLimitsSnapshot(old), null);
  });

  it("keeps an in-flight Antigravity reading on unrelated cache-generation invalidation without caching it", async (t) => {
    const { home, poll, report } = quotaFixture(t);
    let started, finish;
    const ready = new Promise((resolve) => { started = resolve; });
    const slow = new Promise((resolve) => { finish = resolve; });

    const first = poll(0, () => { started(); return slow; });
    await ready;

    // Simulates saving an unrelated provider key (e.g. OpenCode Go / Cursor) while Poll 1 is in flight.
    resetUsageLimitsCache({ invalidateInFlight: true });
    finish(report(42));
    const res = await first;
    assert.equal(res.antigravity.configured, true);
    assert.equal(res.antigravity.secondary_window.used_percent, 42);
    // Must not persist to disk or aggregate cache under the invalidated generation.
    assert.equal(readAntigravityCliCache({ home }), null);
    const next = await poll(1_000, report(55));
    assert.equal(next.antigravity.secondary_window.used_percent, 55);
  });

  it("records fresh statusLine reads as observations so an older in-flight CLI poll cannot roll back quota", async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    let started, finish;
    const ready = new Promise((resolve) => { started = resolve; });
    const slow = new Promise((resolve) => { finish = resolve; });

    // Poll 1 starts live CLI at t=0 (will finish slowly with older 10%).
    const first = poll(0, () => { started(); return slow; });
    await ready;

    // A fresh statusLine arrives at t=1s (85%) and Poll 2 accepts it via the fast path at t=2s.
    statusLine(1_000, 85);
    const second = await poll(2_000, report(99), { devinEnabled: true });
    assert.equal(second.antigravity.source, "local-statusline");
    assert.equal(second.antigravity.secondary_window.used_percent, 85);

    // Poll 1 finishes at t=4s with stale 10%: must not overwrite CLI disk cache or return 10%.
    await poll(4_000, report(99), { hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
    finish(report(10));
    const old = await first;
    assert.equal(old.antigravity.source, "local-statusline");
    assert.equal(old.antigravity.secondary_window.used_percent, 85);
    assert.equal(readAntigravityCliCache({ home }), null);

    // Follow-up poll on Poll 1's selection must still see 85%, never rolled back to 10%.
    const after = await poll(5_000, networkFailure);
    assert.equal(after.antigravity.secondary_window.used_percent, 85);
  });

  it("does not let a concurrent poll reading a pre-existing statusLine cancel a manual forceRefresh", async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    // StatusLine was captured earlier at t=0s (40%).
    statusLine(0, 40);

    let cliStarted, finishCli;
    const cliReady = new Promise((resolve) => { cliStarted = resolve; });
    const cliDeferred = new Promise((resolve) => { finishCli = resolve; });

    // User triggers manual refresh at t=10s (forceRefresh=true), bypassing the t=0s statusLine.
    resetUsageLimitsCache();
    const manualRefresh = poll(10_000, () => { cliStarted(); return cliDeferred; }, { forceRefresh: true });
    await cliReady;

    // Concurrent background poll (different selection, forceRefresh=false) starts at t=10.5s,
    // reads the pre-existing t=0s statusLine (40%), and waits on DeepSeek until t=13s.
    let bgOtherStarted, releaseBgOther;
    const bgStarted = new Promise((resolve) => { bgOtherStarted = resolve; });
    const bgOtherDeferred = new Promise((resolve) => { releaseBgOther = resolve; });
    const background = poll(10_500, report(1), {
      devinEnabled: true,
      env: { DEEPSEEK_API_KEY: "test-key" },
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      fetchImpl: async () => {
        bgOtherStarted();
        await bgOtherDeferred;
        return { ok: false, status: 503 };
      },
    });
    await bgStarted;

    // Manual refresh finishes at t=12s with live 90%: must win, persist 90%, and return 90%.
    await poll(12_000, report(99), { hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
    finishCli(report(90));
    const refreshed = await manualRefresh;
    assert.equal(refreshed.antigravity.source, "official-cli");
    assert.equal(refreshed.antigravity.secondary_window.used_percent, 90);
    assert.equal(refreshed.antigravity.stale, false);
    assert.equal(readAntigravityCliCache({ home })?.secondary_window?.used_percent, 90);

    // Background poll finishing later at t=13s upgrades from the t=0s 40% statusLine to live 90%.
    releaseBgOther();
    const bgResult = await background;
    assert.equal(bgResult.antigravity.source, "official-cli");
    assert.equal(bgResult.antigravity.secondary_window.used_percent, 90);
  });

  it("records noCli observations (with fresh statusLine or uninstall) to block late CLI rollbacks", async (t) => {
    // Subcase A: CLI downgraded/unsupported while a fresh statusLine exists (noCli statusLine path).
    {
      const { home, poll, report, statusLine } = quotaFixture(t);
      let started, finish;
      const ready = new Promise((resolve) => { started = resolve; });
      const slow = new Promise((resolve) => { finish = resolve; });

      const first = poll(0, () => { started(); return slow; });
      await ready;

      // Replace binary so capability probe sees an unsupported older CLI, with a fresh statusLine.
      const agyPath = path.join(home, ".local", "bin", "agy");
      fs.writeFileSync(agyPath, "#!/bin/sh\n# downgraded older binary\n", { mode: 0o755 });
      statusLine(1_000, 82);
      const second = await poll(2_000, null, {
        forceRefresh: true,
        devinEnabled: true,
        commandRunner(_cmd, args) {
          if (args[1] === "--help") return { status: 0, stdout: "Usage of agy:\n" };
          assert.fail(`unexpected command after unsupported probe: ${args.join(" ")}`);
        },
      });
      assert.equal(second.antigravity.source, "local-statusline");
      assert.equal(second.antigravity.secondary_window.used_percent, 82);

      // Late completion from Poll 1 must not write antigravity-cli-quota.json or return 15%.
      finish(report(15));
      const old = await first;
      assert.equal(old.antigravity.source, "local-statusline");
      assert.equal(old.antigravity.secondary_window.used_percent, 82);
      assert.equal(readAntigravityCliCache({ home }), null);
    }

    // Subcase B: CLI uninstalled with no statusLine while Poll 1 is in flight.
    {
      const { home, poll, report } = quotaFixture(t);
      let started, finish;
      const ready = new Promise((resolve) => { started = resolve; });
      const slow = new Promise((resolve) => { finish = resolve; });

      const first = poll(0, () => { started(); return slow; });
      await ready;

      fs.rmSync(path.join(home, ".local", "bin", "agy"));
      const second = await poll(1_000, report(99), { devinEnabled: true });
      assert.deepEqual(second.antigravity, { configured: false, limits_status: "not_installed" });

      finish(report(15));
      const old = await first;
      assert.deepEqual(old.antigravity, { configured: false, limits_status: "not_installed" });
      assert.equal(readAntigravityCliCache({ home }), null);
    }
  });

  it("does not resurface pre-sign-out snapshots when clearing cache files fails", async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const cliPath = path.join(trackerDir, CLI_CACHE_FILE);
    const statuslinePath = path.join(trackerDir, "antigravity-statusline-quota.json");

    // Seed both CLI cache and a future-skewed (+30s) fresh statusLine snapshot.
    await poll(0, report(35));
    statusLine(30_000, 70);
    assert.equal(readAntigravityCliCache({ home })?.secondary_window?.used_percent, 35);
    assert.equal(readAntigravityStatusline({ home })?.secondary_window?.used_percent, 70);

    // Simulate non-writable / locked files where both rmSync and truncateSync fail.
    let failWrites = true;
    const origRm = fs.rmSync;
    const origTruncate = fs.truncateSync;
    const origRename = fs.renameSync;
    t.mock.method(fs, "rmSync", (target, opts) => {
      if (failWrites && (target === cliPath || target === statuslinePath)) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return origRm.call(fs, target, opts);
    });
    t.mock.method(fs, "truncateSync", (target, len) => {
      if (failWrites && (target === cliPath || target === statuslinePath)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return origTruncate.call(fs, target, len);
    });
    t.mock.method(fs, "renameSync", (src, dst) => {
      if (failWrites && (dst === cliPath || dst === statuslinePath)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return origRename.call(fs, src, dst);
    });

    // Sign-out runs at t=1s (even earlier than the +30s future-skewed statusLine stamp).
    resetUsageLimitsCache();
    const signedOut = await poll(1_000, signedOutResponse, { forceRefresh: true });
    assert.equal(signedOut.antigravity.limits_status, "unavailable");

    // Even though both old JSON files still sit on disk, neither read layer nor
    // normal poll (statusLine fast-path) nor fallback may resurface them.
    assert.equal(readAntigravityCliCache({ home }), null);
    assert.equal(readAntigravityStatusline({ home }), null);
    assert.equal(readAntigravityFallback({ home }), null);
    resetUsageLimitsCache();
    assert.equal((await poll(2_000, networkFailure)).antigravity.limits_status, "unavailable");

    // Re-signing in while disk writes are still blocked succeeds live, and a later
    // transient failure still must not resurrect the pre-sign-out disk file.
    resetUsageLimitsCache();
    const reSignedIn = await poll(3_000, report(12));
    assert.equal(reSignedIn.antigravity.secondary_window.used_percent, 12);
    resetUsageLimitsCache();
    assert.equal((await poll(4_000, networkFailure)).antigravity.limits_status, "unavailable");

    // Once the directory/lock recovers and a genuinely newer write lands, fallback resumes.
    failWrites = false;
    resetUsageLimitsCache();
    const recovered = await poll(35_000, report(18));
    assert.equal(recovered.antigravity.secondary_window.used_percent, 18);
    resetUsageLimitsCache();
    const fallbackAfterRecovery = await poll(36_000, networkFailure);
    assert.equal(fallbackAfterRecovery.antigravity.secondary_window.used_percent, 18);
    assert.equal(fallbackAfterRecovery.antigravity.stale, true);
  });

  it("suppresses pre-sign-out snapshots in a real read-only POSIX tracker directory", { skip: SKIP_POSIX_EXEC }, async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const cliPath = path.join(trackerDir, CLI_CACHE_FILE);
    const statuslinePath = path.join(trackerDir, "antigravity-statusline-quota.json");

    await poll(0, report(45));
    statusLine(500, 65);
    try {
      // Subcase 1: non-writable directory (0555) + non-writable files (0444) -> both rmSync and truncateSync fail.
      fs.chmodSync(cliPath, 0o444);
      fs.chmodSync(statuslinePath, 0o444);
      fs.chmodSync(trackerDir, 0o555);

      resetUsageLimitsCache();
      const signedOut = await poll(1_000, signedOutResponse, { forceRefresh: true });
      assert.equal(signedOut.antigravity.limits_status, "unavailable");
      assert.equal(readAntigravityCliCache({ home }), null);
      assert.equal(readAntigravityStatusline({ home }), null);

      resetUsageLimitsCache();
      const afterSignOut = await poll(2_000, networkFailure);
      assert.equal(afterSignOut.antigravity.limits_status, "unavailable");

      // Subcase 2: non-writable directory (0555) + writable files (0600) -> rmSync fails, truncateSync clears disk payload.
      fs.chmodSync(trackerDir, 0o700);
      fs.chmodSync(cliPath, 0o600);
      fs.chmodSync(statuslinePath, 0o600);
      resetUsageLimitsCache();
      await poll(3_000, report(55));
      statusLine(3_500, 75);
      fs.chmodSync(trackerDir, 0o555);

      resetUsageLimitsCache();
      const signedOutTruncated = await poll(4_000, signedOutResponse, { forceRefresh: true });
      assert.equal(signedOutTruncated.antigravity.limits_status, "unavailable");
      assert.equal(fs.readFileSync(cliPath, "utf8"), "");
      assert.equal(fs.readFileSync(statuslinePath, "utf8"), "");
      assert.equal(readAntigravityCliCache({ home }), null);
      assert.equal(readAntigravityStatusline({ home }), null);
    } finally {
      try { fs.chmodSync(trackerDir, 0o700); } catch {}
      try { fs.chmodSync(cliPath, 0o600); } catch {}
      try { fs.chmodSync(statuslinePath, 0o600); } catch {}
    }
  });

  it("never lets an already-recorded future-skewed statusLine lock out later polls or uninstalls", async (t) => {
    const { home, poll, report, statusLine } = quotaFixture(t);
    const statuslinePath = path.join(home, ".tokentracker", "tracker", "antigravity-statusline-quota.json");

    // Record a +30s future-skewed statusLine on Poll 1.
    statusLine(30_000, 70);
    const first = await poll(1_000, report(10));
    assert.equal(first.antigravity.source, "local-statusline");
    assert.equal(first.antigravity.secondary_window.used_percent, 70);

    // Delete the statusLine file and run a manual refresh at t=5s (still < 30s):
    // must NOT be superseded by Poll 1's already-recorded statusLine.
    fs.rmSync(statuslinePath);
    resetUsageLimitsCache();
    const refreshed = await poll(5_000, report(25), { forceRefresh: true });
    assert.equal(refreshed.antigravity.source, "official-cli");
    assert.equal(refreshed.antigravity.secondary_window.used_percent, 25);

    // Also verify noCli (uninstall with no statusLine) clears a future-skewed statusLine
    // so an older in-flight poll receives not_installed rather than the deleted statusLine.
    let started, finish;
    const ready = new Promise((resolve) => { started = resolve; });
    const slow = new Promise((resolve) => { finish = resolve; });
    resetUsageLimitsCache();
    const inFlight = poll(6_000, () => { started(); return slow; }, { forceRefresh: true });
    await ready;

    statusLine(40_000, 88);
    const slPoll = await poll(7_000, report(1), { devinEnabled: true });
    assert.equal(slPoll.antigravity.secondary_window.used_percent, 88);

    fs.rmSync(statuslinePath);
    fs.rmSync(path.join(home, ".local", "bin", "agy"));
    resetUsageLimitsCache();
    const uninstalled = await poll(8_000, report(1), {
      forceRefresh: true,
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
    });
    assert.deepEqual(uninstalled.antigravity, { configured: false, limits_status: "not_installed" });

    finish(report(15));
    const lateResult = await inFlight;
    assert.deepEqual(lateResult.antigravity, { configured: false, limits_status: "not_installed" });
  });

  it("supersedes a concurrent statusLine poll when an overlapping forceRefresh signs out (same-ms and future-skewed)", async (t) => {
    for (const skewOffset of [0, 30_000]) {
      const { home, poll, report, statusLine } = quotaFixture(t);
      statusLine(skewOffset, 70);

      let cliStarted, finishCli;
      const cliReady = new Promise((resolve) => { cliStarted = resolve; });
      const cliDeferred = new Promise((resolve) => { finishCli = resolve; });

      // Poll 1 (forceRefresh=true) skips the pre-existing statusLine and queries live CLI.
      const manual = poll(0, () => { cliStarted(); return cliDeferred; }, { forceRefresh: true });
      await cliReady;

      // Poll 2 (different selection, forceRefresh=false) reads the pre-existing statusLine
      // and waits on DeepSeek while Poll 1 completes with sign-out.
      let otherStarted, releaseOther;
      const bgReady = new Promise((resolve) => { otherStarted = resolve; });
      const bgDeferred = new Promise((resolve) => { releaseOther = resolve; });
      const bgPoll = poll(0, report(1), {
        devinEnabled: true,
        env: { DEEPSEEK_API_KEY: "test-key" },
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
        fetchImpl: async () => {
          otherStarted();
          await bgDeferred;
          return { ok: false, status: 503 };
        },
      });
      await bgReady;

      finishCli(signedOutResponse);
      const manualRes = await manual;
      assert.equal(manualRes.antigravity.limits_status, "unavailable");

      releaseOther();
      const bgRes = await bgPoll;
      assert.equal(bgRes.antigravity.limits_status, "unavailable");
      assert.equal(readAntigravityStatusline({ home }), null);

      // Follow-up poll on Poll 2's selection must NOT receive a cached pre-sign-out statusLine.
      const followUp = await poll(1_000, networkFailure, {
        devinEnabled: true,
        env: { DEEPSEEK_API_KEY: "test-key" },
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
        fetchImpl: async () => ({ ok: false, status: 503 }),
      });
      assert.equal(followUp.antigravity.limits_status, "unavailable");
    }
  });

  it("clamps far-future corrupted cache stamps during failed sign-out clear so later out-of-process statusLine writes recover", async (t) => {
    const { home, poll, report } = quotaFixture(t);
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const statuslinePath = path.join(trackerDir, "antigravity-statusline-quota.json");
    fs.mkdirSync(trackerDir, { recursive: true });

    // Seed a corrupted far-future statusLine file (year 2099).
    fs.writeFileSync(statuslinePath, JSON.stringify({
      cached_at: "2099-01-01T00:00:00.000Z",
      secondary_window: { used_percent: 99, reset_at: "2099-01-02T00:00:00.000Z", limit_window_seconds: 18000 },
    }));

    let failClear = true;
    const origRm = fs.rmSync;
    const origTruncate = fs.truncateSync;
    t.mock.method(fs, "rmSync", (target, opts) => {
      if (failClear && target === statuslinePath) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return origRm.call(fs, target, opts);
    });
    t.mock.method(fs, "truncateSync", (target, len) => {
      if (failClear && target === statuslinePath) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return origTruncate.call(fs, target, len);
    });

    const signedOut = await poll(0, signedOutResponse, { forceRefresh: true });
    assert.equal(signedOut.antigravity.limits_status, "unavailable");

    // Lock clears; an external statusLine process atomically replaces the file with a normal timestamp
    // (past the 60s skew clamp) without calling noteCacheFileWritten in this process.
    failClear = false;
    const freshStampMs = Date.now() + 65_000;
    const tmp = `${statuslinePath}.ext.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      cached_at: new Date(freshStampMs).toISOString(),
      secondary_window: { used_percent: 22, reset_at: new Date(freshStampMs + 3_600_000).toISOString(), limit_window_seconds: 18000 },
    }));
    fs.renameSync(tmp, statuslinePath);

    resetUsageLimitsCache();
    const recovered = await poll(66_000, report(99));
    assert.equal(recovered.antigravity.source, "local-statusline");
    assert.equal(recovered.antigravity.secondary_window.used_percent, 22);
  });

  it("supersedes a later-started fallback poll when an earlier-started poll signs out concurrently", async (t) => {
    const { home, poll, report } = quotaFixture(t);

    // Seed CLI disk cache so a later failing poll has a pre-sign-out fallback on disk.
    const initial = await poll(0, report(45));
    assert.equal(initial.antigravity.secondary_window.used_percent, 45);
    assert.equal(readAntigravityCliCache({ home })?.secondary_window?.used_percent, 45);

    let cliStarted, finishCli;
    const cliReady = new Promise((resolve) => { cliStarted = resolve; });
    const cliDeferred = new Promise((resolve) => { finishCli = resolve; });

    // Poll 1 (earlier startOrder, forceRefresh=true) begins live CLI and will return sign-out.
    const manual = poll(1_000, () => { cliStarted(); return cliDeferred; }, { forceRefresh: true });
    await cliReady;

    // Poll 2 (later startOrder, different selection) fails CLI immediately, takes the disk
    // fallback() path (ownKind === null) reading stale 45%, and waits on DeepSeek while Poll 1 signs out.
    let otherStarted, releaseOther;
    const bgReady = new Promise((resolve) => { otherStarted = resolve; });
    const bgDeferred = new Promise((resolve) => { releaseOther = resolve; });
    let fallbackHit;
    const fallbackDone = new Promise((resolve) => { fallbackHit = resolve; });
    const bgPoll = poll(1_500, () => {
      fallbackHit();
      return networkFailure;
    }, {
      devinEnabled: true,
      env: { DEEPSEEK_API_KEY: "test-key" },
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      fetchImpl: async () => {
        otherStarted();
        await bgDeferred;
        return { ok: false, status: 503 };
      },
    });
    await Promise.all([bgReady, fallbackDone]);
    // Let Poll 2's fetchAntigravityLimits finish reading the pre-sign-out disk fallback.
    await new Promise((resolve) => setImmediate(resolve));

    finishCli(signedOutResponse);
    const manualRes = await manual;
    assert.equal(manualRes.antigravity.limits_status, "unavailable");

    releaseOther();
    const bgRes = await bgPoll;
    assert.equal(bgRes.antigravity.configured, false);
    assert.equal(bgRes.antigravity.limits_status, "unavailable");
    assert.equal(readAntigravityCliCache({ home }), null);

    // Follow-up poll on Poll 2's selection must NOT get a cached pre-sign-out fallback.
    const followUp = await poll(2_000, networkFailure, {
      devinEnabled: true,
      env: { DEEPSEEK_API_KEY: "test-key" },
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(followUp.antigravity.configured, false);
    assert.equal(followUp.antigravity.limits_status, "unavailable");
  });

  it("honors a live manual-refresh causal fence over a skipped future-skewed statusLine while keeping genuinely newer statusLines", async (t) => {
    // Subcase A: skipped future-skewed statusLine (+30s) must not beat the live manual refresh that skipped it.
    {
      const { poll, report, statusLine } = quotaFixture(t);
      let started, finish;
      const ready = new Promise((resolve) => { started = resolve; });
      const slow = new Promise((resolve) => { finish = resolve; });

      // Poll 1 starts at t=0 before the future-skewed statusLine exists.
      const first = poll(0, () => { started(); return slow; });
      await ready;

      // Future-skewed statusLine (+30s, 70%) arrives and Poll 2 records it.
      statusLine(30_000, 70);
      const slPoll = await poll(2_000, report(1), { devinEnabled: true });
      assert.equal(slPoll.antigravity.source, "local-statusline");
      assert.equal(slPoll.antigravity.secondary_window.used_percent, 70);

      // Poll 3 runs a manual refresh at t=3s, skipping the +30s statusLine and returning live 90%.
      const manual = await poll(3_000, report(90), {
        forceRefresh: true,
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      });
      assert.equal(manual.antigravity.source, "official-cli");
      assert.equal(manual.antigravity.secondary_window.used_percent, 90);

      // Poll 1 completes late at t=4s: must receive Poll 3's live 90%, not Poll 2's skipped 70% statusLine.
      await poll(4_000, report(99), { hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
      finish(report(10));
      const late = await first;
      assert.equal(late.antigravity.source, "official-cli");
      assert.equal(late.antigravity.secondary_window.used_percent, 90);
      assert.equal(late.antigravity.stale, false);
      assert.equal(late.antigravity.provenance.captured_at, manual.antigravity.provenance.captured_at);
    }

    // Subcase B: a genuinely newer statusLine (+35s > +30s skipped fence) still beats the manual refresh.
    {
      const { poll, report, statusLine } = quotaFixture(t);
      let started, finish;
      const ready = new Promise((resolve) => { started = resolve; });
      const slow = new Promise((resolve) => { finish = resolve; });

      const first = poll(0, () => { started(); return slow; });
      await ready;

      statusLine(30_000, 70);
      const slOld = await poll(2_000, report(1), { devinEnabled: true });
      assert.equal(slOld.antigravity.secondary_window.used_percent, 70);

      const manual = await poll(3_000, report(90), {
        forceRefresh: true,
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["antigravity", "deepseek"].includes(id)),
      });
      assert.equal(manual.antigravity.secondary_window.used_percent, 90);

      // Genuinely newer statusLine (+35s, 95%) arrives after the manual refresh and is recorded.
      statusLine(35_000, 95);
      resetUsageLimitsCache();
      const slNew = await poll(3_500, report(1), { devinEnabled: true });
      assert.equal(slNew.antigravity.source, "local-statusline");
      assert.equal(slNew.antigravity.secondary_window.used_percent, 95);

      await poll(4_000, report(99), { hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
      finish(report(10));
      const late = await first;
      assert.equal(late.antigravity.source, "local-statusline");
      assert.equal(late.antigravity.secondary_window.used_percent, 95);
    }
  });
});
