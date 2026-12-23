# Doubao desktop "work-task" agent: exact input + estimated output

## TL;DR

The Doubao desktop app **does** write its input bill to disk: every agent-mode
reply message carries `extra.ext.context_window_usage` — the client-reported,
exact per-model-call input breakdown (system prompt, messages, skills, tools) —
persisted in the app's Chromium IndexedDB LevelDB stores. TokenTracker reads
those records (`src/lib/doubao-idb.js`) and bills them as **reported input**.
No output-token ledger exists anywhere on disk, so output — and any conversation
the IndexedDB no longer retains — is still **estimated** from the session
transcripts below. The whole source is **opt-in**
(`TOKENTRACKER_DOUBAO_ESTIMATE=1`).

The source covers the desktop app's work-task / Agent mode (`agent_mode`). It
does not cover the web chat, and it does not cover the Volcano Ark API.

## Calibration against the client

The client computes an exact bill for every request and streams it to the
renderer as `context_window_usage` (system prompt, messages, skills, tools and
`total_window_size`). Those figures are also persisted to disk (next section);
this calibration came from a live snapshot. The 2026-12-09 snapshot for the
main agent was:

| Part | Tokens |
| --- | ---: |
| system prompt | 4,084 |
| messages | 74,377 |
| skills | 9,216 |
| tools / sub-agent output | 144,964 |
| **total** | **232,641** |

`tools` is accumulated tool and sub-agent output, not a schema: in the same
conversation it grew from 7k to 155k as tools ran, and a sub-agent had only
14k. The transcript already contains that output, so the estimator only adds
the fixed system prompt and skill catalog.

## Exact input usage on disk

The usage records live in the app's Chromium **IndexedDB LevelDB** stores under
`%LOCALAPPDATA%\Doubao\User Data\Default\IndexedDB`:

- `chrome_doubao-general-agent-cot_0.indexeddb.leveldb` — work-task COT records
- `chrome_doubao-launcher_0.indexeddb.leveldb` — launcher chat
- `chrome_doubao-text-picker_0.indexeddb.leveldb` — text picker
- `chrome_doubao-chat_0.indexeddb.leveldb` — main chat window (active
  general-task state; compacted aggressively, usually just the latest snapshot)

Each store's write-ahead log (`*.log`) and SSTables (`*.ldb`) hold the renderer's
persisted redux state (`;im-sdk:user:<uid>:default-chat-im-protocol-store`), where
`state.mainTaskDataMap[sessionId].receivedMessages[messageId].extra.ext` carries
`context_window_usage` as a JSON string. One user round maps to **many model
calls** (the agent loop) and the figure is overwritten call by call as the context
grows — but every intermediate state survives twice, so a full harvest yields one
exact input figure **per model call**:

1. the IndexedDB record itself, and
2. an **im-sdk write journal** kept in the same LevelDB: `0x0a` + varint(length)
   + protobuf `{ 1: idb-key, 2: idb-value }` under sequence-numbered keys.

Decoding stack (all in `src/lib/doubao-idb.js`, dependency-free): LevelDB WAL
records / SSTable blocks (snappy-compressed) → write-batch values → IDB value or
im-sdk journal entry → Blink SerializedScriptValue (the Doubao fork wraps larger
values in `ff 11 02` + a snappy stream) → V8 ValueSerializer stream → redux
state. The value on one message evolves per call, e.g. round 2 of one
conversation grew 68,974 → 70,237 → 71,519 → 72,804 → 74,179 → 75,439 → 76,937
tokens across seven calls; summing the distinct figures gives the round's exact
input (510,089 tokens), while the newest snapshot alone would understate it.

These records double as tokenizer calibration. Launcher round 1 of one
conversation is a text-only short chat: decoding the same record as UTF-16
gives 12,920 CJK characters plus 2,871 other characters, or 13,718 tokens
under the current heuristic, against the client's 13,265 — a +3.4% error.
That supports keeping CJK at 1 token per character and other text at 3.6
characters per token; do not switch to the 1.7 characters/token guide from
the `bbpe155k` tool description.

Retention is the catch: the IndexedDB keeps only the **latest** message per
session, and LevelDB compaction eventually reclaims old WAL/journal versions.
That makes the exact source a **live tracker**, not an archive:

- rounds that complete between two syncs are captured exactly;
- history from before tracking started survives only as each conversation's
  final figure (and only for the ~most recent conversations);
- on one machine the whole `~/.doubao` agent workspace was wiped while these
  IndexedDB records survived — the exact source also outlives the transcripts.

### Merging exact input with the transcript estimate

Output tokens do not exist on disk, so the transcript estimate below stays the
only output source. To avoid double-billing input, each conversation gets an
**authority** verdict when the transcript reader first bills it:

- **no transcript on disk** → the exact reader bills input directly
  (`usage_precision=reported`);
