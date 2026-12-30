# MCP server

TokenTracker can expose its local usage data to AI agents through a small,
read-only [Model Context Protocol](https://modelcontextprotocol.io) server.
It uses the Streamable HTTP transport (JSON-RPC 2.0 over `POST /mcp`) and has
no runtime dependencies beyond Node.js.

## What it exposes

| Tool | Purpose |
| --- | --- |
| `get_usage_limits` | Remaining quota windows for every AI subscription pool on this machine (Codex, Claude, Cursor, OpenCode Go, Command Code, OpenKodo, Muse, ChatGPT, Dots, …). |
| `get_usage_summary` | Token totals and USD cost for `day`, `week`, `month`, `total` (last 24 months) or explicit local `from`/`to` dates, plus rolling 7/30-day totals and a per-source breakdown. |

Both tools are annotated `readOnlyHint: true`. There are no tools that can
change settings, buy credits, cancel a subscription, or read prompts/messages.

Every provider row in `get_usage_limits` carries an explicit `status`:

- `ok` — live reading with at least one pool window
- `stale` — live reading that also reports an error
- `error` — the provider failed (the error message is preserved; a failure is never shown as 0 remaining)
- `no_windows` — configured but no quota window was returned
- `manual` — a reading recorded with `mcp manual set` (Muse / ChatGPT / Dots)

Pool windows include `used_percent`, `remaining_percent`, `used`, `limit`,
`remaining`, `unit` (`usd`, `credits`, …), `reset_at` (ISO-8601) and
`window_seconds` when known. Manual readings also carry `captured_at` and an
optional `note`.

## Run it

```bash
# Local only (default): http://127.0.0.1:8790/mcp
npx tokentracker mcp serve

# Require a bearer token (recommended before exposing it beyond loopback)
TOKENTRACKER_MCP_TOKEN=<random-token> npx tokentracker mcp serve
```

Options: `--port <n>` (default `8790`), `--host <host>` (default `127.0.0.1`),
`--token <token>` (prefer the environment variable so the token does not appear
in the process list).

Security defaults:

- Binds to `127.0.0.1` and refuses a non-loopback host without a bearer token.
- Without a token, only loopback clients with a loopback `Host` header are accepted.
- With a token, every request needs `Authorization: Bearer <token>` (constant-time compare).
- Requests with an `Origin` header are accepted only from loopback or the same host.
- `GET /mcp` returns `405` (no server-initiated SSE stream); `GET /health` returns `{ "ok": true }`.
- Request bodies are capped at 1 MB.

## Manual readings (Muse / ChatGPT / Dots)

ChatGPT and Dots publish quota only in their web dashboards, so their readings
are recorded manually. Muse publishes live quotas through `muse usage --json`,
so a manual Muse reading is only a fallback: the MCP server uses the manual
entry when no usable live Muse row exists (for example when Muse is not logged
in) and ignores it while a live Muse row is available. The CLI is the only
writer; the MCP server only reads these readings.

```bash
npx tokentracker mcp manual set muse --remaining 25 --limit 100 --unit usd --plan-label Pro
npx tokentracker mcp manual set chatgpt --used 60 --limit 100 --unit usd --note "Plus plan"
npx tokentracker mcp manual list
npx tokentracker mcp manual remove dots
```

Values are stored in `~/.tokentracker/tracker/manual-limits.json`:

```json
{
  "providers": {
    "muse": {
      "plan_label": "Pro",
      "remaining": 25,
      "limit": 100,
      "used": 75,
      "unit": "usd",
      "reset_at": null,
      "captured_at": "2026-12-29T08:00:00.000Z",
      "note": null
    }
  }
}
```

`captured_at` refreshes on every `set` unless `--captured-at <ISO>` is given.
When a live provider row exists (for example Muse reports "not logged in"),
the manual reading is attached as `manual_pools` and the row status becomes
`manual`; the live error stays visible.

## Remote access (Tailscale Serve)

To let an agent on another device reach the server without opening a port:

```bash
# 1. Start the MCP server with a token
TOKENTRACKER_MCP_TOKEN=<token> npx tokentracker mcp serve --port 8790

# 2. Publish it on your tailnet (example port 8444)
tailscale serve --bg --https=8444 http://127.0.0.1:8790
```

The endpoint is then `https://<machine>.<tailnet>.ts.net:8444/mcp`. Keep the
bearer token enabled whenever the server is reachable through Tailscale.

## Register with Muse

```bash
muse mcp add tokentracker \
  --url https://<machine>.<tailnet>.ts.net:8444/mcp \
  --bearer-token-env-var TOKENTRACKER_MCP_TOKEN
muse mcp list
```

## Quick check

```bash
curl -s http://127.0.0.1:8790/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $TOKENTRACKER_MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Protocol notes

- Supported protocol versions: `2025-11-25`, `2025-06-18` (default),
  `2025-03-26`, `2024-11-05`. `initialize` echoes the client's version when it
  is supported.
- Stateless: no `Mcp-Session-Id` is issued; every POST is independent.
- Responses use `Content-Type: application/json` (the spec-allowed non-SSE form).
- Notifications (for example `notifications/initialized`) return `202` with an empty body.
- Tool argument errors are returned as a tool result with `isError: true`;
  unknown tools/methods are JSON-RPC errors (`-32602` / `-32601`).
