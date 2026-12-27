# Quality per dollar / Effective Tokens (opt-in)

TokenTracker answers *"what did the tokens **cost**?"*. This optional layer adds
*"what did they **buy**?"* — by joining a small, vendor-neutral sidecar of
**outcomes** to the token/$ rows TokenTracker already tracks.

It is **off by default** and **degrades to cost-only**: with no sidecar file,
nothing about TokenTracker changes.

## The metrics

- **Quality per dollar (Qual/$)** = accepted, gate-passing outcomes ÷ dollars
  spent, per model and per tool. The numerator is an **accepted outcome** (a
  merged PR / a passed task) — never lines of code (LOC would just reward bloat).
- **Effective Tokens (ET)** = the share of tokens that produced accepted work
  vs. rework (`total_tokens × acceptance_rate`).

**Totals count only what was measured.** The card's total and `totals` in the
endpoint add up the usage of each tool and model that has at least one outcome in
the period. The rest is shown next to it, not mixed in: usage with no outcomes
(`totals.unmeasured`) and outcomes with no matching usage (`totals.unmatched`). A
model's row still adds up all the tools it was used in. Outcomes from a
session that used several models are recorded as `mixed` and count for all the
models of their tool. Outcomes with no model recorded (`unknown`) match only usage
that has none either.

Costs come entirely from TokenTracker's existing pricing. The sidecar only
supplies the *accepted/total* counts.

## The sidecar: `outcomes.jsonl`

Location: `~/.tokentracker/tracker/outcomes.jsonl` (next to `queue.jsonl`, but
**never** read or written by the queue/sync path). One JSON object per line:

```jsonl
{"timestamp":"2026-06-30T14:02:11Z","tool":"claude","model":"claude-opus-4-8","accepted":true,"task_type":"feature"}
{"timestamp":"2026-06-30T14:40:55Z","tool":"opencode","model":"kimi-k2.7-code","accepted":true}
{"timestamp":"2026-06-30T15:10:03Z","tool":"cursor","model":"gpt-5.5","accepted":false}
```

| field | required | meaning |
|-------|----------|---------|
| `timestamp` | yes | ISO‑8601; used to join to the token/$ rows by day window |
| `model` | no (defaults `unknown`) | model id, matched to the same pricing as queue rows |
| `tool` | no (falls back to `source`, then `unknown`) | the agent/tool, named as in TokenTracker (`claude`, `codex`, `cursor`, …). `claude` also covers split profiles such as `claude@work`, and `pi` its backends such as `pi-anthropic`. Left out, the outcome counts for the model in every tool |
| `accepted` | no (defaults `false`) | **strictly** `true` for a gate-passing outcome; anything else = rework |
| `task_type` | no | optional low-cardinality label (`feature`, `bugfix`, …) |

Any agent (or a merged‑PR backfill, or a human) can append to this file.
See [`outcomes.sample.jsonl`](../outcomes.sample.jsonl).

### Automatic outcomes from Git

Commits made around a local session (from 10 minutes before it starts to 60
minutes after it ends, and only when a single session matches) are recorded
without any setup in a separate file, `auto-outcomes.jsonl`. For the earliest
session in a repository the window opens when the session starts. A commit counts
as accepted, a revert commit as not accepted.

- **Stashes and merge commits are not counted.** The commits a merge brings in
  are counted themselves.
- **Authors are not compared.** A teammate's commit that you fetched counts if it
  was written during one of your sessions. Filtering by your address would drop
  squash merges made on GitHub, which often carry a different one.
- **On macOS, repositories in protected folders are skipped** (`~/Documents`,
  `~/Desktop`, `~/Downloads` and others), because macOS asks for access to each.
  Set `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS=1` to include them.
- Set `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION=1` to turn this off.

### Privacy invariant — metadata only

`outcomes.jsonl` is **metadata only**. The reader
(`src/lib/outcomes-engine.js` → `sanitizeOutcome`) whitelists the scalar fields
above and **drops everything else at read time** — so PR bodies, diffs, prompts,
or message text can never reach the dashboard even if a writer accidentally
includes them. TokenTracker records token counts only; this keeps that promise.

## Enabling the card

1. Create `~/.tokentracker/tracker/outcomes.jsonl` (copy the sample to start).
2. In the dashboard, open **Settings → Labs → Quality per dollar** and turn it on.

The card appears in the dashboard **only when both** the toggle is on **and**
outcome data exists for the period. With the toggle on but no data, nothing new
renders. When no outcome has a model, the card has no table, only what was left
out of the total.

## How it works (read-time join, never the hot path)

- `GET /functions/tokentracker-outcomes?from=&to=` reads the sidecar and joins
  it to the scoped queue rows in memory, returning per-model / per-tool
  `quality_per_dollar`, `effective_tokens`, `acceptance_rate`, plus totals.
- When the file is absent it returns `{ "available": false, … }` and the UI
  renders nothing new.
- It **never** touches `queue.jsonl`'s schema or the `sync` path, so a bug in
  this layer cannot corrupt the token/$ data.
