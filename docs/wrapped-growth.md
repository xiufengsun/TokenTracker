# Annual recap measurement

Run the report from the repository root using a Cloudflare CLI profile with read access to the production Worker and D1. It follows the active Worker's database binding and reads aggregate counts only.

```sh
node scripts/wrapped-growth.mjs
node scripts/wrapped-growth.mjs --daily
node scripts/wrapped-growth.mjs --json
```

## Reading the report

In PostHog Trends use **total events**, broken down by `source` and optionally `shell`. Recap events use a shared aggregate key per platform. Unique users and person-based funnels are not meaningful for these events. Both PostHog and D1 receive anonymous actions. Do not add their counts together. Ad blockers and network failures can make the totals differ.

| Event | What it measures |
| --- | --- |
| wrapped_visitor | A valid shared recap loaded. Reloads count again. |
| wrapped_create_click | Someone selected the invitation in a shared recap or the website ribbon. |
| wrapped_download_click | A click on the ribbon's desktop download shortcut, before installation. |
| wrapped_signup | The browser observed a newly created account after an invitation or ribbon click, once per seven-day window. |
| wrapped_open / wrapped_ready / wrapped_complete | A Dashboard entry click, a personal report ready to view, or arrival at the final scene. |
| wrapped_share_create / wrapped_share_update / wrapped_share_copy / wrapped_share_revoke | A completed link action. Manual clipboard fallback is excluded from copies. |
| wrapped_badge / wrapped_poster / wrapped_html | A file download started. |
| wrapped_github_click | An outbound GitHub click in the recap or from the campaign browser. |

For referral registrations filter `wrapped_signup` by `source = share`. Report `homepage` separately. The first campaign click wins for seven days. Registration time is compared in the browser. Cross-device registration, blocked storage and telemetry opt-outs can cause undercounting. These are event estimates, not a census of verified accounts.

The GitHub metric subtracts the public repository count measured before v1.5.60 from its current count. It includes unrelated activity and unstars. No GitHub identity is matched to a visitor. D1 groups events by UTC day. The report starts when measurement went live, with no retrospective attribution.
