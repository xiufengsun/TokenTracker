"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

function createRequest({ method = "GET", headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  process.nextTick(() => req.emit("end"));
  return req;
}

function createResponse() {
  return {
    statusCode: null,
    headers: null,
    body: Buffer.alloc(0),
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(chunk) {
      this.body = chunk ? Buffer.from(chunk) : Buffer.alloc(0);
    },
  };
}

async function getLocalAuthToken(handler) {
  const res = createResponse();
  const handled = await handler(
    createRequest({ method: "GET" }),
    res,
    new URL("http://127.0.0.1/api/local-auth"),
  );
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body.toString("utf8")).token;
}

function installAntigravityStub(home) {
  const platform = process.platform;
  const binary = platform === "win32"
    ? path.join(home, "AppData", "Local", "agy", "bin", "agy.exe")
    : path.join(home, ".local", "bin", "agy");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, platform === "win32" ? "MZ" : "#!/bin/sh\n", { mode: 0o755 });
  return binary;
}

function isAgyCommand(command) {
  return /^agy(?:\.exe)?$/i.test(path.basename(String(command)));
}

describe("Reset Radar hidden providers", () => {
  it("accepts hidden=<csv> only with local auth and never invokes a hidden agy", async (t) => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-hidden-"));
    const queuePath = path.join(tmpHome, ".tokentracker", "tracker", "queue.jsonl");
    fs.mkdirSync(path.dirname(queuePath), { recursive: true });
    fs.writeFileSync(queuePath, "");
    const agyBinary = installAntigravityStub(tmpHome);

    const usageLimits = require("../src/lib/usage-limits");
    const resetRadar = require("../src/lib/reset-radar");
    const originalGetUsageLimits = usageLimits.getUsageLimits;
    const originalGetLocalResetRadar = resetRadar.getLocalResetRadar;
    const { USAGE_LIMITS_PROVIDER_IDS } = usageLimits;
    const calls = [];
    const forwardedHidden = [];
    let aggregateCalls = 0;

    usageLimits.resetUsageLimitsCache({ invalidateInFlight: true });
    // Keep the real aggregate behind the route, but inject every provider
    // boundary: no network, no host keychain, no real agy subprocess.
    usageLimits.getUsageLimits = async (options) => {
      aggregateCalls += 1;
      forwardedHidden.push(options.hiddenProviders);
      return originalGetUsageLimits({
        ...options,
        home: tmpHome,
        trackerDir: path.dirname(queuePath),
        env: {
          PATH: "",
          Path: "",
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          LOCALAPPDATA: path.join(tmpHome, "AppData", "Local"),
        },
        globalBinDirs: [],
        providerTimeoutMs: 5000,
        commandRunner(command, args) {
          calls.push({ command, args });
          if (isAgyCommand(command) && args.includes("--help")) {
            return { status: 0, stdout: "", stderr: "Usage: agy usage [flags]\n" };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          headers: { get: () => null },
          json: async () => ({}),
        }),
      });
    };
    resetRadar.getLocalResetRadar = async () => ({
      events: [],
      history: [],
      local_verification_enabled: true,
      read_only_credit_guard: true,
    });

    t.after(() => {
      usageLimits.getUsageLimits = originalGetUsageLimits;
      resetRadar.getLocalResetRadar = originalGetLocalResetRadar;
      usageLimits.resetUsageLimitsCache({ invalidateInFlight: true });
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });
    assert.ok(fs.existsSync(agyBinary));

    const handler = require("../src/lib/local-api").createLocalApiHandler({ queuePath });
    const token = await getLocalAuthToken(handler);

    async function requestRadar({ hidden, authToken } = {}) {
      const params = new URLSearchParams();
      if (hidden !== undefined) params.set("hidden", hidden);
      const query = params.size ? `?${params}` : "";
      const headers = authToken ? { "x-tokentracker-local-auth": authToken } : {};
      const res = createResponse();
      const handled = await handler(
        createRequest({ method: "GET", headers }),
        res,
        new URL(`http://127.0.0.1/functions/tokentracker-reset-radar${query}`),
      );
      assert.equal(handled, true);
      return res;
    }

    // An unauthenticated hidden list is rejected before any aggregate work,
    // matching the usage-limits gate: it must not scope the radar's reads.
    for (const authToken of [undefined, "wrong-token"]) {
      const res = await requestRadar({ hidden: "antigravity", authToken });
      assert.equal(res.statusCode, 401, `hidden with token=${authToken} must 401`);
      assert.deepEqual(JSON.parse(res.body.toString("utf8")), { error: "Unauthorized" });
    }
    assert.equal(aggregateCalls, 0, "unauthorized hidden list reached the aggregate");
    assert.equal(calls.filter((call) => isAgyCommand(call.command)).length, 0);

    // Authenticated hidden=antigravity: the hidden provider's CLI is never run.
    const hiddenRes = await requestRadar({ hidden: "antigravity", authToken: token });
    assert.equal(hiddenRes.statusCode, 200);
    const hiddenForwarded = forwardedHidden.at(-1);
    assert.ok(
      hiddenForwarded.includes("antigravity"),
      "the authenticated hidden list must be forwarded to the aggregate",
    );
    assert.ok(
      hiddenForwarded.includes("zcode"),
      "providers outside the radar scope stay excluded as before",
    );
    assert.ok(
      !hiddenForwarded.includes("codex") && !hiddenForwarded.includes("claude"),
      "visible radar providers stay fetchable",
    );
    assert.equal(
      calls.filter((call) => isAgyCommand(call.command)).length,
      0,
      "a hidden Antigravity provider must never spawn agy",
    );

    // Legacy request without hidden keeps its old behavior: all three radar
    // providers are queried and agy is invoked again, without requiring auth.
    const legacyRes = await requestRadar();
    assert.equal(legacyRes.statusCode, 200);
    assert.equal(aggregateCalls, 2);
    assert.deepEqual(
      [...forwardedHidden.at(-1)].sort(),
      USAGE_LIMITS_PROVIDER_IDS
        .filter((id) => !["codex", "claude", "antigravity"].includes(id))
        .sort(),
      "without hidden the radar still scopes the aggregate to its three providers",
    );
    assert.ok(
      calls.some((call) => isAgyCommand(call.command) && call.args.includes("--help")),
      "without hidden the radar still probes the Antigravity CLI",
    );

    // Unknown-only hidden values normalize to nothing and do not require auth.
    const unknownRes = await requestRadar({ hidden: "not-a-provider" });
    assert.equal(unknownRes.statusCode, 200);
    assert.deepEqual(
      [...forwardedHidden.at(-1)].sort(),
      USAGE_LIMITS_PROVIDER_IDS
        .filter((id) => !["codex", "claude", "antigravity"].includes(id))
        .sort(),
      "unknown-only hidden values normalize to nothing and keep the legacy fetch",
    );
  });
});
