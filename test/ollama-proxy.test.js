const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createOllamaProxyServer, createUsageSniffer, startOllamaProxy } = require("../src/lib/ollama-proxy");
const { parseOllamaIncremental } = require("../src/lib/rollout");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function post(port, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

// Fake Ollama: native NDJSON stream, OpenAI SSE (usage only when asked) and Anthropic SSE.
function fakeOllama(seen) {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      seen.push({ path: req.url, body });
      if (req.url === "/api/chat") {
        res.write(JSON.stringify({ model: "qwen3:0.6b", message: { content: "secret answer" }, done: false }) + "\n");
        res.end(JSON.stringify({ model: "qwen3:0.6b", done: true, prompt_eval_count: 12, eval_count: 30 }) + "\n");
      } else if (req.url === "/v1/chat/completions") {
        res.write(`data: ${JSON.stringify({ model: "llama3.2", choices: [{ delta: { content: "secret" } }] })}\n\n`);
        if (body.stream_options?.include_usage) {
          res.write(`data: ${JSON.stringify({ model: "llama3.2", choices: [], usage: { prompt_tokens: 7, completion_tokens: 9 } })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
      } else if (req.url === "/v1/messages") {
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "gpt-oss:20b", usage: { input_tokens: 100, output_tokens: 1 } } })}\n\n`);
        res.end(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 40 } })}\n\n`);
      } else {
        res.end("{}");
      }
    });
  });
}

test("Ollama proxy relays responses unchanged and ledgers token counts only", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const seen = [];
  const upstream = fakeOllama(seen);
  const upstreamPort = await listen(upstream);
  const ledgerPath = path.join(dir, "ollama-usage.jsonl");
  const proxy = createOllamaProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const native = await post(port, "/api/chat", { model: "qwen3:0.6b", messages: [{ role: "user", content: "secret prompt" }] });
  assert.equal(native.status, 200);
  assert.ok(native.text.includes("secret answer"), "body relayed unchanged");
  await post(port, "/v1/chat/completions", { model: "llama3.2", stream: true, messages: [] });
  assert.deepEqual(seen[1].body.stream_options, { include_usage: true });
  await post(port, "/v1/messages", { model: "gpt-oss:20b", stream: true, messages: [] });
  await post(port, "/api/tags", {});

  const rows = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map(({ model, input_tokens, output_tokens, endpoint }) => ({ model, input_tokens, output_tokens, endpoint })),
    [
      { model: "qwen3:0.6b", input_tokens: 12, output_tokens: 30, endpoint: "/api/chat" },
      { model: "llama3.2", input_tokens: 7, output_tokens: 9, endpoint: "/v1/chat/completions" },
      { model: "gpt-oss:20b", input_tokens: 100, output_tokens: 40, endpoint: "/v1/messages" },
    ],
  );
  assert.ok(!fs.readFileSync(ledgerPath, "utf8").includes("secret"));
});

test("Ollama proxy answers 502 when Ollama is down", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const proxy = createOllamaProxyServer({ upstream: "http://127.0.0.1:9", ledgerPath: path.join(dir, "l.jsonl") });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const res = await post(port, "/api/chat", {});
  assert.equal(res.status, 502);
});

test("Ollama ledger parser buckets usage once and resumes from its offset", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "ollama-usage.jsonl");
  const queuePath = path.join(dir, "queue.jsonl");
  const line = (at, input, output) =>
    JSON.stringify({ at, model: "qwen3:0.6b", input_tokens: input, output_tokens: output, endpoint: "/api/chat" }) + "\n";
  fs.writeFileSync(ledgerPath, line("2026-11-29T10:05:00.000Z", 10, 20) + line("2026-11-29T10:20:00.000Z", 1, 2));
  const cursors = {};

  const first = await parseOllamaIncremental({ ledgerPath, cursors, queuePath });
  assert.equal(first.eventsAggregated, 2);
  const again = await parseOllamaIncremental({ ledgerPath, cursors, queuePath });
  assert.equal(again.eventsAggregated, 0, "no double count");

  fs.appendFileSync(ledgerPath, line("2026-11-29T10:25:00.000Z", 100, 0) + '{"at":"partial');
  const third = await parseOllamaIncremental({ ledgerPath, cursors, queuePath });
  assert.equal(third.eventsAggregated, 1, "partial line waits");

  const entries = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const latest = entries.filter((e) => e.source === "ollama").at(-1);
  assert.equal(latest.hour_start, "2026-11-29T10:00:00.000Z");
  assert.equal(latest.model, "qwen3:0.6b");
  assert.equal(latest.input_tokens, 111);
  assert.equal(latest.output_tokens, 22);
  assert.equal(latest.total_tokens, 133);
});

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function nativeUpstream(label) {
  return http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end(JSON.stringify({ model: label, done: true, prompt_eval_count: 1, eval_count: 2 }) + "\n"));
  });
}

test("Ollama proxy relays to the moved Ollama when it is not exposed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const upstream = nativeUpstream("local-layout");
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const proxy = startOllamaProxy({
    trackerDir: dir,
    upstream: `http://127.0.0.1:${upstreamPort}`,
    listenPort: port,
    probe: async () => false,
    listAddresses: () => ["192.0.2.10"],
  });
  t.after(() => {
    proxy.stop();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await proxy.ready;
  assert.deepEqual(proxy.addresses().sort(), ["127.0.0.1", "::1"], "never exposes what Ollama does not");
  const res = await post(port, "/api/chat", {});
  assert.ok(res.text.includes("local-layout"));
});

