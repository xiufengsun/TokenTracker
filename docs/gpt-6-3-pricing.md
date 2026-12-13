# GPT-6.3 Astra pricing

Official evidence retrieved 2026-12-13 (Asia/Singapore):

- Announcement: https://openai.com/index/introducing-gpt-6-3-astra
- Model: https://developers.openai.com/api/docs/models/gpt-6.3-astra
- Full tiers: https://developers.openai.com/api/docs/pricing

| Model | Input | Cached input | Output | Cache write 30m | Cache write 12h |
| --- | ---: | ---: | ---: | ---: | ---: |
| gpt-6.3-astra | 8 | 0.40 | 40 | 10 | 20 |
| gpt-6.3-astra-healthcare | 8 | 0.40 | 40 | 10 | 20 |

Above 272,000 request input tokens, long-context rates apply to the whole
request: input 16 / cached input 0.80 / 30m cache write 20 / output 60. Fast is 2x Standard for the same context length
(Healthcare Fast table is also exactly 2x). GPT-6.3 Astra does not support
Ultrafast, so no Ultrafast multiplier is stored. Batch is 50% of Standard.
Batch/Flex delivery SKUs stay unpriced as before, except the pre-existing
LiteLLM canonical-provider path (`batch/openai/...`), which already prices them
at Standard for GPT-6.2; those ids do not get the GPT-6.3 long-context premium.

Lookup aliases follow GPT-6.2: provider prefixes and published reasoning-effort
(`low|medium|high|xhigh|max`) / `-fast` decorations. Unknown SKUs (`-pro`,
antigravity `-effort`, dated snapshots, `-latest`) stay unpriced. The Cloudflare public
leaderboard/profile Worker keeps Healthcare configurations unpriced, as for
GPT-6.2; the five InsForge functions price Healthcare, as they do for GPT-6.2.

`cloudflare/migrations/0060_gpt_6_3_astra_report_rates.sql` repairs exactly the observed all-zero
`report_model_rates` (source, model) rows for GPT-6.3 Astra in production after
the pricing Worker is deployed. Apply it on its own; do not run unrelated pending
migrations as part of this pricing update.
