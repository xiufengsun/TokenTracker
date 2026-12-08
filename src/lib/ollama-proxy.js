"use strict";

// Ollama keeps no token history. This transparent proxy listens where clients
// expect Ollama (127.0.0.1:11434), relays every request unchanged to the real
// server (moved to OLLAMA_HOST=127.0.0.1:11435) and appends one line per
// response to ollama-usage.jsonl: timestamp, model and token counts only —
// never prompts, responses, or request bodies.

const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const { StringDecoder } = require("node:string_decoder");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_LISTEN_PORT = 11434;
const DEFAULT_UPSTREAM = "http://127.0.0.1:11435";
const LEDGER_FILE = "ollama-usage.jsonl";
// A non-streamed answer is one JSON line; past this we stop sniffing (relay continues).
const MAX_LINE_BYTES = 8 * 1024 * 1024;
// OpenAI-compatible request bodies are buffered only to add stream_options;
// larger bodies are relayed as-is (usage then depends on the client asking).
const MAX_INSPECTED_REQUEST_BYTES = 8 * 1024 * 1024;
const USAGE_PATHS = new Set([
  "/api/chat",
  "/api/generate",
  "/api/embed",
  "/api/embeddings",
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/embeddings",
  "/v1/messages",
]);
// OpenAI-compatible streams only carry usage when the client asks for it.
const OPENAI_STREAM_PATHS = new Set(["/v1/chat/completions", "/v1/completions"]);

function resolveOllamaLedgerPath(trackerDir) {
  return path.join(trackerDir, LEDGER_FILE);
}

const CONFIG_FILE = "ollama-proxy.json";

function readOllamaProxyConfig(trackerDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(trackerDir, CONFIG_FILE), "utf8"));
    return {
      enabled: raw?.enabled === true,
      upstream: typeof raw?.upstream === "string" && raw.upstream ? raw.upstream : DEFAULT_UPSTREAM,
    };
  } catch (_e) {
    return { enabled: false, upstream: DEFAULT_UPSTREAM };
  }
}

function writeOllamaProxyConfig(trackerDir, config) {
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n", "utf8");
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Folds one JSON object from an Ollama / OpenAI / Anthropic-compatible response
// into `usage` ({ model, input, output }). Returns nothing; mutates usage.
function absorbUsageObject(obj, usage) {
  if (!obj || typeof obj !== "object") return;
  if (typeof obj.model === "string" && obj.model) usage.model = obj.model;
  // Ollama native: the final object (done: true) carries the counts.
  if (obj.done === true || obj.prompt_eval_count != null || obj.eval_count != null) {
    if (obj.prompt_eval_count != null) usage.input = toCount(obj.prompt_eval_count);
    if (obj.eval_count != null) usage.output = toCount(obj.eval_count);
  }
  // Anthropic-compatible /v1/messages stream.
  if (obj.type === "message_start" && obj.message) {
    if (typeof obj.message.model === "string") usage.model = obj.message.model;
    if (obj.message.usage) {
      usage.input = toCount(obj.message.usage.input_tokens);
      usage.output = Math.max(usage.output, toCount(obj.message.usage.output_tokens));
    }
  }
  const u = obj.usage;
  if (u && typeof u === "object") {
    if (u.prompt_tokens != null || u.completion_tokens != null) {
      usage.input = toCount(u.prompt_tokens);
      usage.output = toCount(u.completion_tokens);
    } else {
      if (u.input_tokens != null) usage.input = toCount(u.input_tokens);
      if (u.output_tokens != null) usage.output = toCount(u.output_tokens);
    }
  }
}

// Incremental line splitter over NDJSON / SSE / plain JSON response bodies.
function createUsageSniffer() {
  const usage = { model: null, input: 0, output: 0 };
  let partial = "";
  let overflow = false;
  // Keeps multi-byte characters intact when they straddle two chunks.
  const decoder = new StringDecoder("utf8");
  const handleLine = (line) => {
    let text = line.trim();
    if (text.startsWith("data:")) text = text.slice(5).trim();
    if (!text || text[0] !== "{") return;
    try {
      absorbUsageObject(JSON.parse(text), usage);
    } catch (_e) {}
  };
  return {
    write(chunk) {
      if (overflow) return;
      partial += decoder.write(chunk);
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const line of lines) handleLine(line);
      if (partial.length > MAX_LINE_BYTES) {
        overflow = true;
        partial = "";
      }
    },
    end() {
      if (!overflow) partial += decoder.end();
      if (!overflow && partial) handleLine(partial);
      partial = "";
      return usage;
    },
  };
}

