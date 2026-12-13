const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const { LOCAL_BIND_HOST, getLocalServerUrl, parseArgs } = require("../src/commands/serve");
const { createLocalApiHandler } = require("../src/lib/local-api");
const { run } = require("../src/cli");

function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.end(rawRequest);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

function parseRawHttpResponse(raw) {
  const sepIdx = raw.indexOf("\r\n\r\n");
  const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  let body = sepIdx >= 0 ? raw.slice(sepIdx + 4) : "";
  if (/transfer-encoding:\s*chunked/i.test(head)) {
    let decoded = "";
    let rest = body;
    while (rest.length > 0) {
      const lineEnd = rest.indexOf("\r\n");
      if (lineEnd < 0) break;
      const sizeHex = rest.slice(0, lineEnd).split(";")[0].trim();
      const size = parseInt(sizeHex, 16);
      if (!Number.isFinite(size) || size === 0) break;
      const start = lineEnd + 2;
      decoded += rest.slice(start, start + size);
      rest = rest.slice(start + size + 2);
    }
    body = decoded;
  }
  return { head, body };
}

test("serve parseArgs parses repeatable and comma-separated --local-host flags and env fallback", () => {
  assert.equal(LOCAL_BIND_HOST, "127.0.0.1");
  assert.equal(getLocalServerUrl(7680), "http://127.0.0.1:7680");

  const single = parseArgs(["--local-host", "tokentracker.local"], {});
  assert.deepEqual(single.localHosts, ["tokentracker.local"]);
  assert.equal(single.localHostsExplicit, true);

  const equalsForm = parseArgs(["--local-host=TOKENTRACKER.LOCAL."], {});
  assert.deepEqual(equalsForm.localHosts, ["tokentracker.local"]);
  assert.equal(equalsForm.localHostsExplicit, true);

  const combined = parseArgs(
    ["--local-host", "a.local,b.local", "--local-host=b.local", "--local-host", "tracker.home.arpa"],
    { TOKENTRACKER_LOCAL_HOSTS: "env.local" },
  );
  assert.deepEqual(combined.localHosts, ["a.local", "b.local", "tracker.home.arpa"]);
  assert.equal(combined.localHostsExplicit, true);

  const fromEnv = parseArgs([], { TOKENTRACKER_LOCAL_HOSTS: "env.local, 192.168.1.50, tracker.dev" });
  assert.deepEqual(fromEnv.localHosts, ["env.local", "tracker.dev"]);
  assert.equal(fromEnv.localHostsExplicit, false);
});

test("serve parseArgs rejects missing, empty, or invalid --local-host values", () => {
  for (const argv of [
    ["--local-host"],
    ["--local-host", ""],
    ["--local-host="],
    ["--local-host", "   "],
    ["--local-host", "tokentracker.local, "],
    ["--local-host", "--no-open"],
    ["--local-host", "192.168.1.50"],
    ["--local-host", "100.64.0.1"],
    ["--local-host", "tokentracker.cc"],
    ["--local-host", "www.tokentracker.cc"],
    ["--local-host", "*.local"],
    ["--local-host", "http://tokentracker.local"],
    ["--local-host", "tokentracker.local:7680"],
    ["--local-host", "user@tokentracker.local"],
    ["--local-host", "bad host"],
  ]) {
    assert.throws(() => parseArgs(argv, {}), /--local-host/, `expected throw for ${JSON.stringify(argv)}`);
  }
});

test("cli printHelp documents --local-host on serve", async () => {
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run(["--help"]);
  } finally {
    process.stdout.write = origWrite;
  }
  const help = chunks.join("");
  assert.match(help, /serve .*\[--local-host <host>\]/);
});

test("serve Host/X-Forwarded-Host guard runs before URL parsing and enforces untrusted_host 403", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-serve-host-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const handleApi = createLocalApiHandler({ queuePath, localHosts: ["tokentracker.local"] });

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
      const handled = await handleApi(req, res, url);
      if (!handled) {
        res.writeHead(404);
        res.end("Not Found");
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("Internal Server Error");
      }
    }
  });
  await new Promise((resolve) => server.listen(0, LOCAL_BIND_HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const port = server.address().port;

  // Allowed Host headers: *.localhost and configured alias
  for (const host of [`tokentracker.localhost:${port}`, `tokentracker.local:${port}`, `127.0.0.1:${port}`]) {
    const raw = await sendRawHttp(
      port,
      `GET /api/runtime-config.js HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
    );
    const { head, body } = parseRawHttpResponse(raw);
    assert.match(head, /^HTTP\/1\.1 200 OK\r\n/);
    const ctx = { window: {} };
    vm.runInNewContext(body, ctx);
    assert.deepEqual(Array.from(ctx.window.__TOKENTRACKER_RUNTIME_CONFIG__.localHosts), ["tokentracker.local"]);
  }

  // Rejected Host / X-Forwarded-Host headers (including malformed Host that would otherwise throw ERR_INVALID_URL -> 500)
  for (const headerBlock of [
    "Host: 192.168.1.50:7680",
    "Host: mybox.ts.net:7680",
    "Host: localhost.evil.com:7680",
    "Host: bad host",
    "Host: evil:badport",
    `Host: tokentracker.localhost:${port}\r\nX-Forwarded-Host: evil.example`,
    `Host: tokentracker.localhost:${port}\r\nX-Forwarded-Host: tokentracker.localhost, `,
  ]) {
    const raw = await sendRawHttp(
      port,
      `GET /api/local-auth HTTP/1.1\r\n${headerBlock}\r\nConnection: close\r\n\r\n`,
    );
    const { head, body: rawBody } = parseRawHttpResponse(raw);
    assert.match(head, /^HTTP\/1\.1 403 Forbidden\r\n/, `expected 403 for ${headerBlock}`);
    assert.match(head, /Cache-Control:\s*no-store/i);
    const body = JSON.parse(rawBody);
    assert.deepEqual(body, { code: "untrusted_host", error: "Host not allowed." });
  }
});

test("CLI serve fails fast when given an invalid --local-host", () => {
  const result = cp.spawnSync(
    process.execPath,
    [path.join(__dirname, "..", "bin", "tracker.js"), "serve", "--local-host", "192.168.1.50"],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid --local-host hostname: "192\.168\.1\.50"/);
});
