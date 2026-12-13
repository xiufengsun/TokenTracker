# GPT-6.1 Terra / GPT-6 Luna Healthcare pricing

Official evidence retrieved 2026-12-13 17:00 (Asia/Singapore):

- Pricing (Healthcare model configurations): https://developers.openai.com/api/docs/pricing#healthcare-model-configurations
- Changelog (Dec 11, 2026: Healthcare model configurations for GPT-6.3 Astra, GPT-6.1 Terra, and GPT-6 Luna): https://developers.openai.com/api/docs/changelog

| Model | Input | Cached input | Cache write 30m | Output |
| --- | ---: | ---: | ---: | ---: |
| gpt-6.1-terra-healthcare (short) | 1 | 0.05 | 1.25 | 5 |
| gpt-6.1-terra-healthcare (long) | 2 | 0.10 | 2.50 | 7.50 |
| gpt-6-luna-healthcare (short) | 0.10 | 0.01 | 0.125 | 0.50 |
| gpt-6-luna-healthcare (long) | 0.20 | 0.02 | 0.25 | 0.75 |

Short context is ≤272K input tokens; long context is >272K. Fast is exactly 2x
Standard for the same context length. Promotional Standard pricing is available
at least through December 31, 2026; the catalog stores the current official
Standard rates.

Lookup aliases follow GPT-6.2/6.3 Healthcare: provider prefixes, the dashed
`gpt-6-1-terra-healthcare` form, and published reasoning-effort
(`low|medium|high|xhigh|max`) / `-fast` decorations. Unknown suffixes (`-pro`,
`-preview`, `-latest`, dated snapshots) stay unpriced. Before this change the
Cloudflare Worker and InsForge account matchers priced
`gpt-6.1-terra-healthcare*` through the broad `includes("gpt-6.1-terra")`
matcher; the official Healthcare rates equal the base Terra rates, so those
rows keep the same numbers, while unknown suffixes now stay unpriced.
`gpt-6-luna-healthcare` was unpriced everywhere.

The Cloudflare public leaderboard/profile Worker keeps Healthcare
configurations unpriced, as for GPT-6.2/6.3. The five InsForge functions price
Healthcare, as they do for GPT-6.2/6.3. The local row tier logic applies the official
long-context premium to both new Healthcare configurations, including the
dashed `gpt-6-1-terra-healthcare` form. Base `gpt-6-luna` and base dashed
`gpt-6-1-terra` keep their pre-existing behaviour (no long-context premium).
