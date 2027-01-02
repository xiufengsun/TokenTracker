# Antigravity quota and local usage

TokenTracker reads local Antigravity session metadata to count tokens. Quota
appears automatically when the [official Antigravity CLI](https://antigravity.google/docs/getting-started) is installed, signed
in, and supports `agy usage --json`. If the command is unavailable, update the
official CLI. Users who only have the desktop app can check quota in
Antigravity's model settings.

For a second account with an independent CLI home, see [Additional accounts in Limits](local-limit-profiles.md#antigravity). When you check that account from a terminal, run the same executable described in [CLI discovery](#cli-discovery), including `TOKENTRACKER_ANTIGRAVITY_CLI_PATH` when it is set. The snapshot and fallback rules below apply to the main account.

## CLI discovery

TokenTracker searches for `agy` (`agy.exe` on Windows) in this order:

1. `TOKENTRACKER_ANTIGRAVITY_CLI_PATH` when set to a non-empty absolute path to
   the CLI executable. If the path is missing, not executable, or invalid,
   TokenTracker fails closed (serving a valid cached snapshot if available, or
   reporting unavailable) instead of falling back to another binary.
2. `PATH` entries from the process environment.
3. The official install directory (`~/.local/bin` on macOS/Linux,
   `%LOCALAPPDATA%\agy\bin` on Windows).
4. Common global bin directories, including `/opt/homebrew/bin` on macOS and
   `/usr/local/bin`.

Discovery runs in the quota reader, leaving the desktop server's `PATH`
unchanged. TokenTracker checks `agy usage --help` once per executable version
before requesting quota. On macOS, a slow first launch can finish this check
in the background for up to 25 seconds. The page waits at most 8 seconds for
the check. If quota is unavailable on first launch, refresh after the check
finishes. Only a foreground poll can run `agy usage --json`.

## Refresh and fallback

Normal polls reuse the Limits page's two-minute cache. A recent status line
snapshot can also satisfy a poll if it is the newest reading and none of its
windows have reset. Manual refresh requests a live reading.

TokenTracker saves normalized quota windows and their capture time in
`~/.tokentracker/tracker/antigravity-cli-quota.json` without account metadata.
This file is only a fallback. If a live query fails temporarily, TokenTracker
uses the newest usable snapshot for up to 30 minutes and marks it stale.
Expired windows are omitted. Stale readings are excluded from cloud sync.
When the CLI reports that you are signed out, TokenTracker clears both the
CLI and status line snapshots.

## Local transcript discovery

TokenTracker reads Antigravity transcripts from the standard Gemini directories,
T3 Code profiles, and Orca's per-session directories. For each Orca session,
it looks for `<session-hash>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
under the following directory.

| Platform | Orca session directory |
| --- | --- |
| macOS | `~/Library/Application Support/orca/agy-sessions` |
| Windows | `%APPDATA%\orca\agy-sessions` |
| Linux | `${XDG_CONFIG_HOME:-$HOME/.config}/orca/agy-sessions` |

If the same conversation appears in Orca and another discovered Antigravity
location, TokenTracker counts it once. It keeps reading the copy it already
tracks; for a new conversation it reads the copy with the conversation
database, or else the longer transcript.

## Status line snapshots for older CLI versions

Users who already configured the official CLI's [status line](https://antigravity.google/docs/cli/statusline/)
can keep using it. A recent snapshot can serve quota without launching a
separate CLI process.

Add a `statusLine` block to `~/.gemini/antigravity-cli/settings.json`. This
example uses the standard macOS desktop installation path.

```json
{
  "statusLine": {
    "type": "command",
    "command": "\"/Applications/TokenTracker.app/Contents/Resources/EmbeddedServer/node\" \"/Applications/TokenTracker.app/Contents/Resources/EmbeddedServer/tokentracker/src/lib/antigravity-statusline.js\"",
    "stack_with_default": true
  }
}
```

- **Windows:** Inside the TokenTracker installation folder, use
  `EmbeddedServer\node.exe` and
  `EmbeddedServer\tokentracker\src\lib\antigravity-statusline.js` as the two
  absolute paths. The default installation folder is
  `%LOCALAPPDATA%\Programs\TokenTracker`. Escape backslashes and quotes for
  JSON. To use `cmd.exe` with two quoted paths, surround the entire command
  with an additional pair of quotes.
- **npm or Linux:** Use `node` and the absolute path to
  `tokentracker-cli/src/lib/antigravity-statusline.js` under `npm root -g` after
  installing `tokentracker-cli` globally.

Keep your other settings when adding this block. If you already use a custom
status line, keep it and call the TokenTracker script from your existing
command, passing it a copy of the same standard input.

Restart `agy`. The Limits page can show the last snapshot emitted by the official
CLI, including the available Gemini and Claude/GPT windows. To refresh the
official CLI, open `/usage` there. TokenTracker drops windows that have reset
and stops showing snapshots older than 30 minutes.

The collector saves quota percentages and reset times locally. Antigravity
handles sign-in and quota requests. Section 6 of the
[Antigravity terms](https://antigravity.google/terms) restricts the use of its
credentials outside the official runtime.

To stop the status line snapshots, remove the command or disable the custom
status line in `agy`. To turn off automatic quota queries and hide saved
snapshots, restart TokenTracker with `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1`
in its environment.

If you are still running TokenTracker v1.5.36, set
`TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` in the environment of the TokenTracker
process and restart it to turn off the earlier lookup.