// Model ids come from upstream responses: keep them a short, single printable line.
function cleanModelId(model) {
  return String(model || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
}

function appendUsage(ledgerPath, { model: rawModel, input, output, endpoint, at = new Date() }) {
  const model = cleanModelId(rawModel);
  if (!model || input + output <= 0) return false;
  const line = JSON.stringify({
    at: at.toISOString(),
    model,
    input_tokens: input,
    output_tokens: output,
    endpoint,
  });
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.appendFileSync(ledgerPath, line + "\n", { encoding: "utf8", mode: 0o600 });
  return true;
}

// Asks OpenAI-compatible streams for their final usage chunk. Returns the
// original buffer when the body is not a JSON object or already decides.
function withStreamUsage(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (!parsed || parsed.stream !== true || parsed.stream_options) return body;
    parsed.stream_options = { include_usage: true };
    return Buffer.from(JSON.stringify(parsed), "utf8");
  } catch (_e) {
    return body;
  }
}

function sendBadGateway(res, error) {
  if (res.headersSent) {
    res.destroy(error);
    return;
  }
  res.writeHead(502, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: `TokenTracker Ollama proxy: upstream unavailable (${error.code || error.message})` }));
}

// `upstream` is a URL string, or a function returning { hostname, port } so the
// running proxy can follow Ollama between its two layouts (see startOllamaProxy).
function createOllamaProxyHandler({ upstream = DEFAULT_UPSTREAM, ledgerPath, onError = () => {} } = {}) {
  const fixed = typeof upstream === "string" ? new URL(upstream) : null;
  const resolveTarget = () => (fixed ? { hostname: fixed.hostname.replace(/^\[|\]$/g, ""), port: fixed.port } : upstream());
  return (req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    const sniff = USAGE_PATHS.has(pathname) && req.method === "POST";
    // body: a rewritten buffer to send as-is; prefix: chunks already read from
    // req before the rest is piped; neither: pipe req straight through.
    const forward = ({ body, prefix } = {}) => {
      const target = resolveTarget();
      const headers = { ...req.headers, host: `127.0.0.1:${target.port}` };
      if (body) {
        headers["content-length"] = String(body.length);
        delete headers["transfer-encoding"];
      }
      const upstreamReq = http.request(
        { hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          const sniffer = sniff && upstreamRes.statusCode === 200 ? createUsageSniffer() : null;
          upstreamRes.on("data", (chunk) => {
            if (sniffer) sniffer.write(chunk);
            // Honor a slow client instead of buffering the whole answer in memory.
            if (!res.write(chunk)) {
              upstreamRes.pause();
              res.once("drain", () => upstreamRes.resume());
            }
          });
          upstreamRes.on("end", () => {
            res.end();
            if (!sniffer) return;
            try {
              appendUsage(ledgerPath, { ...sniffer.end(), endpoint: pathname });
            } catch (e) {
              onError(e);
            }
          });
          upstreamRes.on("error", (e) => res.destroy(e));
        },
      );
      upstreamReq.on("error", (e) => sendBadGateway(res, e));
      res.on("close", () => {
        if (!res.writableFinished) upstreamReq.destroy();
      });
      if (body) {
        upstreamReq.end(body);
        return;
      }
      for (const chunk of prefix || []) upstreamReq.write(chunk);
      req.pipe(upstreamReq);
    };

    if (!OPENAI_STREAM_PATHS.has(pathname) || req.method !== "POST") {
      forward();
      return;
    }
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size <= MAX_INSPECTED_REQUEST_BYTES) return;
      req.off("data", onData);
      req.off("end", onEnd);
      forward({ prefix: chunks });
    };
    const onEnd = () => forward({ body: withStreamUsage(Buffer.concat(chunks)) });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", (e) => sendBadGateway(res, e));
  };
}

function createOllamaProxyServer(options) {
  return http.createServer(createOllamaProxyHandler(options));
}

// Reaches a wildcard-bound Ollama without hitting the proxy's own sockets.
const LOOPBACK_LINK_LOCAL = "fe80::1%lo0";

