"use strict";

// Ollama keeps no token history. This transparent proxy listens where clients
// expect Ollama (127.0.0.1:11434), relays every request unchanged to the real
// server (moved to OLLAMA_HOST=127.0.0.1:11435) and appends one line per
// response to ollama-usage.jsonl: timestamp, model and token counts only —
// never prompts, responses, or request bodies.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_LISTEN_PORT = 11434;
const DEFAULT_UPSTREAM = "http://127.0.0.1:11435";
const LEDGER_FILE = "ollama-usage.jsonl";
// A non-streamed answer is one JSON line; past this we stop sniffing (relay continues).
const MAX_LINE_BYTES = 8 * 1024 * 1024;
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
      // 0.0.0.0 only when it takes over Ollama.app's "Expose to the network".
      listenHost: raw?.listenHost === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
      restoreExpose: raw?.restoreExpose === true,
    };
  } catch (_e) {
    return { enabled: false, upstream: DEFAULT_UPSTREAM, listenHost: "127.0.0.1", restoreExpose: false };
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
      partial += chunk.toString("utf8");
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const line of lines) handleLine(line);
      if (partial.length > MAX_LINE_BYTES) {
        overflow = true;
        partial = "";
      }
    },
    end() {
      if (!overflow && partial) handleLine(partial);
      partial = "";
      return usage;
    },
  };
}

function appendUsage(ledgerPath, { model, input, output, endpoint, at = new Date() }) {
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

function createOllamaProxyServer({ upstream = DEFAULT_UPSTREAM, ledgerPath, onError = () => {} } = {}) {
  const target = new URL(upstream);
  return http.createServer((req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    const sniff = USAGE_PATHS.has(pathname) && req.method === "POST";
    const forward = (body) => {
      const headers = { ...req.headers, host: target.host };
      if (body) {
        headers["content-length"] = String(body.length);
        delete headers["transfer-encoding"];
      }
      const upstreamReq = http.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          method: req.method,
          path: req.url,
          headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          const sniffer = sniff && upstreamRes.statusCode === 200 ? createUsageSniffer() : null;
          upstreamRes.on("data", (chunk) => {
            if (sniffer) sniffer.write(chunk);
            res.write(chunk);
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
      if (body) upstreamReq.end(body);
      else req.pipe(upstreamReq);
    };

    if (!OPENAI_STREAM_PATHS.has(pathname) || req.method !== "POST") {
      forward(null);
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => forward(withStreamUsage(Buffer.concat(chunks))));
    req.on("error", (e) => sendBadGateway(res, e));
  });
}

// Keeps trying to bind: until Ollama has moved to its upstream port, 11434 is
// still Ollama's own and the proxy must stay out of the way.
function startOllamaProxy({
  trackerDir,
  upstream = DEFAULT_UPSTREAM,
  listenHost = "127.0.0.1",
  listenPort = DEFAULT_LISTEN_PORT,
  retryMs = 30_000,
  log = () => {},
} = {}) {
  const target = new URL(upstream);
  if (Number(target.port) === Number(listenPort) && ["127.0.0.1", "localhost"].includes(target.hostname)) {
    throw new Error("Ollama proxy upstream must differ from its listen port");
  }
  const server = createOllamaProxyServer({
    upstream,
    ledgerPath: resolveOllamaLedgerPath(trackerDir),
    onError: (e) => log(`Ollama proxy ledger warning: ${e.message}`),
  });
  let timer = null;
  let stopped = false;
  let warned = false;
  const tryListen = () => {
    if (stopped) return;
    const onError = (e) => {
      if (e.code !== "EADDRINUSE") log(`Ollama proxy error: ${e.message}`);
      else if (!warned) {
        warned = true;
        log(`Ollama proxy waiting: port ${listenPort} is in use (set OLLAMA_HOST=${target.host} for Ollama)`);
      }
      timer = setTimeout(tryListen, retryMs);
      timer.unref?.();
    };
    server.once("error", onError);
    server.listen(listenPort, listenHost, () => {
      server.off("error", onError);
      log(`Ollama proxy on ${listenHost}:${listenPort} -> ${upstream}`);
    });
  };
  tryListen();
  return {
    server,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      server.close();
    },
  };
}

module.exports = {
  DEFAULT_LISTEN_PORT,
  DEFAULT_UPSTREAM,
  createOllamaProxyServer,
  createUsageSniffer,
  readOllamaProxyConfig,
  resolveOllamaLedgerPath,
  writeOllamaProxyConfig,
  startOllamaProxy,
};
