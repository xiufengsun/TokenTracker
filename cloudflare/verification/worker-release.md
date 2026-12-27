# Worker release and recovery

Run a code release from a clean checkout matching the current remote main commit.
The release command builds and tests this checkout. Do not patch a downloaded
Worker or deploy from a feature branch. Record any emergency change in Git
before the next release.

1. Review the active Worker version, bindings, D1 migration history and schedules.
   Obtain the version UUID from Cloudflare Workers → tokentracker-api → Deployments.
   Configure the existing production environment locally, including
   `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `TT_PRODUCTION_D1_ID`,
   `TT_EMAIL_FROM` and the current legacy auth settings. Do not check in credentials.
2. Compare the candidate migrations against production. Apply only missing migrations
   after rehearsal. Existing installations with incremental report objects from
   0045–0053 and 0070 should compare definitions before recording 0080. Preserve
   the live queues. Never replay 0050 if its columns are present.
3. Run `npm ci` at the root for the migration fixtures. In `cloudflare/worker`, run `npm ci` and
   `npm run health:live` with the account, D1 ID and read access to Analytics. Record the
   pre-existing issues so they can be distinguished from a regression. Then run
   `npm run release:live -- --expected-version <reviewed-version-uuid>`.
   This is the code-only path. It inherits live bindings and placement, checks both versions,
   rechecks schedules, schema, remote main and live traffic before activation,
   then verifies build identity and freshness on all three periods.
   A deployment outside this path requires manual reconciliation of its exact
   module with Git before the gate can pass again.
   The annual recap entry is a source flag in `worker/src/report-wrapped-entry.ts`.
   Set `wrappedCampaign.enabled` to `false` and use this code-only release to
   take the entry down. Do not add Worker bindings for that switch: this release
   inherits live bindings and rejects new or changed ones.
4. Verify the response header `X-TT-Worker-Commit`, user consent, badge and tool
   visibility, authenticated reports, and the timestamps returned by the public
   API. Check the next scheduled invocation, dirty-day counts and D1 errors.
   A successful upload alone does not confirm publication. On activation,
   the public probe retries only the previously verified revision for up to
   four extra reads. A missing or unknown build marker fails immediately.
   Check actual traffic before taking any further action.

### Reconciled predecessor v85

On 2026-12-22 an out-of-band pricing change reached production while
0088 was pending. Its leaderboard header still identified v83. The release
gate stopped before the schema change. The module diff contained seven
changes confined to the rate table and the two model resolvers.

An offline build reproduced the complete module byte for byte. It used
`96a2e532c9efd5cfbc687bb1dbaf7f1d32dfdde4` as the source and build revision,
with only `cloudflare/worker/src/report-pricing.ts` and
`cloudflare/worker/src/report-public-pricing.ts` from
`10c02c72653a9ead1ec6a32c9e09ec1edd3f6ab7` (PR #1326).
After installing the locked dependencies, the live-mode build with Node
22.23.5 produced 631,590 bytes. Its SHA-256 was
`e4346aaae614643729f2621647845a04a9cb0d298f3fd5faf46d882e17cf16bb`.
Bindings, placement, compatibility and timers matched the previous version.

This record is limited to that running version, message and module. Require
both source commits in the lineage, unchanged pricing files and the new rates
in the candidate. Use the ordinary release command from a clean current main.
All uploads still require normal Git provenance, schema and traffic checks.

### Reconciled predecessor v89

On 2026-12-22 a second out-of-band pricing change replaced v88. The release
gate stopped before the 2026-12-24 release. The running leaderboard header
still identified `150cf3b44e073d8ea2d6b968eb38d924083e4870`.

An offline build reproduced the complete module byte for byte. It used that
commit as the source and build revision, with only the two Worker pricing
sources from `82b263e3b27fa00fad5784c83d3c0ded488c6635` (PR #1330). The
live-mode build with Node 24.12.0 produced 647,658 bytes. Its SHA-256 was
`52654a78250f9b83cff4d23a94ba4bc7c77c527cadef72a479753afe73190d56`.

The gate now accepts this predecessor in place of v85, with the same limits.
Publish pricing changes with `npm run release:live`. An overlay leaves out
other fixes already on main. v89 omitted the badge pacing fix in `139bde7e`.

### Reconciled predecessor v92

On 2026-12-26 two more out-of-band pricing changes replaced v90. v91 carried
PR #1354 and v92 added PR #1353. The running leaderboard header still
identified `a2e94933b380c4b0dab06d540c0120bb269eee81`.

An offline build used that commit as the source and build revision, with
`report-pricing.ts`, `report-refresh.ts` and `report-usage.ts` from
`17af2c049a1c6ceacf8e4178bdcdcc2654c85ab6`. It produced 651,836 bytes. The
live module is the same output plus one trailing newline, 651,837 bytes with
SHA-256 `af773bbbecd4f8e6560fdb0a0d926b23dadad8dd166206a079dc01a49e7020ef`.
Bindings, placement and compatibility matched v90.

The gate now accepts this predecessor in place of v89, with the same limits.

## Extend the session bridge

`LEGACY_AUTH_EXPIRES_AT` ends the exchange of original InsForge sessions.
Once it passes, unmigrated users must sign in again and a live build fails
until the date is in the future. To move the date, set
`TT_LEGACY_AUTH_EXPIRES_AT` to a later Unix time and run the ordinary release command with `--extend-legacy-auth`. The gate changes
that binding only and still rejects any other difference. Keep the date no
later than the planned InsForge shutdown.

## Trial and reverse Smart Placement

Keep placement separate from code and schema changes. First verify the ordinary
release. Once the same commit and build digest serve all traffic, use
`npm run release:live -- --expected-version <active-uuid> --placement smart`.
The release rejects any artifact change and verifies placement on the inactive
version before switching traffic. The normal release command preserves the
active placement. Do not set placement separately in the build config.

Record the activation time and version. Allow up to 15 minutes for analysis.
Compare the same time window in `workerPlacementAdaptiveGroups` by `isSample`
and client location. Check `placementUsed` to distinguish actual forwarding from
eligibility. Also compare overall HTTP request P95, successful requests, 5xx,
CPU per request and D1 reads and writes. Keep errors and user traffic in scope.
See [Cloudflare placement metrics](https://developers.cloudflare.com/workers/configuration/placement/).

If service health regresses, recheck the active version and run
`npm run release:live -- --expected-version <trial-uuid> --placement off` from the
same verified build. Verify the new deployment, live settings, reports and jobs.

## Check capacity and writes without scanning production

`npm run health:live` uses the GraphQL Analytics API. It never sends SQL to D1.
It reports 24 complete UTC hours, allowing five minutes for ingestion. Review
missing hours, failed or missed scheduled runs, allocated space from 9 GB
and a write rate above 50 million rows per 31 days. Check the account-wide
cost warning separately. It uses each database's peak in the last complete
hour and flags 4.75 GB across the account. It also checks the 31-day pace of
D1 reads and writes, Worker invocations and CPU time. The HTTP P95 is one
quantile across all production fetches, including failed requests. It reports
HTTP 5xx, Worker exceptions and D1 query errors separately. The command
reports risk when run. It does not send mail or impose a spending limit. A warning spans the whole
window, including earlier deployments. Check the current version's own scheduled
outcomes separately after a repair. Compare account-wide charges in
[Billable usage](https://developers.cloudflare.com/billing/manage/billable-usage/).
Analytics can be sampled and does not establish the invoice amount.

Pass the UTC renewal day from Billing to include the account's current cycle.
For example, `npm run health:live -- --billing-day 21` includes usage since the
21st through five minutes ago and reports the remaining allowance per day.
With an import in flight, add `--reserve-writes N` for the remaining planned
writes plus any completed writes too recent to be metered. Subtract writes
already included in the measured window from the reservation. A short month
uses its last day when necessary. Recheck the renewal day after plan changes.

### Continuous capacity and health checks

The existing leaderboard freshness workflow has an independent read-only
job for production. Its `cloudflare-monitor` environment must accept only
`main`. Set environment secrets `TT_CF_ACCOUNT_ID` and
`TT_CF_ANALYTICS_TOKEN` with **Account Analytics Read** for this account.
The separate maintenance step uses a short-lived GitHub Actions OIDC token.
The Worker accepts this only for reading status, for the specific repository
and owner IDs, workflow, main branch, event types and protected environment.
The job needs `id-token: write` to request that identity. Never give this
monitor a refresh secret, Worker deployment or database write token.
After the new Worker serves all traffic and writes an idle receipt, enable
the job with the repository variable `TT_CLOUD_HEALTH=enabled`. Dispatch
`leaderboard-freshness.yml` on main and check both steps. Review Actions
failures and warnings. GitHub can delay scheduled runs.

`watch-budget.py --account --billing-day 21` queries account analytics
through ten minutes ago. It adds the per-database peaks over the previous
hour, warns at 4.5 GB, and fails at 4.75 GB. A previous high reading
can remain visible for the entire window. It checks all production HTTP
requests, 5xx, scheduled invocations and four account allowances. The
forecasts use median daily usage over seven and fourteen complete UTC
days for the remaining time, plus all actual cycle usage including bulk
writes. An overrun on one horizon produces a warning. Both forecasts over
budget or an exhausted allowance fail the check, unless the usual daily
pace fits a full cycle. In that case an earlier import caused the overrun,
and it stays a warning until renewal. A day that uses a tenth of a monthly
allowance and three times the usual volume fails for one day. Growth estimates need
seven days with comparable storage samples.
Treat these as estimates and reconcile against Billing before a bulk load.
The job emits only fixed messages. It does not publish account usage,
customer data, or responses in a public issue.

`watch-budget.py --maintenance` checks a private, uncached read of the
next bounded page, the most recent seven daily receipts, pending repairs
and community publication. A stale receipt, prolonged backlog, missing
telemetry or paused worker fails the check. Inspect the active deployment,
queue and D1 errors first. A single empty page cannot certify that an
entire table is caught up.

Do not run an unbounded `COUNT(*)`, table-size scan or integrity check on a large
production table. A covering index can still keep the primary busy for tens of
seconds. Use telemetry for volume and a local fixture for full scans. If D1
returns 7429 or a request times out, stop diagnostic queries and verify recovery
from the control plane. A client timeout does not cancel the operation.

Migration 0082 was withdrawn after a production timeout. Its index and the
original hourly table remain in place. Never replay the old file or mark it
applied. Production D1 can spend minutes recovering from a single index drop
even when an equivalent local SQLite operation takes less than a second.
Do not put a large hourly index drop in the live migration chain.

Rehearse 0083 independently on an isolated D1 with at least the live snapshot
row bound. Record the database identity, current Time Travel bookmark, schema
and request baseline. Install snapshot_owner before retiring snapshot_user,
in the same batch as the migration record. Check both indexes and the ledger
afterwards. Verify live uploads and 5xx rates before deploying the Worker.
If a call times out, stop changes. Check recovery from analytics before reading
the catalog. Never force a compaction or rewind newer uploads to undo an index.

Migration 0084 is limited to the partial DeepSeek lookup from 0002. Confirm
its exact predicate in the live catalog. Keep the full hour, owner, update
and total indexes. Review application queries, especially historical pricing
and the day rollup. Measure with a larger sparse index on an isolated D1
after it has been idle. Include API wall time and post-commit size. Check
the Time Travel bookmark and current traffic before a separate low-traffic
batch. Verify the ledger, schema, recent uploads, report results and scheduled
refreshes after the change. Abort on overload or an ambiguous result.

## Move hourly history without losing corrections

Apply 0085 and 0086 together with both ledger entries in one rehearsed batch.
Both are metadata changes. They leave every usage row in the old table.
Before moving any records, verify that the new Worker serves all traffic,
the live schema matches the release, and the next scheduled run succeeds.
Keep a Time Travel bookmark and record storage and account-wide writes.

Use `page(limit, before, after)` from [hourly_storage.py](../scripts/hourly_storage.py).
Send both statements in a single D1 batch. Start with a small page and a UTC
cutoff older than the moderation window. Pass the key from `result(batch)`
as the next cursor. Keep the cursor private and log only aggregate counters.
A page containing only recent activity still advances. Stop on an empty page.
Concurrent corrections stay in the original table for a later pass.

After validating individual pages, `grouped_page(limit, before, after)`
supports up to 4,000 keys using the same 1,000-key pages. Start at five
empty strings. Submit the entire returned list as **one** atomic batch and
pass the reply to `grouped_result`. Work runs from the highest page down so
removing lower keys cannot shift an offset. Retain only the returned cursor in memory.
Check summed `meta.rows_written` and `meta.rows_read` for every statement.
Keep separate limits for the operation and the account, including tests.

The database reads each source by its full key and compares all 17 fields to
the decoded record before removing its old copy. A mismatch aborts the page.
Check a mixed-format report and the current upload and ranking paths after
the first page. Increase the batch size only after measuring database time,
storage and billed writes. Keep one request in flight. Stop on a timeout,
pressure, 5xx, a failed job or an unexpected write rate. Check the actual
state before resuming. Restarting from the first page is safe.

### Maintain cold history after the first pass

Finish the bulk writer before enabling idle packing. Rehearse 0087 on an
isolated D1, including a failure in the ledger insert, rollback on a corrupt
slot, and deletion of a cursor's source. Verify the query plan seeks all six
columns of the existing update index. Record the current Time Travel bookmark.
Install the empty `hourly_pack_cursor` table and its ledger entry in a single
batch before shipping the scheduler. No backfill or new hourly index is needed.
Leave the table in place if returning to a reviewed dual-reader release.

Rehearse 0088 against the preceding schema and repeat the rollback checks
with the receipt in the same batch. Install `hourly_maintenance_daily` and
the migration record together before deploying its writer. Each daily row
contains only counts and timestamps. `packed` counts moves, including a new
move after a correction. It cannot be used as a count of distinct stored rows.
Run `node test/hourly-volume.mjs` from the Worker directory for an offline
peak and rollover rehearsal. It simulates idle slots and pressure separately
from actual Cloudflare execution time.

The existing two-minute report repair can run up to four sequential batches
of 96 cold rows at the end of an idle tick once an archive exists. Each
batch rechecks pending work and yields between transactions. It stops on a
slow batch, accumulated database pressure, or a short time budget. The
transaction enforces a shared 153,600-move limit per UTC day. This is
independent of D1 billed rows, which also include index and metadata writes.
At 384 moves per tick, 288 uninterrupted idle ticks can move 110,592
records. Verify the observed pace with receipts before relying on that rate.
Each statement selects at most
160 keys via the update index before filtering. Both timestamps must precede
midnight UTC two days ago. An entirely ineligible full page advances a
single cursor in the same transaction as the move. It wraps at the end of
the range, and a cascading foreign key clears it if the source is removed.
No data is aged out. To pause just these moves, set the
`hourly-storage-paused` claim in `report_refresh_claim` with the current UTC
timestamp. Remove that single claim after the incident is resolved. Active
report repairs, a pending board refresh and a pending moderation job take
priority. The initial bulk operation has its own write budget and stop control.

### Cross-day publication

Community cache format 2 adds a histogram of the latest active day per
developer in each disjoint range. On rollover, only invalid, incompatible
or future-dated ranges need new queries. Each pass computes at most 32 new
slices, checks the publication guard and keeps the previous complete
snapshot while more work is pending. If a lifetime build fails, its
owner can release that specific lease. Leave newer leases and queued
requests intact. Check the next two-minute recovery tick and all public
snapshot timestamps after any publication failure.

### Badge and lifetime capacity

Budget D1 calls per invocation as well as database time and billed rows.
Each group discovers four consecutive owner boundaries on the existing
rollup index. It batches model discovery and rate lookups while leaving
the expensive rankings and badge measures in individual owner ranges.
The last owner of a range always stays together.

The `badges` claim is recorded before awarding anything. If its matching
`badges-completed` record is missing after 30 minutes, idle maintenance
can recover it even if an exception prevented queuing a request. Check the
request, authority flag and completion timestamp before intervening.
The same fallback covers a missing six-hour trigger after an extra 30 minutes.
An interrupted run can leave a failure timestamp and fixed category in
the private maintenance status. If D1 rejected the diagnostic write too,
compare the claim against the last completion time.
An active, incomplete run gets 15 minutes before another run can take its
claim. Idle compaction yields during that interval. A D1 overload can occur
within a ten-second window even when the invocation has calls left. Pace
model discovery, badge measurements and writes by their database duration.
Only the read-only model and badge queries may retry the explicit overload
response, at most twice per run, after a 12-second pause and an ownership
check. Never immediately replay an uncertain award or completion write.
Retries compare existing awards and seed serials from persisted maxima.
Never clear previously issued serials or force a completion marker.

After a live-mode build, run `node test/built-worker-smoke.mjs --full-ranges`
with the same `TT_RELEASE_COMMIT` for a 293-range in-memory rehearsal.
It enforces a conservative 1,000-call budget and interrupts an award run
after partial progress. The normal smoke test uses five ranges. At 360
staged ranges the health check warns to repeat the larger rehearsal
with the new workload. See the [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

After the first packed row, keep a dual-reader Worker live. Roll forward a
tested fix if needed. An old reader would hide packed rows. To reverse a small
page, pass its exact keys into `hourly_restore` inside a batch and verify both
the logical data and disk space. A full expansion can exceed the database
limit. Never rewind the database over newer uploads.

If a check fails after activation, inspect the actual traffic allocation first.
For a code regression, only switch back to a reviewed previous version that
can read every active storage format. Verify its routes and keep compatible
additive migrations. Do not delete queued
days or revert account privacy settings. A rollback to a build outside the Git
lineage requires a code review before the next release.
