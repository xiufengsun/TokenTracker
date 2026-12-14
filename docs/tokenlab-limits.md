# Token Lab usage limits

## Overview

Token Lab (`https://api.tokenlab.amd.com/v1`, AMD) is a pay-as-you-go gateway in front of AMD-hosted open models. It publishes **no usage, balance, or quota endpoint**: the documented API surface is `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/v1/ocr`, `/v1/audio/speech` and `/v1/systemone`.

The remaining dollar allowance is only visible in the `x-ratelimit-*-user-budget-usd` header family of a **200** `POST /v1/chat/completions` response. Verified against a live key: `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`, `400`/`404` error bodies and `OPTIONS` all answer without those headers, so there is no free source to read.

TokenTracker therefore reports one **budget window** (dollars used against the allowance, plus the server-supplied reset instant) and refreshes it by spending the smallest possible billed request.

## Data source

| Header | Meaning |
|---|---|
| `x-ratelimit-limit-user-budget-usd` | Allowance for the current budget period, in USD. |
| `x-ratelimit-used-user-budget-usd` | USD consumed in the period. |
| `x-ratelimit-remaining-user-budget-usd` | USD left in the period. |
| `x-ratelimit-reset-user-budget-usd` | Period reset instant, epoch **seconds**. |
| `x-ratelimit-limit-user-rpm` / `-remaining-user-rpm` | Per-minute request rate, reported as `request_rate` (informational, not a quota window). |

`used` and `remaining` are derived from each other when only one is present. A response without a positive `limit` produces an error, never a fabricated `0%` bar.

## Configuration

```dotenv
# API key created at https://notebooks.amd.com/tokenlab
TOKENLAB_API_KEY=

# Optional overrides
# TOKENLAB_BASE_URL=https://api.tokenlab.amd.com/v1
# TOKENLAB_PROBE_MODEL=MiniCPM5-2B
```

The environment variable wins; otherwise the key saved from the Limits panel (`tokenlab-api-key.json`, `0600`, in the tracker data dir) is used, the same store as OpenCode Go / CommandCode / DeepSeek. A machine-wide `launchctl setenv` is never required.

## Cost and refresh policy

The probe is a real completion: one `hi` message, `max_tokens: 1`, `stream: false`, on the cheapest model the key can see.

- **Model choice**: `TOKENLAB_PROBE_MODEL` when set, else the first preferred id present in the free `GET /v1/models` catalog (`MiniCPM5-2B`, `MiniCPM-V-4.7-1B`, `Gemma-4-31B-IT`, `Qwen3.8-27B`), else the catalog's first chat model. Decision/classifier models (`output_modalities: ["decision"]`) are never selected.
- **In-memory gate**: at most one billed probe per key / endpoint / model triple per 5 minutes; further reads inside that window replay the last reading as `source: "probe-cache"`.
- **Disk cache**: the last good reading is written only on a live success, bound to a scrypt fingerprint of the key, and reused for up to 12 hours when a later probe fails. A different key never reads it.
- **Typical cost**: order of $0.00001 per probe, i.e. cents per month at the 5-minute ceiling.

## Failure states

| Situation | Result |
|---|---|
| No stored or environment key | `configured: false` — the row shows the setup hint. |
| `401`/`403` | `auth_error: true` with an actionable message; the in-memory and disk caches are bypassed so a revoked key cannot look healthy. |
| Probe answered without budget headers | `error` explaining that no budget headers came back. |
| Transport failure | Last good disk-cache reading, flagged `stale`. |

## Limitations

- The reset instant is server-chosen (currently ~monthly). No `limit_window_seconds` is reported, so the panel shows no pace projection rather than inventing a window length.
- Only the budget in USD is tracked. Nothing in the API maps the allowance to a per-model breakdown.
- The rate-limit headers are per key, not per account: rotating the key resets the reading to the new key's budget.