function probeTcp(hostname, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function externalAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.internal || (entry.family === "IPv6" && entry.address.startsWith("fe80:"))) continue;
      out.push(entry.address);
    }
  }
  return out;
}

// Two layouts, re-detected every `reconcileMs`, so toggling Ollama.app's
// "Expose Ollama to the network" never breaks Ollama nor stops counting:
// - exposed: Ollama owns the wildcard *:11434. Specific-address binds win over
//   a wildcard, so the proxy binds loopback + every LAN address on 11434 and
//   relays to Ollama through fe80::1%lo0 (an address it never binds itself).
// - local: Ollama follows OLLAMA_HOST to 127.0.0.1:11435 and the proxy binds
//   loopback only, so nothing gets exposed that the user did not expose.
function startOllamaProxy({
  trackerDir,
  upstream = DEFAULT_UPSTREAM,
  listenPort = DEFAULT_LISTEN_PORT,
  reconcileMs = 15_000,
  log = () => {},
  probe = probeTcp,
  listAddresses = externalAddresses,
  // Re-read on every reconcile, so `ollama-proxy enable|disable` applies to a
  // running server within reconcileMs instead of waiting for a restart.
  isEnabled = () => true,
} = {}) {
  const local = new URL(upstream);
  const localTarget = { hostname: local.hostname, port: Number(local.port) };
  if (localTarget.port === Number(listenPort)) {
    throw new Error("Ollama proxy upstream must differ from its listen port");
  }
  let target = localTarget;
  const handler = createOllamaProxyHandler({
    upstream: () => target,
    ledgerPath: resolveOllamaLedgerPath(trackerDir),
    onError: (e) => log(`Ollama proxy ledger warning: ${e.message}`),
  });
  const servers = new Map();
  const pending = new Set();
  const warned = new Set();
  let stopped = false;
  let timer = null;
  let mode = null;

  const bind = (address) =>
    new Promise((resolve) => {
      const server = http.createServer(handler);
      pending.add(server);
      server.once("error", (e) => {
        pending.delete(server);
        const key = `${address}:${e.code}`;
        if (!warned.has(key)) {
          warned.add(key);
          log(`Ollama proxy cannot listen on ${address}:${listenPort} (${e.code})`);
        }
        resolve();
      });
      server.listen(listenPort, address, () => {
        pending.delete(server);
        if (stopped) server.close();
        else servers.set(address, server);
        resolve();
      });
    });

  const reconcile = async () => {
    if (stopped) return;
    let enabled = false;
    try {
      enabled = isEnabled();
    } catch (_e) {}
    if (!enabled) {
      for (const server of servers.values()) server.close();
      servers.clear();
      if (mode !== "off") {
        if (mode) log("Ollama proxy disabled");
        mode = "off";
      }
      timer = setTimeout(reconcile, reconcileMs);
      timer.unref?.();
      return;
    }
    const exposed = await probe(LOOPBACK_LINK_LOCAL, listenPort);
    target = exposed ? { hostname: LOOPBACK_LINK_LOCAL, port: Number(listenPort) } : localTarget;
    const wanted = new Set(["127.0.0.1", "::1", ...(exposed ? listAddresses() : [])]);
    for (const [address, server] of servers) {
      if (!wanted.has(address)) {
        server.close();
        servers.delete(address);
      }
    }
    for (const address of wanted) {
      if (!servers.has(address) && !stopped) await bind(address);
    }
    const nextMode = exposed ? "exposed" : "local";
    if (nextMode !== mode) {
      mode = nextMode;
      log(`Ollama proxy (${mode}) on ${[...servers.keys()].join(", ")}:${listenPort} -> ${target.hostname}:${target.port}`);
    }
    if (!stopped) {
      timer = setTimeout(reconcile, reconcileMs);
      timer.unref?.();
    }
  };
  const ready = reconcile();

  return {
    ready,
    addresses: () => [...servers.keys()],
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      for (const server of [...servers.values(), ...pending]) server.close();
      servers.clear();
      pending.clear();
    },
  };
}

module.exports = {
  DEFAULT_LISTEN_PORT,
  DEFAULT_UPSTREAM,
  createOllamaProxyServer,
  createUsageSniffer,
  probeTcp,
  readOllamaProxyConfig,
  resolveOllamaLedgerPath,
  writeOllamaProxyConfig,
  startOllamaProxy,
};
