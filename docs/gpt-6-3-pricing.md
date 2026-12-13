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
request: 16 / 0.80 / 20 / 60. Fast is 2x Standard for the same context length
(Healthcare Fast table is also exactly 2x). GPT-6.3 Astra does not support
Ultrafast, so no Ultrafast multiplier is stored. Batch is 50% of Standard;
Batch/Flex delivery SKUs stay unpriced as before.

Lookup aliases follow GPT-6.2: provider prefixes and published reasoning-effort
(`low|medium|high|xhigh|max`) / `-fast` decorations. Unknown SKUs (`-pro`,
antigravity `-effort`, dated snapshots, `-latest`) stay unpriced. The public
leaderboard/profile keeps Healthcare configurations unpriced, as for GPT-6.2.

`cloudflare/migrations/0060_gpt_6_3_astra_report_rates.sql` repairs cached
all-zero `report_model_rates` rows for confirmed GPT-6.3 Astra aliases after the
pricing Worker is deployed. Apply it on its own; do not run unrelated pending
migrations as part of this pricing update.
