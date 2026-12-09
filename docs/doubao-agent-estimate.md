# Doubao desktop "work-task" agent: estimated usage

## TL;DR

The Doubao desktop app does not write token usage to disk. The usage numbers the
app shows are rendered in the client and used for quota accounting; none of them
reach a file that can be read afterwards. TokenTracker therefore treats this
source as an **estimate**, and it is **opt-in** (`TOKENTRACKER_DOUBAO_ESTIMATE=1`).

The source covers the desktop app's work-task / Agent mode (`agent_mode`). It
does not cover the web chat, and it does not cover the Volcano Ark API.

## The only readable input: session trajectories

Every agent run appends to a transcript under:

```
%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace
  \.sessions\<session-id>\agents\<agent-name>\system\trajectory.jsonl
```

Each line is one JSON record with a role of `user`, `assistant` or `tool`:

```json
{"role":"user","content":"..."}
{"role":"assistant","content":"...","tool_calls":[{"function":{"name":"...","arguments":"..."}}]}
{"role":"tool","content":"...","tool_call_id":"..."}
```

There are no timestamps and no `usage` fields. That is the entire raw material.

## Estimation model

Each tool round-trip in Agent mode is a full model request: system prompt, tool
schemas and the whole conversation so far (including tool output) are re-sent.
So, per assistant record:

- **input** = fixed overhead + the accumulated conversation up to that turn,
  truncated at the context window
- **output** = this assistant message plus its tool-call names and arguments
- **token conversion** = 1 token per CJK character, 1 token per 3.6 characters
  otherwise

The fixed overhead has two parts:

- **Instructions + tool schema**: assembled server-side and never written to
  disk. The desktop bundle only contains the client-side tool blurbs (for
  example the full `create_agent` description), not the main system prompt.
  This part keeps a conservative floor of 8000 tokens.
- **Skill catalog**: every installed skill contributes "name + ~100-character
  description + location" to the system prompt on every request. This part is
  readable locally, so it is measured: built-in skills come from
  `skill_meta_list` in the runtime bundle manifest, user skills come from the
  YAML front matter of each `SKILL.md` under the known skill roots.

On a development machine with a large skill collection the catalog measured
about 29k tokens, giving roughly 37k tokens of fixed overhead per request. The
estimator re-measures the catalog on every sync, so the number follows what is
actually installed.

## Enabling it

```powershell
$env:TOKENTRACKER_DOUBAO_ESTIMATE = "1"
tokentracker sync
```

Optional variables:

| Variable | Purpose | Default |
| --- | --- | --- |
| `TOKENTRACKER_DOUBAO_HOME` | Workspace root (another user profile, another machine) | `%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace` |
| `TOKENTRACKER_DOUBAO_MODEL` | Model name written to the queue | `doubao-agent` |
| `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` | Override the per-request fixed overhead; disables catalog measurement | unset |
| `TOKENTRACKER_DOUBAO_SKILL_CATALOG` | `0` disables catalog measurement and keeps only the 8000 floor | on |
| `TOKENTRACKER_DOUBAO_IMAGE_TOKENS` | Tokens per attached image | `1000` |
| `TOKENTRACKER_DOUBAO_CONTEXT_LIMIT` | Context window cap; `0` disables truncation | `256000` |

Rows are written with `source=doubao` and `model=doubao-agent`. They carry no
billing relationship: `total_cost_usd` is always 0.

## Incrementality and de-duplication

- A byte cursor tracks how much of each transcript has been read; the trailing
  partial line is left for the next run.
- `conversation_count` counts a session once.
- If a transcript shrinks (the runtime rewrote it), it is rescanned from the
  start but the already-counted prefix is skipped, so nothing is double-billed.
- Cursors are keyed by absolute path and capped at 5000 entries; an evicted
  session that reappears is re-counted from scratch.
- The parser runs on manual sync and on the desktop refresh loop, but is skipped
  by the 5-minute lightweight background sync to keep estimates from churning
  in and out of the queue.

## Time attribution

Transcripts have no timestamps, so rounds discovered in one sync are attributed
to the half-hour bucket of the **file's last write time**. With frequent syncs
this is close to real time; a one-off backfill concentrates each session into
the bucket where the session ended.

Buckets are keyed by source + model + half-hour and hold cumulative values for
that window, not a limit. Several sessions ending in the same half-hour merge
into one row, so there are fewer rows than sessions. Buckets keep growing over
time; there is no cap.

## Known limitations

1. Not billing data. Real invoices include cache hits and server-side tool
   overhead that this cannot reproduce.
2. The 8000-token instruction/schema floor is a constant, not a measurement;
   it is the single largest error term.
3. Reasoning / thinking tokens are not in the transcript and are not counted,
   so output is understated.
4. Cache hits are not modeled; everything is priced as uncached input, so input
   is overstated.
5. Images are estimated at 1000 tokens each regardless of resolution; attached
   files are not counted at all.
6. Only the `Default` profile directory is scanned.
7. Time resolution is half an hour because the transcript has no per-record
   timestamps.
8. The catalog assumes every installed skill is injected into every prompt. If
   the runtime ever switches to on-demand loading, this will overstate.
9. Long sessions are truncated at a 256k window. If the runtime actually
   compacts (summarizes) instead of truncating, long sessions are overstated.

## Can the system prompt be read?

Partly, but not fully:

- The installed bundle at
  `Application\app\local_webcontents\extensions\ai-views\static\js\39371.js`
  contains the client-side tool descriptions that are assembled locally, such
  as the full `create_agent` blurb.
- The main prompt (identity, safety rules, collaboration protocol) is delivered
  by the server. It is not in the bundle: logs, LevelDB, IndexedDB and the
  `saman_*` stores contain no request bodies. The `base-*.tar.zst` runtime
  bundle only ships node, python and pwsh; there is no prompt inside.

So the best local accuracy is at the skill-catalog layer, which is the bulk of
the fixed overhead and is measurable. The rest stays a documented floor, or can
be overridden with `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS`.

## Verifying

```powershell
# How many transcripts exist on this machine, and is the switch on
tokentracker status

# Full sync (parses Doubao transcripts when the switch is on)
tokentracker sync
```

`status` shows a line such as:

```
- Doubao work-task agent: passive ESTIMATE (42 agent transcripts found, enabled, ~37.0k system tokens/request)
```

## Why not real numbers

Before writing the parser these locations were checked and none carry token
detail:

- `User Data\sdk_storage\log\saman_*.log`, `agent_infra_*.log`: events and
  paths only, no request bodies or usage.
- `User Data\Tea\tea.db`: telemetry database, no token fields.
- `User Data\Default\IndexedDB\chrome_doubao-chat_*`: chat metadata, no usage.
- `saman_shell_db_storage`, `saman_shell_persistent_storage_v1`: app config and
  caches, no usage.
- `trajectory.jsonl`: full conversation, no timestamps and no usage.

Real numbers would require packet capture or patching the client, neither of
which belongs in a passive reader.
