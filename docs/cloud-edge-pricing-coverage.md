# Cloud edge pricing coverage (issue #929)

Design note requested in the maintainer triage of #929 (2026-10-30): before coding
against the structural LiteLLM-only pricing gap, record what the gap is, which fix
path was chosen, and how future gaps get detected.

## Background

Local pricing (`src/lib/pricing/`) resolves curated overrides first, then falls
through to the LiteLLM dynamic table (`matcher.js` steps 2/5/5b/6). The five edge
functions that price cloud account views only embed the hand-maintained
`MODEL_PRICING` table — they do not carry LiteLLM. Any model whose rate comes only
from LiteLLM is therefore priced locally but unpriced in the cloud account views
(hero shows `≥`, model rows show an unpriced badge).

`test/edge-pricing-parity.test.js` guarantees the five edge files are byte-identical
to each other and pins specific regression-prone keys; it does **not** assert
general curated↔edge key parity (curated exact keys can legitimately be absent from
the edge table when the edge matcher chain prices them at the same rate — e.g. the
dated Claude SKUs). So a LiteLLM-only model can stay missing from both sides with CI
green. Precedent: the leaderboard-profile kimi-k2.6/mimo incident recorded in the
parity test header.

Production window 2026-01-01 → 2026-10-31 (one account, all sources, 75.87B tokens /
$13,943.83): LiteLLM-only rows totalled 2.369B tokens (3.12%) / $1,383.59.

## Decision

**Option 1 chosen: promote production-hit models into curated + edge with the exact
rates the local engine already bills.** Option 2 (a deliberate edge LiteLLM
snapshot with its own parity tests) stays deferred: the full table is ~4.5MB, the
deployed edge functions have no need for the long tail, and option 1 puts every
promoted key under the existing parity guard for free.

Policy: **promote on production usage, not speculatively.** A model qualifies when
(1) the local model breakdown resolves it via a `litellm:*` source, and (2) it has
non-trivial production volume. Rates are copied from the LiteLLM cache the local
engine has been billing with — never invented.

## 2026-10-31 promotion set

Reconciliation method (reproducible): request
`/functions/tokentracker-usage-model-breakdown?from=…&to=…` locally, keep rows whose
`pricing.source` starts with `litellm`, then evaluate the edge canonical
`MODEL_PRICING`/`getModelPricing` block (the same extraction `edge-pricing-parity`
uses) against each row.

Two distinct situations emerged:

1. **True edge gaps (cloud showed unpriced)** — promoted into both curated and edge:
   - `gpt-6-luna` 0.1/0.5/0.01/0.125 (LiteLLM bare key; OpenAI list)
   - `muse-spark-1.2-contributor` / `muse-spark-1.3-contributor` 0.1/0.2/0.002
     (LiteLLM provider-qualified entries agree: `meta/…` and `opencode_go/…`)
2. **Edge already priced them (edge-only keys), curated did not** — local billing
   depended on the LiteLLM cache matching the hand-verified edge rate. Promoted into
   curated (and, where the bare id had no edge exact key, into edge too) after
   verifying edge rate == LiteLLM rate == what production was billed:
   `gpt-5.5` (5/30/0.5), `gpt-5.4` (2.5/15/0.25), `gpt-5.4-mini` (0.75/4.5/0.075),
   `gpt-5.2` (1.75/14/0.175), `gpt-5.3-codex-spark` (1.75/14/0.175 — not a separate
   LiteLLM key; both engines bill the base gpt-5.3-codex rate),
   `claude-opus-4-5` bare (5/25/0.5/6.25), `claude-opus-4-6` (5/25/0.5/6.25),
   `claude-sonnet-4-6` (3/15/0.3/3.75), `gemini-3-flash-preview` (0.5/3/0.05),
   `mimo-v2.5` (0.4/2/0.08), plus containment-guard `mimo-v2.5-pro` (1/3/0.2).

`mimo-v2.5-pro` needs its own exact entry: once `mimo-v2.5` exists in curated, the
matcher's contained-exact fallback would otherwise bill `mimo-v2.5-pro` at the base
rate (0.4/2) instead of the correct 1/3. Exact hits run before containment, so the
pair must land together.

