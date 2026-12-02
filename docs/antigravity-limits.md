# Antigravity quota and local usage

TokenTracker reads local Antigravity session metadata to count tokens. You can
check quota directly with [`/usage`](https://antigravity.google/docs/cli/commands/usage)
in the official Antigravity CLI (`agy`). To show quota in TokenTracker, opt in to
snapshots from the official CLI's [status line](https://antigravity.google/docs/cli/statusline/).

## Enable quota snapshots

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

Restart `agy`. The Limits page shows the last snapshot emitted by the official
CLI, including the available Gemini and Claude/GPT windows. To refresh the
official CLI, open `/usage` there. TokenTracker drops windows that have reset
and stops showing snapshots older than 30 minutes.

The collector saves quota percentages and reset times locally. Antigravity
handles sign-in and quota requests. Section 6 of the
[Antigravity terms](https://antigravity.google/terms) restricts the use of its
credentials outside the official runtime.

To stop capturing quota, remove the command or disable the custom status line
in `agy`. To also hide any saved snapshot immediately, restart TokenTracker
with `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` in its environment.

If you are still running TokenTracker v1.5.36, set
`TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` in the environment of the TokenTracker
process and restart it to turn off the earlier lookup.
