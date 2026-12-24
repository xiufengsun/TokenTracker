# Antigravity sessions

Antigravity appears in the local Sessions browser alongside the other tools.
The list supports project, model and date filters. Open a row for model/token
breakdowns and estimated API-equivalent cost. No prompt, reply, tool argument or
command output is retained in the sidecar or returned by the session API.

## Data and precision

- Scan `~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli,antigravity-acp}`.
  Usage and Sessions honor the same `GEMINI_HOME` and Windows/WSL install selection.
- A brain transcript and its matching `conversations/<cascade-id>.db` represent
  one session. Prefer the transcript when available and join it to native usage;
  also discover CLI databases with no transcript.
- Native `ModelUsageStats` field 1 is a model enum, field 2 is uncached input,
  fields 3/9/10 are total/thinking/visible output, field 4 is cache write, and
  field 5 is cache read. Thinking is counted once, separately from visible output.
- A fork or `/btw` side question starts as a copy of its parent: the parent's
  planner steps (mostly cleared, status 5) and generation metadata are written
  into the child database. A step's metadata names the cascade that produced it
  (field 20.4); a generation whose step names another cascade is inherited and
  is billed only by that origin, never by the copy. Extractor revision 4 retracts
  inherited generations from sessions that still exist. History inherited from a
  conversation that was deleted before it was ever synced is not recoverable.
- Both views share the decoder and normalization. Extractor revision 3 repairs
  previously parsed Antigravity contributions on the next local sync; repeated
  sync must not append another correction. It preserves the existing legacy
  baseline rules rather than claiming history from an unprovable old ledger.
- A transcript without native counters keeps the existing text-length estimate
  and is marked partial. A database with no model calls can still appear in
  Sessions, with token/cost values shown as **Not recorded**.
- Workspace metadata is read when present. The CLI's documented
  `cache/last_conversations.json` can supply the working directory; when no
  workspace directory is present, sessions fall back to the variant name
  (such as `antigravity`) rather than a transcript directory segment.
- Local-only session titles and parent/subagent lineage are read from
  `conversation_summaries.db` (metadata columns only, never `preview` or
  `raw_summary`) and `annotations/*.pbtxt` (including `/btw` side-question
  titles), preferring live `.pbtxt` titles when present. Titles, workspace
  paths, and parent/subagent identifiers stay strictly local-only and are
  stripped before any cloud upload or CSV export.
- A missing, partial or unreadable workspace cache or summary database leaves
  the optional metadata unavailable without discarding valid native usage.
  `status` recognizes db-only CLI installs.
- Active session duration (`duration_ms`) accumulates gaps up to 30 minutes
  across observed step and event timestamps when timestamps are not estimated.
  API latency and generation speed remain unavailable.
- Database/WAL, annotation, and summary changes invalidate cached views; per-session
  transcript parsing is reused when only title metadata changes. A failed
  native usage read retains the last complete Antigravity batch and leaves a
  retry marker. WSL reads use a local database-plus-WAL snapshot.

## Resume

CLI rows offer **Copy resume command**:
`agy --conversation <cascade-id>`. Run it in the session's original environment
and working directory. The command is displayed in session details too.
Only CLI-origin rows offer it; the App/IDE conversation import flow is separate.
Ids pass the same shell-safe validation as the other session sources.

## Compatibility

This integration reads native SQLite and existing brain JSONL logs offline.
Legacy encrypted `.pb` conversations without either source are not decoded.
No Google OAuth token, quota endpoint or running language-server RPC is needed.

## Validation

Regression coverage checks native field mapping, cache writes, Usage/Sessions
parity, transcript/database deduplication, db-only CLI discovery, unavailable
usage, session title/subagent/side-question parsing and live rename
invalidation, workspace-less project fallback, active duration accumulation,
command safety, privacy, repeated sync, extractor migration and
last-complete-snapshot recovery, long transcripts, optional workspace cache
and summary database resilience, and db-only install detection. UI coverage
checks filtering, token details and copying the CLI command.