- the exact reader **holds back** events for conversations that have a transcript
  and for undecided conversations whose transcript discovery failed (an unrelated
  discovery failure does not hold them) until that transcript is first billed.
  Transcript coverage is aggregated across every agent transcript of the
  conversation; if any transcript of a conversation cannot be read, no exact
  verdict is committed that round and the readable transcripts bill estimated
  input until the failed file is retried. If the failed read supplied no readable
  turn, the verdict stays undecided so held exact input can still bill once a
  complete discovery confirms the transcript is gone:
  - transcripts cover far more calls than the exact reader holds (a backfilled
    conversation) → the **estimate stays authoritative** and the held events are
    dropped;
  - the transcript already billed input before any exact figures were visible →
    the **estimate stays authoritative** (the scan-time fence cannot identify
    individual calls, so switching later could lose a partial turn's input);
  - otherwise (live conversation, both sources tracking it) → **exact wins**, the
    transcript bills **output only**, and the held events are flushed and billed.
    Calls already covered by the estimate fence do not count as exact coverage
    when making this verdict, so a new turn's input is still estimated when the
    only retained exact call was already fenced.
- rounds the estimate already billed input for are fenced per conversation by a
  timestamp (`estimateInputThrough`) and never re-billed by the exact reader.
- with `TOKENTRACKER_DOUBAO_EXACT=0`, an exact-authoritative conversation falls
  back to transcript input and records the same fence; re-enabling exact only
  bills calls after that fence. Events the exact reader already held before
  that fence stay exact-owned, so a later estimate-only pass does not discard
  their input.
- held events whose transcript disappears bill through the same fence once a
  complete discovery confirms the transcript is gone (incomplete discovery for
  that conversation keeps them held, and the flush only locks exact authority if
  it actually bills something). Untimed exact events have no timestamp to
  compare against the fence and bill once at the sync fallback time.
- when the pending-event buffer reaches its cap, new holds are deferred for
  both confirmed and unconfirmed transcripts. Deferred calls keep their full
  replayable usage payloads in the persisted cursor (bounded by a deferred-event
  cap) and the affected file's harvest cursor stops before the first deferred
  event, so a later sync retries them instead of discarding them. A deferred
  call counts toward the exact-authority comparison only while its replayable
  payload is preserved; if the deferred store overflows, the conversation falls
  back to estimated input when the transcript has readable turns instead of
  letting exact authority skip calls that were not saved. On retry, preserved
  payloads are replayed before newly scanned WAL events, so those calls still
  bill correctly even if IndexedDB compacts the WAL file before the retry. A
  replayed call keeps a durable billing acknowledgement tied to its source WAL
  file until that file's checkpoint consumes it (or the file is compacted away),
  so a failed WAL read followed by dedup eviction cannot bill the same call
  twice. Conversations with accepted holds remain reconcilable with the
  transcript so those holds release and free pending capacity for deferred
  calls. A confirmed
  transcript with readable turns can still take over and supply estimated input;
  a confirmed but empty transcript (or one without a complete turn) has no
  readable turn to justify that switch, so the verdict stays undecided and the
  exact harvest remains retryable. Unconfirmed or incomplete discovery likewise
  keeps held calls retryable until a complete discovery clears the hold.
- both sources share one conversation-count marker, so a conversation counted
  from either source is counted only once while its marker remains within the
  5,000-conversation retention cap.

A bucket that mixes both sources is marked `usage_precision=mixed`.

Rows already queued are never rewritten. Rows the estimate-only version billed
stay `estimated`; on the first run after upgrading, legacy
`cursors.doubao.files[].lastSeenAt` timestamps seed `estimateInputThrough`
once for files that actually billed turns (`accountedTurns > 0`), so rounds the
old version already billed are fenced off instead of being billed again by the
exact reader. Those same `accountedTurns > 0` entries seed the shared
conversation-count marker so already-counted conversations are not counted
again; an empty scan without an accounted turn seeds neither. Only rounds the old
version never saw (for example a conversation whose transcript was already
deleted) are recovered as `reported`.

### Audit

`scripts/doubao-usage-audit.cjs` is a read-only helper that decodes every
store in the list above with the same module and prints every distinct per-call
figure grouped by conversation, with the round, timestamps and totals. It does not open any
database for writing and does not touch the running app. Store read errors are
reported separately from an empty read, included in `--json` output, and make
the command exit non-zero so an incomplete audit is not mistaken for a clean one.
Malformed SSTable headers or block restart metadata are likewise reported as
read errors without advancing that file's checkpoint.

## Session transcripts: the output estimate's raw material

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

There are no timestamps and no `usage` fields. That is the entire raw
material for the output estimate.

## Estimation model

Each tool round-trip in Agent mode is a full model request: system prompt, tool
schemas and the whole conversation so far (including tool output) are re-sent.
So, per assistant record:

- **input** = fixed overhead (system prompt + skill catalog) + the accumulated
  conversation (messages, tool calls and tool output) up to that turn, capped
  at the input limit
- **output** = this assistant message plus its tool-call names and arguments
- **token conversion** = 1 token per CJK character, 1 token per 3.6 characters
  otherwise

The fixed overhead has two parts:

- **System prompt**: assembled server-side; its text is never written to disk
  (only its token count is, via `context_window_usage`). The live snapshot
  was 4,084 tokens; the estimator uses a 4,000 floor.
- **Skill catalog**: the bundled manifest's 105 skills, injected as "name +
  ~80-character description + location" on every request. At 80 characters the
  measured catalog is 9,229 tokens, matching the reported 9,216. User skill
  roots are loaded on demand and are not part of this catalog.

On the development machine the fixed overhead is therefore about 13.2k tokens,
not 37k. The previous version also added every user `SKILL.md`; that overcounted
the catalog roughly threefold.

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
| `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` | Override the fixed overhead (system + catalog); disables catalog measurement | unset |
| `TOKENTRACKER_DOUBAO_SKILL_CATALOG` | `0` disables catalog measurement and keeps only the 4,000 floor | on |
| `TOKENTRACKER_DOUBAO_IMAGE_TOKENS` | Tokens per attached image | `1000` |
| `TOKENTRACKER_DOUBAO_CONTEXT_LIMIT` | Input cap; `0` disables truncation | `232000` |
| `TOKENTRACKER_DOUBAO_EXACT` | `0` disables the exact IndexedDB input reader, keeping the transcript estimate | on |
| `TOKENTRACKER_DOUBAO_INDEXEDDB` | Override the IndexedDB store root (defaults to `%LOCALAPPDATA%\Doubao\User Data\Default\IndexedDB`) | unset |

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
2. The 4,000-token system-prompt floor is a constant; the live snapshot was
   4,084, so the fixed block is within 1%.
3. Reasoning / thinking tokens are not in the transcript and are not counted,
   so output is understated.
4. Cache hits are not modeled; everything is priced as uncached input, so input
   is overstated.
5. Images are estimated at 1000 tokens each regardless of resolution; attached
   files are not counted at all.
6. Only the `Default` profile directory is scanned.
7. Time resolution is half an hour because the transcript has no per-record
   timestamps.
8. The catalog assumes the bundled manifest is injected in full. The live
   snapshot confirms 9,216 tokens for 105 skills; re-measure if the client
   changes the catalog or the description length.
9. Long sessions are capped at 232k. The client reports a 300k window but
   compacts at the `300k_230` profile's 230k input limit; the observed maximum
   was 232,641. The exact compaction rule is inferred from snapshots, not
   documented.
10. The character-based tokenizer is still an approximation. The text-only
    short sample was +3.4%, tool-heavy sessions are around 5%, and very short
    sessions can still be worse. It now only applies to output and to
    conversations the IndexedDB no longer retains.
11. Output tokens are not on disk anywhere, so output is always estimated — and
    for conversations whose input the exact reader owns, the estimated output
    rides in the same bucket (`usage_precision=mixed`).
12. The exact reader only sees what LevelDB still holds. A conversation that
    finished entirely between two syncs is captured; rounds whose journal
    versions were compacted away before the first sync are not.
13. Two different calls with byte-identical usage figures on the same message
    (e.g. a retried call with the same context) collapse into one billed call.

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

The live snapshot gives the exact system prompt (4,084), so the fixed block is
calibrated. The remaining uncertainty is the character tokenizer and the
client's compaction policy, not the system prompt.

## Verifying

```powershell
# How many transcripts exist on this machine, and is the switch on
tokentracker status

# Full sync (parses Doubao transcripts when the switch is on)
tokentracker sync
```

`status` shows a line such as:

```
- Doubao work-task agent: passive reader (42 agent transcripts, 4 IndexedDB stores found, enabled, exact input usage + estimated output)
```

## Where the exact numbers live (and where they don't)

Before writing the parser these locations were checked for token detail:

- `User Data\sdk_storage\log\saman_*.log`, `agent_infra_*.log`: events and
  paths only, no request bodies or usage.
- `User Data\Tea\tea.db`: telemetry database, no token fields.
- `chrome_doubao-general-agent-cot_0`, `chrome_doubao-launcher_0`,
  `chrome_doubao-text-picker_0` and `chrome_doubao-chat_0`: the win — their
  LevelDB write-ahead logs, SSTables and im-sdk journal carry
  `context_window_usage` for every model call (see "Exact input usage on
  disk"), auditable with `scripts/doubao-usage-audit.cjs`. The chat store is
  compacted aggressively and usually holds only the latest snapshot per task;
  the other three keep the full per-call history.
- `saman_shell_db_storage`, `saman_shell_persistent_storage_v1`: app config and
  caches, no usage.
- `trajectory.jsonl`: full conversation, no timestamps and no usage.

So the input bill is now read exactly from disk. What is missing everywhere is
the **output** side: no store, log or transcript records how many tokens a
model call produced, which is why output stays estimated. Packet capture or
patching the client remains out of scope.
