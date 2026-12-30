# Local Sessions platform coverage

The Sessions page is a local-only metadata inventory, not a second usage ledger.
It must not create a session from an account total, request-only counter, token
context window, credit balance, or an unrelated app identity. Actual account IDs
are not available in most on-disk formats. A session is identified by its
provider and observed vendor session ID (or stable local file identity when that
provider's own collector uses a file-scoped ID). Installed-provider/account
credentials are never read for identity. No prompts, replies, command output,
or tool arguments are projected to the API or persisted in newly added rows.

The shared registry in `src/lib/session-platforms.json` enumerates source groups
from the README's Supported AI Tools table and sync collectors. The browser
uses it for source filtering and an explicit coverage matrix. A provider
without a local file is "no local sessions observed", not zero account usage.

## Identifier conventions and aliases

- **Canonical session source ids** are the ids written on session rows and used
  by `?source=` filters. Existing ids are kept for backward compatibility.
- **Kimi**: both `~/.kimi` (legacy) and `~/.kimi-code` (official Kimi Code)
  transcripts are emitted under the canonical session source `kimi`, matching
  the Usage ledger. Sync source ids `kimi-code` / `kimi_code` are aliases for
  that source; `?source=kimi-code` resolves to `kimi` and the picker label stays
  "Kimi Code".
- **Kilo Code**: the VS Code extension source id is `kilo-code` (the same id
  the Usage collector writes to hourly buckets and the leaderboard column key
  `leaderboard.column.kilo-code`). The sync CLI alias `kilo-code -> kilocode`
  is preserved; the registry lists `kilocode` as an alias of `kilo-code`, and
  `?source=kilocode` resolves to `kilo-code`. Kilo CLI (`kilo-cli`, OpenCode
  SQLite) remains a separate source.
- **Claude Science**: canonical id is `claude-science` (hyphenated), matching
  the sync source and the `~/.claude-science` reader. It stays request-only in
  the coverage matrix because its frames table has no stable session
  relationship.
- **Dots**: routed through pi (`dots` is shown as routed, `?source=dots`
  resolves to `pi`); it is not a separate independent account.
- The older `claudescience` spelling was an unreleased registry typo and is
  corrected to `claude-science`; display-name normalization already treats both
  spellings identically.

## Parent-child lineage

A subagent/session link is expanded only from an explicit, non-empty vendor
parent identifier recorded by the source itself:

| Source family | Parent identifier | Behavior |
|---|---|---|
| Codex, AStudio, Every Code | `session_meta` `forked_from_id` (fallback `parent_thread_id`) | Linked when the parent row exists in the same source. Malformed/numeric ids are ignored; cross-source matches stay orphans. |
| OpenCode, ZCode, Kilo CLI, Mimo, DuMate | `session.parent_id` in the OpenCode SQLite schema | Linked when the parent row exists in the same source; imported-only parents that produce no row leave their children as orphans. |
| DeepSeek Harness, Antigravity | Existing dedicated lineage rules | Unchanged. |

- A parent link is never fabricated: an orphan keeps `parent_session_id` and
  `thread_kind = "subagent"`, sets `orphaned_subagent = true`, and has no
  `parent_session_hash`; it is not rewritten as a root session.
- Self-parent and cyclic links are marked `parent_link_conflict` and are not
  expanded.
- `combined_total_tokens` / `subagent_total_tokens` are derived views only; each
  row's authoritative `total_tokens` is unchanged, so summing rows conserves the
  ledger and never double counts child usage.

## Existing and newly supported adapters

| Source | Source of session identity and token data | Time precision / limitations |
|---|---|---|
| Claude, Codex, Grok, ZCode, OpenCode, Kimi, OMP, DSH, Pi, Antigravity | Existing dedicated scanners | Existing behavior retained. Kimi includes its legacy and Code roots, Antigravity includes its variants. |
| AStudio, Every Code | Native Codex-format rollout session IDs | Original event timestamps and existing compatible signal/performance reader. Physical/UUID mirrors are grouped once; fork lineage follows `forked_from_id` / `parent_thread_id` within the same source. |
| Gemini CLI | Session header / JSON or JSONL usage events | Canonical 30-minute usage buckets; project only if cwd recorded. |
| Droid | Session settings file, cumulative token usage | Lifetime snapshot, not historical daily usage or duration. |
| Reasonix | Session telemetry + metadata sidecar | Lifetime snapshot, not historical daily usage or duration. |
| Roo Code, Kilo Code | Task UUID and request-usage entries | Canonical 30-minute buckets. |
| Cline | Local file-scoped session identity and native metrics | Canonical 30-minute buckets; teammate UUID collisions remain distinct. |
| Muse Code | Session-stream ID and deduplicated provider usage IDs | Canonical 30-minute buckets. |
| Command Code | Header session ID and canonical event identity | Exact event timestamp; fork/import replays counted once. |
| Craft Agents | Cumulative header session ID and tokenUsage | Lifetime snapshot. |
| Kilo CLI | Native OpenCode SQLite schema | Existing OpenCode event, lineage (`parent_id`) and duration logic, with independent source identity. |
| WorkBuddy / WorkBuddy AI | Session ID, detailed JSONL; trace/explicit cumulative SQL fields only as fallback | Exact event timestamp or lifetime trace/SQL snapshot; context-window `used` is not usage. Detailed JSONL adds observed `topic` title, distinct user turns and 30-minute-gap activity span; trace/SQL snapshots leave title/turns unknown. |
| Goose / Hermes | Session table cumulative fields | Lifetime snapshot; no invented throughput. |
| Devin | Metadata-only message projection, canonical request owner | Event timestamp, fork/compaction replay deduplicated. Unknown price remains unpriced. |
| OpenClaw | Legacy session transcript + SQLite event/session IDs | Event timestamp; migration archives reconciled by canonical event identity/occurrence. Compaction windows excluded. |
| DeepAI / free-pi / Prime Agent / MiniMax Code | Native session header or session directory and canonical pi-family collector | Half-hour buckets; Prime routed backend usage remains separate for pricing. pi-derived main transcripts add `session_info` title, distinct main-transcript user turns and 30-minute-gap activity span (entry ids deduplicated across copies). |
| CodeBuddy | Detailed JSONL session ID and native usage collector | Half-hour buckets. Extension logs without a reliable session link are excluded. JSONL adds observed `topic` title, distinct user turns and 30-minute-gap activity span; absent metadata stays null. |
| Zed Agent | Thread ID, native thread usage counters | Lifetime snapshot; providers with dedicated readers excluded. |
| TRAE international | Local SQLCipher metadata projection with existing reader | Original turn timestamps. Latest copies replace older turns; missing token splits and estimated values are flagged. |
| GitHub Copilot | Unified session-store SQLite usage events | Original event timestamp. Legacy OTEL/API aggregate records and old app-only snapshots without reconciled session ownership are not imported. |
| Unsloth Studio | Chat thread ID and actual per-message metrics | Event timestamps. API request counters without a chat thread ID excluded. |
| Mimo / DuMate | OpenCode-format IDs with native-provider filtering | Existing OpenCode event and `parent_id` lineage logic; imported Claude/OpenCode history excluded (a filtered parent leaves children as orphans), DuMate reasoning remains disjoint. |
| Kiro CLI | Native SQL conversation IDs and legacy/v2 session files with exact migration aliases | Explicit counters when available, otherwise marked estimates from canonical length telemetry; credits and desktop totals remain unassigned. |
| OmO | Native session header and nested entry IDs with Claude response-ownership reconciliation | Exact timestamp; reasoning subset not double billed. Unknown or ambiguous ownership stays partial. |
| Qoder / Qoder CN | Verified legacy SQLite session IDs and v2 JSONL message identity | Exact event timestamps, edition-separated; credit-only records are marked unavailable, never converted into fake token totals. |

Date filters for time-bucket adapters operate at the reported bucket precision.
Lifetime snapshot rows describe the whole retained session, not an estimate of
usage on a chosen day. Speed and first-response latency remain unavailable
unless the source records actual request timing; the additional CodeBuddy,
WorkBuddy and pi-derived metadata pass only records observed activity span
(30-minute idle gap), never a fabricated tokens-per-second or latency value.
For these metadata-adapted sources, unknown turn/activity values remain null in the browser API; a known zero is distinct. A pi user message without a stable entry ID in multiple physical copies makes the turn total unknown (identical text is not identity). In one transcript, distinct idless lines remain distinct events. A WorkBuddy topic without a session ID is assigned only when the same file provides one unambiguous explicit session ID, or uses its established file-scoped identity with no explicit IDs; a multi-session file without topic ID cannot supply that title.
Model estimates use the existing pricing engine; they are not a vendor invoice.
Session storage is local and read-only; the sidecar caches metadata and does not
change the underlying usage queue or remote reports.

## Remaining sources

- **Cursor / TRAE Work CN / Doubao**: account/quota or remote sources are outside
  the local metadata boundary. No account API calls or credential access from Sessions.
- **OpenSquilla / LM Studio / Ollama / MLX-LM / AnythingLLM Desktop / Claude
  Science (`claude-science`)**: the current token collector has
  request/frame/aggregate counters, not a stable session relationship in the
  verified fixtures. A workspace is not a conversation; a request or frame is
  not a session, and OpenSquilla never gets a fabricated session id.
- **Dots**: routed through pi, not a separate independent ChatGPT Dot account.
- **Kiro IDE / Copilot legacy OTEL and app-only stores / CodeBuddy extension logs / Unsloth API-only events**: unsupported portions of otherwise supported platform families, because reliable ownership is not available across all historical storage forms.

No historical completeness claim: deleted/rotated logs, unreadable data, and
collector sources outside the session browser may explain differences with the
Usage dashboard. The API's coverage metadata and page disclosure show the
supported and unsupported source groups independently of the active filters.
