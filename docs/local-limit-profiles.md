# Additional accounts in Limits

On the local dashboard, use **Limits → Add account**. Select Codex, Qoder, or Qoder CN, name the profile, and enter the absolute path to a signed-in CLI configuration directory. A path beginning with `~/` is relative to the user's home. For Codex, choose the directory used as `CODEX_HOME`. For Qoder, use the corresponding `QODER_CONFIG_DIR` or `QODERCN_CONFIG_DIR`.

The main login stays on the usual provider card. Additional profiles check their own current CLI login while Limits is visible. Refresh a single profile with its refresh icon or all visible profiles with the page refresh button. Sign in again using that CLI if a session expires. TokenTracker never rotates an additional login or changes the active CLI account. Hiding a provider also hides its profiles and stops their polling.

Each profile stores a display name, provider, random identifier and directory in the local tracker folder. Qoder records balance changes in a separate local file, partitioned by profile and identified account or organization. The newest 90 changes can be viewed, out of at most 720 retained per identified account. An unidentifiable account does not write history. Removing a profile removes its stored history, leaving the CLI login in place. These snapshots are separate from token counts and cloud quota sync.
