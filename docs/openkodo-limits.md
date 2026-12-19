# OpenKodo credit windows

OpenKodo (the `ok` CLI) bills in dollars against server-held caps. The CLI's own
usage view is backed by an HTML page, but the same numbers are available as
JSON — the endpoint the CLI and the official `dsh-openkodo-usage` widget read:

```
GET https://api.openkodo.dev/api/plugin/usage
Authorization: Bearer <apiKey>
Accept: application/json
```

The payload is `api_version: 1` micro-USD integers; unknown fields are optional
by contract, so every value is validated and a missing cap drops the row rather
than rendering 0%.

`src/lib/openkodo-limits.js` reads that endpoint and maps three windows:

| Window | Source fields | Meaning |
|---|---|---|
| 5h | `cost_5h_micros` / `credits_per_5h_micros`, `oldest_5h` | Rolling 5-hour allowance |
| Weekly | `cost_7d_micros` / `credits_per_week_micros`, `oldest_7d` | Rolling 7-day allowance |
| Monthly | `credits_included_micros`, `credits_remaining_micros`, `period_end` | Plan pool for the current billing period |

All amounts are micros; they are divided by 1,000,000 and reported as USD
(`unit: "usd"`), so a window carries `used_credits`, `limit_credits` and
`remaining_credits` in dollars alongside `used_percent`.

The monthly row is spent = `min(included, max(0, included - remaining))`. Rollover
or purchased credits can leave `remaining > included`; that is not negative
usage, so the row bottoms out at 0% instead of going above 100%.

A window whose cap is missing or `<= 0` is dropped rather than zero-filled. When
every cap is unusable the row stays `configured: true` with no bars (the panel's
no-data state) instead of claiming 0% used.

## Credentials

Resolution order (first hit wins), all local:

1. `OPENKODO_API_KEY`
2. the key saved on the Limits page (stored by the backend in a `0600`
   `openkodo-api-key.json`)
3. the CLI's own login: `api_key` (or `apiKey`) in the OpenKodo config file

The config file is probed in every known location, first parseable object wins
(portable and older installs use dot-directories in the home folder):

| Platform | Directories probed (each with `config.json` and `auth.json`) |
|---|---|
| Windows | `%APPDATA%\openkodo`, `%LOCALAPPDATA%\openkodo`, `~\.openkodo`, `~\.ok` |
| macOS | `~/Library/Application Support/openkodo`, `~/.openkodo`, `~/.ok` |
| Linux | `$XDG_CONFIG_HOME/openkodo`, `~/.config/openkodo`, `~/.openkodo`, `~/.ok` |

The dashboard never receives the secret: it posts a key to the loopback backend,
which stores it and is the only component that talks to OpenKodo.

`OPENKODO_BASE_URL` (or `base_url` in the CLI config) points the client at a
self-hosted origin. It must be `https`, or plain `http` on a loopback host — the
Bearer key travels on every request, so a remote plaintext origin fails closed
with `OpenKodo API base URL must use https (http is loopback-only).`

## Rolling windows read as "Expires", not "Resets"

`oldest_5h` / `oldest_7d` mark the first request still inside the rolling
window. Adding the window length gives the instant that request ages out — the
CLI's own "frees up in" time. That is not a period reset, and there is no
period start to project a linear burn from, so:

- the two rolling rows use `timeKind: "expiry"` (hover: "Expires <time>"),
- they carry no `windowSeconds`, so no pace projection is drawn,
- the monthly row has a real `period_end` and keeps the usual "Resets" wording
  plus any pace the panel can derive.

## Errors

| Condition | Result |
|---|---|
| `401` / `403` | error with `code: "AUTH_EXPIRED"` → the Limits row shows the reauth badge with `ok auth login` |
| `429` | error with `code: "RATE_LIMITED"` |
| other non-2xx | `OpenKodo usage request failed (HTTP <status>).` |
| no quota fields | `OpenKodo usage response is missing quota fields.` |
| no credentials | `{ configured: false }` without touching the network |

## Cloud sync boundary

OpenKodo is **local-only**: the device snapshot allowlist in
`cloudflare/worker/src/device-limits.ts` deliberately omits it (like
`deepseek`, `muse` and `doubao`), and `test/cloud-device-limits.test.js` pins
that exclusion. Forwarding a provider the worker does not allow can drop the
whole upload, so extending the cloud view means changing both sides in one
change.
