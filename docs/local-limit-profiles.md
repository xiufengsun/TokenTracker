# Additional accounts in Limits

On the local dashboard, use **Limits → Add account**. Select a tool, name the profile, and enter the absolute path to its directory. A path beginning with `~/` is relative to the user's home.

| Tool | Directory |
| --- | --- |
| Codex | Signed-in `CODEX_HOME` |
| Qoder or Qoder CN | Signed-in `QODER_CONFIG_DIR` or `QODERCN_CONFIG_DIR` |
| Antigravity | Separate home containing `.gemini/antigravity-cli` with an existing file-based login |

The main login stays on the usual provider card. Additional profiles check their own current CLI login while Limits is visible. Refresh a single profile with its refresh icon or all visible profiles with the page refresh button. Sign in again using that CLI if a session expires. TokenTracker never rotates an additional login or changes the active CLI account. Hiding a provider also hides its profiles and stops their polling.

Each profile stores a display name, provider, random identifier and directory in the local tracker folder. Qoder records balance changes in a separate local file, partitioned by profile and identified account or organization. The newest 90 changes can be viewed, out of at most 720 retained per identified account. An unidentifiable account does not write history. Removing a profile removes its stored history, leaving the CLI login in place. These snapshots are separate from token counts and cloud quota sync.

## Antigravity

Antigravity can share an OS keyring login across the CLI, desktop app and IDE extensions. A second installation alone may show the same account. Use a separate home where the official CLI already has an independent file-based login. TokenTracker does not create logins or move credentials.

For example, if the second CLI keeps its data in `~/agy-work/.gemini/antigravity-cli`, enter **`~/agy-work`**. On macOS or Linux, check the two readings in a terminal before adding the profile. Run the same executable TokenTracker discovers: `TOKENTRACKER_ANTIGRAVITY_CLI_PATH` when that variable is a non-empty absolute path, otherwise `agy` from `PATH`, then the official install directory (`~/.local/bin/agy`), then common global bin directories such as `/opt/homebrew/bin` and `/usr/local/bin`. See [CLI discovery](antigravity-limits.md#cli-discovery). The examples below select that executable first, so set `TOKENTRACKER_ANTIGRAVITY_CLI_PATH` in the shell when you use the override. An invalid override fails closed instead of falling back to another binary. The environment assignments apply only to the middle command.

```sh
AGY="${TOKENTRACKER_ANTIGRAVITY_CLI_PATH:-$(command -v agy || echo "$HOME/.local/bin/agy")}"
"$AGY" usage --json
HOME="$HOME/agy-work" AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 "$AGY" usage --json
"$AGY" usage --json
```

Confirm the middle command shows the intended account and the last still shows your usual one. If the CLI asks you to sign in or only shows the default account, check the separate login in the CLI first. Keep the output private.

TokenTracker discovers the [official CLI](antigravity-limits.md#cli-discovery) once per lookup using your usual installation. Only the child process uses the selected home and file storage. The app checks each visible profile every two minutes or on manual refresh. Each profile has its own in-memory cache, which expires at the earliest window reset or after two minutes. A failed query shows an error on that row. The main card's CLI and status line snapshots stay separate. Setting `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` also disables profile queries.