Dollar neutrality was verified by re-pricing every production row with the new
curated table: identical totals (≤ the endpoint's `toFixed(6)` storage rounding),
15 rows only relabel `litellm:*` → `curated:exact`.

`test/edge-pricing-parity.test.js` gained a dedicated test asserting local↔edge rate
equality for the whole promotion set, and the regression-key list pins the five new
edge entries.

## Flagged for the maintainer (not fixed here)

- **Historical Gemini divergence (intentionally preserved)**: Worker public
  pricing falls back to 0.5/3/0.05 for `gemini-3.6-flash`, `gemini-3.7-flash` and
  `gemini-3.8-flash`; local, Worker account and legacy edge pricing use
  0.75/3.75/0.075. The scheduled 2027 fix aligns eligible new usage only; it does
  not reconcile historical public costs or change previously priced variants.
- **Reseller-rate freeze risk**: `step-5-preview` (workbuddy) and `qwen3.7-plus`
  (opencode) are true edge gaps, but the local engine reaches their rate through
  LiteLLM's *lexicographically smallest provider key* (`kyma/…` → 1.35/3.645/0.135,
  `aihubmix/…` → 0.282/1.128/0.0564/0.3525), while `opencode_go/…` lists
  1.0/2.7/0.1 and 0.4/1.6/0.04/0.5 respectively. Writing the lexicographic accident
  into curated as a canonical rate is a product call; deferred pending owner input
  (tracked in #929). Until then these two stay unpriced on the cloud account scope.
- **Deploy lag**: repo-side pricing fixes only reach production when the touched
  edge functions are redeployed (owner-gated rollout per
  `docs/cloud-release-readiness.md`). This includes #890's `gpt-6.1-terra`.

## Review checklist addition

When adding curated pricing (CLAUDE.md "Add pricing for a model" row): check the
production model breakdown for `litellm:*` rows and promote production-hit models in
the same change, so the cloud edge tables and the curated/edge parity guard keep up.

## Follow-ups

- Owner: redeploy the five touched edge functions (also clears the #890 terra lag).
- Owner: decide the reseller-rate question for `step-5-preview` / `qwen3.7-plus`.
- Re-run the reconciliation periodically (or after notable new-model adoption); the
  contained-exact hazard means a promotion is not always a mechanical one-line diff.

## Official Hy4 discount through March 2027

The [Tencent TokenHub pricing page](https://cloud.tencent.com/document/product/1823/130055),
verified by the requester on 2026-12-31 (page updated at 14:15), extends Hy4's
50% pay-as-you-go discount through March 31, 2027, 23:59:59 Beijing time.
The exclusive end is **`2027-03-31T16:00:00Z`**, or April 1 at 00:00 Asia/Shanghai.
The discount has applied since release, so historical usage before the previously
announced December 31 expiry is discounted too.

At the existing 7.2 RMB/USD conversion, the stored USD rates per million tokens are:

| Period | Input | Output | Cache read | Cache write |
| --- | ---: | ---: | ---: | ---: |
| Before the boundary | 0.4167 | 1.25 | 0.020833 | 0.4167 |
| At/after the boundary | 0.833 | 2.5 | 0.042 | 0.833 |

The discounted RMB rates are 3/9/0.15 for input/output/cache hit. Expiry restores
the repository's existing rounded list rates for 6/18/0.3 RMB; there is no separate
cache-write surcharge, so cache writes follow input in both periods.

Only `hy4`, `hy4-agent`, case equivalents and provider-prefixed equivalents use
the schedule. Preview, Preview Agent, Flash, Flash Agent, Hy3 and Gemini retain
their existing prices. Other Hy4 variants (including `hy4-thinking`, dated IDs,
`hy4:latest`, `hy4-latest` and `hy4-custom`) retain their previous list-rate
fallback, not the discount. Free, local and custom routes keep their existing
source-specific lookup behavior; a route name alone does not make it free.
Distinct explicit reseller catalog rates remain authoritative.
Catalog entries that mirror the official rates inherit the usage-time schedule.

This reuses Gemini's `price_change`, pricing-revision invalidation and dated
session/skill groups, extending scheduled pricing to cache writes. Valid usage
timestamps take precedence over aggregate tiers. Postgres and SQLite preserve
`hy4_list` for eligible new-period rows before dropping timestamps; legacy `peak`
rows retain discounted history. Undated local lookups/cards use today's rates;
cloud aggregates without dates or a new-period tier retain historical rates.
Legacy sessions lacking complete dated buckets fall back to the recorded session
start/end date, as with Gemini.

Prepared rollout artifacts, **not applied by this local fix**:

- Ship the local runtime through the normal npm/macOS/Windows/Linux release.
- Release the Worker through the documented clean-main `release:live` workflow,
  verify it, then apply `cloudflare/migrations/0092_hy4_discount_report_rates.sql`.
  It conservatively invalidates Hy4 cached rates, including variant rows that
  regenerate at their unchanged prior rates, and preserves Preview/Flash and
  unrelated rates. Let
  `updateReportRates` regenerate the period-specific rates and refresh public
  week/month/total rankings and profile snapshots through the normal workflow.
- Deploy all five edge pricing patches with
  `migrations/20261231070000_hy4-discount-time-pricing.sql`, after the Gemini
  migration. The self-host installer appends step `16-hy4-discount-time-pricing`
  without changing previous step checksums. Existing aggregation caches retain
  their normal TTLs.

Roll out before the boundary. A late rollout requires rebuilding affected
post-boundary rollups that were stored as `peak` before publishing rankings;
the migrations neither rewrite token history nor rebuild published snapshots.
No second code change is needed when the discount expires.

`test/hy4-discount-pricing.test.js` checks all eight cost engines, individual token
rates, exact boundary/offsets, siblings, catalog overrides, cache rollover,
sessions, SQLite rates, Postgres grouping and fresh/upgraded self-host installs.
The OpenCode session and local skills API suites also cover warm persisted caches.

## Gemini Flash transition on 2027-01-01

The [Google pricing page](https://aistudio.google.com/docs/pricing), checked
2026-12-29, lists Gemini 3.8 Flash and 3.6 Flash Standard input/output/cache-read
rates of $0.75/$3.75/$0.075 per million through December 31, then
$1.50/$7.50/$0.15 starting January 1. Gemini 3.7 Flash retains the same transition
already recorded in our curated override. The user-facing section supplies no
timezone: **assume `2027-01-01T00:00:00Z`**, not the reader's local midnight.
Cache storage per hour is not a per-token cache-write charge.

Local overrides carry a structured `price_change`. Positive caches retain the
schedule, pricing-info lookups select rates for `at`, and the pricing revision
changes at the boundary to invalidate cached UI payloads. Usage uses `hour_start`
(or `timestamp`); missing/invalid dates and undated model cards use current list
rates. Historical totals remain the sum of dated usage, even when a card shows
today's list rate.

Cloud aggregation must retain the original UTC price period before dropping the
hour. SQLite `pricingTierSql` and Postgres `leaderboard_pricing_tier` produce
`gemini_2027` for affected rows from the boundary. Existing `peak`/`off_peak` rows
keep each engine's historical rates. A valid usage timestamp takes precedence
when both a timestamp and tier are present. Cloud usage with missing/invalid dates
and no new-period tier also keeps historical rates, regardless of today's date;
undated account model cards still show current list rates.

Worker public leaderboard/profile pricing intentionally keeps its HEAD matcher
and Gemini 3 Flash Preview fallback ($0.50/$3.00/$0.05) for pre-2027 usage and
legacy aggregates. Only eligible Gemini 3.6/3.7/3.8 Flash Standard usage from the
boundary receives $1.50/$7.50/$0.15. Previously priced suffixes such as `-n` and
`-control-control` retain the public preview fallback even after the boundary;
this change does not redefine SKU eligibility or retroactively zero their cost.
Free and unpriced routes retain their existing behavior.

The two legacy public edge files and three account edge copies already use
$0.75/$3.75/$0.075 for eligible historical usage and zero for those unknown
suffixes. They retain that behavior and apply the new rates only to eligible
2027 usage. Existing source rules also stay unchanged: Worker Ollama/MLX cost
estimates are not retroactively zeroed; local and legacy edge engines retain
their existing zero-cost treatment.

Local rollout artifacts (not applied by this fix):

- `cloudflare/migrations/0091_gemini_2027_report_rates.sql` invalidates only affected
  `report_model_rates` entries so the Worker regenerates rates for each period,
  preserving historical public fallback rates, free/unpriced routes and
  source-specific reasoning accounting.
- `migrations/20261229120000_gemini-flash-time-pricing.sql` updates the shared
  Postgres calendar. The self-host manifest appends a new install step, preserving
  older step checksums and replacing the older inline account calendar when needed.

Ship the Worker/edge code and respective migrations together **before the UTC
boundary**, then refresh the affected public rankings through the normal release
workflow. If rollout is late, existing post-boundary rollups with legacy `peak`
tiers must be rebuilt before publishing totals; neither migration scans/rebuilds
usage history or published snapshots. Account aggregation caches have their
existing TTLs. No deployment, database mutation or ranking refresh is part of
this local patch.

`test/gemini-2027-pricing.test.js` covers the boundary, offsets, aliases, caches
in both date orders, a warm UI payload across midnight, protected cost routes,
SQLite rate-cache dimensions, Postgres mixed-date aggregation and self-host setup.
Regression coverage pins historical Worker public and legacy edge costs (including
previously priced unknown variants and Ollama/MLX), legacy undated aggregates under
a future wall clock, and timestamp precedence over aggregation tiers.
