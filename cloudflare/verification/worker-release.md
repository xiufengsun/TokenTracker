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
3. Run `npm ci` at the root for the migration fixtures. In `cloudflare/worker`, run `npm ci`, then
   `npm run release:live -- --expected-version <reviewed-version-uuid>`.
   This is the code-only path. It inherits live bindings, checks both versions,
   rechecks remote main before shifting traffic, and probes all three periods.
   A deployment outside this path requires manual reconciliation of its exact
   module with Git before the gate can pass again.
4. Verify the response header `X-TT-Worker-Commit`, user consent, badge and tool
   visibility, authenticated reports, and the timestamps returned by the public
   API. Check the next scheduled invocation, dirty-day counts and D1 errors.
   A successful upload alone does not confirm publication.

If a check fails after activation, inspect the actual traffic allocation first.
For a code regression, switch traffic back to the reviewed previous version,
verify its routes and keep compatible additive migrations. Do not delete queued
days or revert account privacy settings. A rollback to a build outside the Git
lineage requires a code review before the next release.
