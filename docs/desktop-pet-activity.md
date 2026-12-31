# Local desktop pet activity and custom avatars

The existing desktop pet can display provider-aware status bubbles without
collecting conversation content. The pet reports coarse lifecycle events:
working, tool category, waiting for a permission/question, and a recently
finished turn. A completed turn is **not** a transcript or a promise that a
particular response is visible in the original app.

## Supported event sources

| Harness | Installation | States |
| --- | --- | --- |
| Claude Code | Existing managed hooks, repaired by TokenTracker | Working, tool, waiting, completed |
| CodeBuddy Code, WorkBuddy Code / WorkBuddy AI | Existing managed settings hooks, upgraded on init/repair | Working, tool, waiting when the harness emits those events, completed |
| Gemini CLI | Managed BeforeAgent/BeforeTool/AfterTool/AfterAgent and SessionEnd hooks | Working, tool, completed |
| Codex (legacy notify), AStudio and Every Code | Existing notify integration; only recognized completion payloads | Completed turn only |
| Codex lifecycle hooks | User opts in using the example below | Working, tool, permission request, completed, interrupt |
| OpenCode v1 | Existing plugin receives session.status/session.idle | Busy/retry and idle; no inferred completion |
| OpenCode v2, ChatGPT personal Dot, other providers without exposed events | No live lifecycle adapter | Existing usage-based animation only; no invented state |

The source names are independent of the chosen pet. The same bubble works on
built-in characters and imported atlases. Hook availability depends on the
installed harness/version; the table describes the adapter protocol, not a claim
that every version has been run on all three native operating systems.