test("Ollama proxy shares the port with a network-exposed Ollama", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const port = await freePort();
  const exposed = nativeUpstream("exposed-layout");
  await new Promise((resolve) => exposed.listen(port, "::", resolve));
  const proxy = startOllamaProxy({ trackerDir: dir, listenPort: port, listAddresses: () => [] });
  t.after(() => {
    proxy.stop();
    exposed.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await proxy.ready;
  assert.deepEqual(proxy.addresses().sort(), ["127.0.0.1", "::1"]);
  const res = await post(port, "/api/chat", {});
  assert.ok(res.text.includes("exposed-layout"));
  const ledger = fs.readFileSync(path.join(dir, "ollama-usage.jsonl"), "utf8");
  assert.ok(ledger.includes('"model":"exposed-layout"'), "request went through the proxy");
});

test("local runtimes are never priced per token, even for same-named public models", async () => {
  const pricing = require("../src/lib/pricing");
  await pricing.ensurePricingLoaded?.();
  const row = (source, model) => ({
    source, model, input_tokens: 1e6, output_tokens: 1e6,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
  });
  assert.equal(pricing.computeRowCost(row("ollama", "claude-sonnet-4-6")), 0);
  assert.equal(pricing.computeRowCost(row("mlx", "claude-sonnet-4-6")), 0);
  assert.ok(pricing.computeRowCost(row("claude", "claude-sonnet-4-6")) > 0, "control: the public model is priced");
});

test("Ollama proxy writes a single-line, bounded model id", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end(JSON.stringify({ model: "evil\nmodel" + "x".repeat(500), done: true, prompt_eval_count: 1, eval_count: 1 })));
  });
  const upstreamPort = await listen(upstream);
  const ledgerPath = path.join(dir, "ollama-usage.jsonl");
  const proxy = createOllamaProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await post(port, "/api/chat", {});
  const lines = fs.readFileSync(ledgerPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const { model } = JSON.parse(lines[0]);
  assert.ok(model.startsWith("evilmodel"));
  assert.equal(model.length, 200);
});

test("a disabled proxy binds nothing until its config enables it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  const port = await freePort();
  let enabled = false;
  const proxy = startOllamaProxy({
    trackerDir: dir, upstream: "http://127.0.0.1:9", listenPort: port, reconcileMs: 50,
    probe: async () => false, isEnabled: () => enabled,
  });
  t.after(() => {
    proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await proxy.ready;
  assert.deepEqual(proxy.addresses(), []);
  enabled = true;
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(proxy.addresses().includes("127.0.0.1"));
  enabled = false;
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(proxy.addresses(), []);
});

test("usage sniffer keeps a multi-byte model id split across chunks", () => {
  const sniffer = createUsageSniffer();
  const bytes = Buffer.from(JSON.stringify({ model: "modèle", done: true, prompt_eval_count: 1, eval_count: 2 }) + "\n");
  const cut = bytes.indexOf(Buffer.from("è")) + 1;
  sniffer.write(bytes.subarray(0, cut));
  sniffer.write(bytes.subarray(cut));
  assert.equal(sniffer.end().model, "modèle");
});

test("oversized OpenAI request bodies are relayed unchanged", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ollama-"));
  let received = 0;
  const upstream = http.createServer((req, res) => {
    req.on("data", (c) => (received += c.length));
    req.on("end", () => res.end("{}"));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createOllamaProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath: path.join(dir, "l.jsonl") });
  const port = await listen(proxy);
  t.after(() => {
    proxy.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const big = { model: "m", stream: true, messages: [{ role: "user", content: "x".repeat(9 * 1024 * 1024) }] };
  const res = await post(port, "/v1/chat/completions", big);
  assert.equal(res.status, 200);
  assert.equal(received, Buffer.byteLength(JSON.stringify(big)));
});