Reference event protocols:
- [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- [CodeBuddy hooks](https://www.codebuddy.ai/docs/cli/hooks)
- [WorkBuddy hooks](https://www.workbuddy.cn/docs/cli/hooks)
- [Gemini CLI hooks](https://geminicli.com/docs/hooks/reference/)
- [Codex hooks](https://learn.chatgpt.com/docs/hooks)

### Optional modern Codex hooks

The legacy notify command is left intact. If your Codex supports lifecycle
hooks, add these events to your **user-level** `$CODEX_HOME/hooks.json`
(default `~/.codex/hooks.json`). Preserve existing hooks and review the
new commands in Codex's `/hooks` screen. Use the absolute path to the
TokenTracker-installed `notify.cjs` and the Node executable used by your
installation. The following is a template for the event structure, not a
script to overwrite your configuration.

```json
{
  "hooks": {
    "UserPromptSubmit": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "PreToolUse": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "PermissionRequest": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "PostToolUse": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "Stop": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "Interrupt": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}],
    "SessionEnd": [{"hooks":[{"type":"command","command":"node \"/absolute/path/to/.tokentracker/bin/notify.cjs\" --source=codex --activity-only"}]}]
  }
}
```

On Windows, replace the path and Node command with the quoted absolute Windows
paths (escape JSON backslashes); use Codex's `commandWindows` field if needed.
The hook exits with no output and cannot approve or deny a tool. These optional
entries are user-managed; remove them yourself when uninstalling TokenTracker.

## Privacy and lifetime

- Hooks receive the harness's normal event envelope but extract only allowlisted
  source, event, session identifier and generic tool category. Session IDs are
  hashed with source namespace in local activity metadata. Prompt text, replies,
  reasoning text, tool parameters/results and working directories are never
  copied into activity files or returned by the activity endpoint.
- Activity metadata is stored locally as immutable v3 events:
  `<trackerDir>/agent-activity.d/<YYYYMMDDHH>/<epochms>-<pid>-<random>.json`.
  Each closed-schema record contains only `v` (3), `k` (`<source>:<sha256>`),
  `src`, a whitelisted `kind`, state `s` (`working|waiting|completed|idle`),
  ISO time `t`, and an optional whitelisted `tool`. A unique temp file is
  written in the same bucket and published atomically without replacing an
  existing event; legacy completion payloads are normalized to `kind: "Stop"`.
  Prompt text, paths, raw session IDs and arbitrary event/tool names are never
  written.
- Readers fold events by session: newest `(t, kind rank, filename)` wins;
  `SessionEnd` keeps a completed turn only when the immediately preceding
  non-`SessionEnd` event is `Stop`/`AfterAgent` within 30 s (consecutive
  `SessionEnd` records allowed, never across new work, `SessionStart` or
  `Interrupt`); a waiting event inherits a tool only from the immediately
  previous active event. Same-millisecond ordering is deterministic, but the
  protocol cannot know true causal order when hook timestamps tie.
- The local endpoint is GET-only, authenticated, actual loopback-only and
  no-store. The native macOS pet folds the same local event directory directly.
  Nothing is added to the usage queue, pricing, account/cloud sync, rankings or
  exported usage; there is no upload or leaderboard path for activity metadata.
- Active state expires after 15 minutes without an event; finished-turn bubbles
  expire after 30 seconds. Waiting takes precedence over unrelated working
  sessions. The labels are observational, not a monitor for every AI operation.
  Activity expires logically using the existing freshness windows. Automatic
  hook writes deliberately do not delete historical event files or directories:
  portable Node pathname unlink cannot atomically assert parent identity against
  a concurrent same-user directory replacement. Only the current invocation's
  own validated temporary entry may be reclaimed.
  To bound storage without unsafe deletion, each store permits a maximum of
  65,536 new event reservations. The hidden append-only file
  .write-budget-v1 starts with TT_ACTIVITY_WRITE_BUDGET_V1 and a newline,
  followed by one plus sign per reservation (failed writes can consume a slot).
  This is a local, read-only audit record, not a user metric or payload log.
  Concurrent reservations check the post-append count; extra reserved bytes
  may be discarded, but no more than the cap can publish. Once full or invalid,
  new activity stops safely, and existing recent activity expires normally.
  Existing pre-upgrade event files are preserved and are not counted against
  the new-write cap. There is no automatic reset or deletion.
  The Node reader caches at most 65,536 immutable records for its current
  tracker root, so normal-budget journals avoid repeated synchronous file
  reads during polling. Expired buckets are evicted before admitting new
  entries; replaced root or bucket directories invalidate their cached
  names, even when restored filenames and mtimes match. Older journals
  above the new-write cap remain readable (uncached excess may need more
  reads). The immutable-file protocol does not support in-place edits of
  existing event paths; cache eviction never changes files on disk.

  **Explicit recovery after the write budget is exhausted:** close TokenTracker
  (including the tray/menu bar process) and stop every running harness that
  can invoke its activity hooks. In your configured tracker directory (normally
  `~/.tokentracker`), locate the real `agent-activity.d` directory; if it is a
  symlink, junction, has unexpected ownership or is not a normal directory,
  stop and investigate instead of moving it. Move that whole directory to a
  new, uniquely named archive alongside it (do not overwrite any existing
  archive), keeping all files and the budget marker intact. Before reopening
  TokenTracker or running hooks, create a new empty real `agent-activity.d`
  directory in its place with access limited to your account. The empty v3
  directory prevents any old v2 snapshot from reappearing. The next normal
  event initializes a fresh budget; your old archive is not read by the
  runtime. No usage queue, provider log, settings, legacy snapshot or pet
  package is moved. This is a manual, offline maintenance action, not automatic
  pruning or a periodic reset. Keep the archive until you decide otherwise;
  the runtime never deletes it.
- Legacy notify and modern Codex hooks can both report a completion. They
  update the same namespaced session instead of accumulating usage.

### Legacy snapshot and upgrade boundary

The v3 event directory is the only source once it exists. The old
`agent-activity.json` snapshot is read **only** while `agent-activity.d` is
explicitly absent (`ENOENT` / Cocoa `fileReadNoSuchFile`), so old state cannot
reappear after new events expire. Non-directories, symlinks, dangling links and
permission or IO errors are treated as blocked: readers return an empty summary
and the macOS monitor refuses to enumerate or open link roots/buckets, so the
old snapshot is never revived. New hooks write only v3 events; an older app
that still reads the v2 snapshot stays at its last snapshot during this upgrade
window. Upgrade the app and hooks together (or rerun `tokentracker init` to
refresh managed hooks) before relying on pet activity; downgrading the app
without downgrading hooks leaves the older reader unable to see new activity.

## Import your own avatar

In **Desktop Pet → Import local avatar**, select a PNG, JPEG or WebP that you
have permission to use. The file name becomes the local pet name. The app keeps
the original visual design, creates a small animated V1 atlas in the browser,
and installs it via the existing local pet validator. The atlas is stored
alongside other local pets and works with the same animations on native desktop
hosts. The importer is unavailable on hosted dashboards. Local avatar assets
and catalog entries are restricted to loopback, and are not included in usage
sync. No third-party brand image is bundled by this feature.

The desktop avatar and live harness status are separate: importing a ChatGPT
Dot image does not provide independent Dot task telemetry.


## Upgrades and downgrades

The local-image importer uses a separate `~/.tokentracker/pets-avatars` directory (or the sibling of the configured pets directory). Older runtimes scanning only `pets` cannot enumerate these avatars. Preview-version `avatar-*` directories are moved into the private store on catalog/asset access; conflicts are preserved as hidden private directories. Existing avatar-prefixed Codex packages are copied into the private store during legacy migration, while ordinary native pet discovery retains its pre-migration fallback. The Windows tray uses the server catalog and does not offer private avatars until they have migrated; macOS can read its native atlas directly. A failed private-store migration is retried without preventing access to unrelated ordinary pets; the new server does not expose unmigrated private avatars through ordinary routes. Repair inaccessible private storage before downgrading. The `avatar-` namespace is reserved for local image imports, including after migration. Ordinary ZIP, URL and Codex reverse-import paths cannot overwrite private avatars. To use a personal image, choose **Import local avatar** rather than ZIP import.

Before downgrading to a release that does not support the expanded lifecycle hooks, run the current release's `tokentracker uninstall` first, which removes the managed registrations without removing the user's foreign hooks. If a managed settings file cannot be read or parsed, uninstall stops without deleting the shared notify handler; repair the file, retry uninstall successfully, and only then install the older version and rerun its init. A hook display name is not ownership: user commands with the same name are preserved. If already downgraded, remove the additional TokenTracker-managed lifecycle callbacks from Gemini/CodeBuddy/WorkBuddy/WorkBuddy AI settings (preserve other commands), or reinstall the newer runtime and run its uninstall before downgrading. Do not replace the managed notify handler while those callbacks remain registered.

On macOS, the newer release also remembers a private avatar selection in a separate preference. When an older release clears the unavailable selection, upgrading can restore it if the package still exists and no other selection was explicitly saved. The older release cannot display private atlases; reselect the avatar after upgrading if necessary.
