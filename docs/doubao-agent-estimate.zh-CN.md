# 豆包桌面端「工作任务」Agent 模式：精确输入 + 估算输出

> 英文版见 [doubao-agent-estimate.md](./doubao-agent-estimate.md)。

## 结论先说

豆包桌面端**会**把输入账单写到本地：每条 Agent 模式的回复消息都带着 `extra.ext.context_window_usage` —— 客户端上报的、每次模型调用的精确输入明细（系统提示、消息、技能、工具），落在应用的 Chromium IndexedDB LevelDB 库里。TokenTracker 读取这些记录（`src/lib/doubao-idb.js`），按**上报的精确输入**计费。磁盘上任何地方都没有输出 token 账本，所以输出——以及 IndexedDB 已经不再保留的会话——仍然靠下面的会话轨迹**估算**。整个来源默认关闭，需要手动打开（`TOKENTRACKER_DOUBAO_ESTIMATE=1`）。

估算对象是豆包桌面端的工作任务 / Agent 模式（`agent_mode`），不是网页版聊天，也不是火山方舟 API。

## 和客户端实测对账

客户端其实算了一份精确账单，随 SSE 以 `context_window_usage` 下发给渲染进程，包含系统提示、消息、技能、工具四项和 `total_window_size`。这些数字同时也会落盘（见下一节），这次标定取的是实时快照。2026-12-09 主 Agent 的快照是：

| 部分 | token |
| --- | ---: |
| 系统提示词 | 4,084 |
| 消息 | 74,377 |
| 技能 | 9,216 |
| 工具及子智能体输出 | 144,964 |
| **合计** | **232,641** |

这里的 `tools` 是工具和子智能体累计的**输出**，不是工具 schema：同一段对话里它随着工具执行从 7k 涨到 155k，子智能体只有 14k。轨迹里本来就包含这些输出，所以估算器只需要额外加系统提示词和技能目录。

## 磁盘上的精确输入用量

用量记录在应用的 Chromium **IndexedDB LevelDB** 库里：

- `%LOCALAPPDATA%\Doubao\User Data\Default\IndexedDB\chrome_doubao-general-agent-cot_0.indexeddb.leveldb`：工作任务 COT 记录
- `chrome_doubao-launcher_0.indexeddb.leveldb`：启动器聊天
- `chrome_doubao-text-picker_0.indexeddb.leveldb`：划词/文本选择
- `chrome_doubao-chat_0.indexeddb.leveldb`：主聊天窗口（进行中的通用任务状态；压缩很勤，通常只剩最新快照）

每个库的写前日志（`*.log`）和 SSTable（`*.ldb`）保存着渲染进程持久化的 redux 状态（`;im-sdk:user:<uid>:default-chat-im-protocol-store`），其中 `state.mainTaskDataMap[sessionId].receivedMessages[messageId].extra.ext` 里带着 `context_window_usage`（JSON 字符串）。一轮用户对话对应**很多次模型调用**（Agent 循环），数字随着上下文增长被一次次覆盖——但每个中间状态都留存了两份，完整采集下来能得到**每次调用**一个的精确输入：

1. IndexedDB 记录本身；
2. 同一个 LevelDB 里的 **im-sdk 写日志**：`0x0a` + varint(长度) + protobuf `{ 1: idb键, 2: idb值 }`，挂在递增序号键下。

解码链（全部在 `src/lib/doubao-idb.js`，零依赖）：LevelDB WAL 记录 / SSTable 块（snappy 压缩）→ 写批的值 → IDB 值或 im-sdk 日志项 → Blink SerializedScriptValue（豆包分支把较大的值包成 `ff 11 02` + snappy 流）→ V8 ValueSerializer 流 → redux 状态。同一条消息上的数字按调用演进，例如某个会话第 2 轮先后是 68,974 → 70,237 → 71,519 → 72,804 → 74,179 → 75,439 → 76,937，七次调用去重求和就是这个轮次的精确输入（510,089 token），只看最新快照则会少算。

这些记录还能反过来标定字符换算。启动器 round 1 是纯文本短会话：把同一条记录按 UTF-16 解出正文，CJK 12,920 字、其他 2,871 字，按当前算法算是 13,718 token，客户端报 13,265，误差 +3.4%。这组样本说明「中文 1 字≈1 token、其他 3.6 字符≈1 token」对短文本是站得住的，不应该按 `bbpe155k` 说明里的 1.7 字/token 去改。

保留期限是短板：IndexedDB 每个会话只留**最新**一条消息，LevelDB 压实后旧的 WAL/日志版本会被回收。所以精确源是**实时追踪器**，不是存档：

- 两次同步之间完成的轮次能精确拿到；
- 开始追踪之前的历史只剩下每个会话的最后一个数字（而且只有最近的几个会话）；
- 在某台机器上整个 `~/.doubao` Agent 工作区被清空后这些 IndexedDB 记录还在——精确源也比轨迹活得久。

### 精确输入与轨迹估算的合并

输出 token 磁盘上没有，轨迹估算仍是唯一的输出来源。为了避免输入重复计费，轨迹读取器首次给某个会话计费时给出**权威**判定：

- **磁盘上没有轨迹** → 精确读取器直接计输入（`usage_precision=reported`）；
- 精确读取器对有轨迹的会话，以及发现阶段明确失败、尚未判定是否还有轨迹的会话**先扣住**事件（其他会话的发现失败不会牵连它们），等轨迹首次计费；轨迹覆盖量按该会话的所有 agent 轨迹合并计算。同一会话只要有一个 agent 轨迹读取失败，这一轮就不做精确权威判定，可读轨迹按估算计输入，失败的轨迹留到下次按字节续读；如果失败的读取连一个可读轮次都没有，就保持未判定，等完整发现确认轨迹消失后仍可放行扣住的精确输入：
  - 轨迹覆盖的调用数远多于精确读取器手里的（回填的会话）→ **估算保持权威**，扣住的事件丢弃；
  - 估算在精确数字出现前已经计过该会话的输入 → **估算保持权威**（扫描时刻的围栏无法对应到具体调用，之后切换可能漏掉半截轮次的输入）；
  - 否则（活跃会话，两边都在追）→ **精确胜出**，轨迹只计**输出**，扣住的事件放行计费。已经被估算围栏覆盖的调用不算作精确覆盖，因此当唯一保留的精确调用早已被围栏覆盖时，新轮次的输入仍按估算记录。
- 估算已经计过输入的轮次，按会话用时间戳（`estimateInputThrough`）圈起来，精确读取器不再重复计费。
- 设置 `TOKENTRACKER_DOUBAO_EXACT=0` 时，已经由精确来源负责的会话会退回用轨迹计输入并记录同一围栏；重新开启精确读取后只计该围栏之后的调用。精确读取器在该围栏之前已经扣住的调用仍归精确源，不会被之后仅在关闭精确读取期间的估算轮次丢弃。
- 轨迹消失后，扣住的事件会在完整发现确认轨迹已不存在时按同一围栏放行计费（该会话的发现不完整时继续扣住；只有确实计费时才锁定精确权威）。没有时间戳的精确事件不参与围栏比较，只在同步时的回退时间计一次。
- 待定事件缓冲达到上限时，无论轨迹是否已确认，新的扣留都会被推迟：事件不写入去重表，受影响文件的采集游标停在第一个被推迟的事件之前，留到后续同步重试，而不是丢弃。已经确认有轨迹且包含可读轮次的会话，估算器仍可接管并补上估算输入；轨迹为空或还没有完整轮次时，没有可读轮次支撑这种切换，权威来源保持未判定，精确采集继续可重试。发现尚未确认的纯精确调用也继续扣住，等完整发现解除扣留后再计费。
- 两种输入来源共用同一个会话计数标记；只要该会话的标记仍在保留上限（5,000 个会话）内，同一个会话只会被计数一次。

两种来源混在同一个桶里时标记 `usage_precision=mixed`。

已经写入的行不会被改写。旧版（纯估算）已经计过费的行保持 `estimated`；升级后第一次运行时，旧游标 `cursors.doubao.files[].lastSeenAt` 只对确实计过轮次的文件（`accountedTurns > 0`）一次性写入 `estimateInputThrough`，把旧版已经计过费的轮次圈起来，精确读取器不会重复计费。这些 `accountedTurns > 0` 的文件还会恢复共用的会话计数标记，已经计过数的会话不会再次计数；没有计过轮次的空扫描既不写围栏也不写标记。只有旧版从未见过、IndexedDB 里还留着的轮次（比如轨迹已被删除的会话）才会以 `reported` 补计。

### 审计

`scripts/doubao-usage-audit.cjs` 是只读工具：用同一个模块解码上面列出的所有库，按会话分组打印每次调用的数字、轮次、时间和合计。不打开数据库写、不碰运行中的客户端。读取库文件的错误会与“确实没有记录”的空结果分开报告，也会出现在 `--json` 输出里，并让命令以非零状态退出，避免把不完整的审计当成正常空结果；SSTable 头或块 restart 元数据损坏同样按读取错误报告，并且不会推进该文件的检查点。

## 会话轨迹：输出估算的原料

Agent 每次干活都会在下面这个路径留一份追加写入的对话记录：

```
%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace
  \.sessions\<会话ID>\agents\<agent名>\system\trajectory.jsonl
```

每行一条 JSON，只有三个角色：

```json
{"role":"user","content":"..."}
{"role":"assistant","content":"...","tool_calls":[{"function":{"name":"...","arguments":"..."}}]}
{"role":"tool","content":"...","tool_call_id":"..."}
```

没有时间戳，没有 token 字段。这是输出估算的全部原料。

## 估算口径

Agent 的每一轮工具调用都是一次完整的模型请求：系统提示、工具说明、到目前为止的全部对话（含工具输出）都会重新发一遍。所以：

- **输入** = 固定开销（系统提示词 + 技能目录）+ 到这一轮为止累计的对话内容（消息、工具调用和工具输出），超过输入上限的部分按上限截断
- **输出** = 本条 assistant 文本 + 工具调用的函数名和参数
- **字符换算**：中文按 1 字 ≈ 1 token，其它字符按 3.6 字符 ≈ 1 token

固定开销分两块：

- **系统提示词**：服务端拼装，正文落不到磁盘（只有 token 数会随 `context_window_usage` 落盘）。实测是 4,084 token，估算器保留 4,000 底数。
- **技能目录**：内置 manifest 里的 105 个技能，按「名字 + 约 80 字描述 + 位置」逐轮注入。按 80 字截断实测是 9,229 token，和客户端报的 9,216 基本一致。本地技能根目录是按需加载的，不算在这个目录里。

所以这台机器上每轮固定开销约 1.32 万 token，不是 3.7 万。旧版把本地每个 `SKILL.md` 都加进去，把技能目录放大了约三倍。

## 打开方式

```powershell
$env:TOKENTRACKER_DOUBAO_ESTIMATE = "1"
tokentracker sync
```

其它可选变量：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `TOKENTRACKER_DOUBAO_HOME` | 指定工作区根目录（换机器、换用户配置时用） | `%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace` |
| `TOKENTRACKER_DOUBAO_MODEL` | 写进队列的模型名 | `doubao-agent` |
| `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` | 直接覆盖固定开销（系统提示词 + 技能目录），设了就不再算技能目录 | 不设 |
| `TOKENTRACKER_DOUBAO_SKILL_CATALOG` | 设为 `0` 关掉技能目录实测，只留 4000 底数 | 开启 |
| `TOKENTRACKER_DOUBAO_IMAGE_TOKENS` | 每张附图折多少 token | `1000` |
| `TOKENTRACKER_DOUBAO_CONTEXT_LIMIT` | 输入上限，超过按上限算；`0` 关闭截断 | `232000` |
| `TOKENTRACKER_DOUBAO_EXACT` | 设为 `0` 关掉 IndexedDB 精确输入读取，只留轨迹估算 | 开启 |
| `TOKENTRACKER_DOUBAO_INDEXEDDB` | 覆盖 IndexedDB 库根目录（默认 `%LOCALAPPDATA%\Doubao\User Data\Default\IndexedDB`） | 不设 |

数据以 `source=doubao`、`model=doubao-agent` 写进 `queue.jsonl`，成本和账单数据没有关系，`total_cost_usd` 固定为 0。

## 增量与去重

- 按字节记游标，只读文件新增的部分；没写完的最后一行留到下次再读。
- 同一个会话只算一次 `conversation_count`，后续同步不再加。
- 轨迹文件被运行时重写变短时，会从头扫但跳过已经算过的前缀，不会重复计数。
- 游标按文件路径保存，最多保留 5000 个；被淘汰的旧会话如果再次出现，会从头再算一遍。
- 只在手动同步和桌面端刷新里跑，5 分钟一次的后台轻量同步会跳过它，避免估算值频繁进出队列。

## 时间归属

轨迹里没有时间戳，所以一次同步里新读到的若干轮对话，统一归到**文件最后写入时间**所在的那个半小时。边用边同步（比如每 5 分钟或每小时）时基本等于实时；一次性回填历史时，会集中到每个会话结束的那个时间点。

桶的键是「来源 + 模型 + 半小时」，行里存的是那半小时的累计值，不是限量。多个会话如果在同一个半小时里结束，会合并成一行，所以行数少于会话数是正常的。同步越勤，桶随时间继续增加，没有上限。

## 已知局限

1. 不是账单数据。真实计费还包含缓存命中、工具调用服务端开销，这里对不上。
2. 系统提示词保留 4000 底数；实测是 4084，固定部分误差在 1% 以内。
3. 推理 / 思考 token 不在轨迹里，完全没算，输出会偏低。
4. 缓存命中没建模，全部按未缓存输入算，输入会偏高。
5. 图片按每张 1000 token 估，没按实际分辨率算；附件文件不计。
6. 只扫 `Default` 这一个配置目录。
7. 时间只落到半小时，轨迹本身没有逐条时间戳。
8. 技能目录按「内置 manifest 全量注入」计算；实测 105 个技能是 9216 token。客户端改目录或描述长度后要重新标定。
9. 超长会话按 232k 截断。客户端报的窗口是 300k，但 `300k_230` 配置的输入上限约 230k；实测最大值是 232,641。具体压缩规则是从快照反推的，没有文档。
10. 字符换算法仍是近似；纯文本短会话实测 +3.4%，工具多的会话误差约 5%，没到上限的超短会话仍可能更大。现在它只作用于输出和 IndexedDB 不再保留的会话。
11. 输出 token 磁盘上任何地方都没有，输出永远是估算值——对精确读取器管输入的会话，估算的输出进同一个桶（`usage_precision=mixed`）。
12. 精确读取器只能看到 LevelDB 还留着的东西。两次同步之间完整结束的会话能拿到；首次同步前就被压实掉日志版本的轮次拿不到。
13. 同一条消息上字节数完全相同的两次调用（比如重试时上下文一致）会被合并成一次计费。

## 系统提示词到底能不能读到

能读到一部分，读不全：

- 桌面端安装目录 `Application\app\local_webcontents\extensions\ai-views\static\js\39371.js` 里有 Agent 工具的说明文本（例如 `create_agent` 的整段描述），这些是本地拼进请求的。
- 但主提示词（身份、安全规则、协作流程）不在安装包里，是服务端下发的，本地任何日志、数据库、LevelDB 都没有落盘。安装包里还有一个 `base-*.tar.zst` 运行时包，解开只有 node / python / pwsh 这些执行环境，没有提示词。

实时快照已经给出系统提示词的精确值 4,084，固定部分可以标定。剩下的不确定项是字符换算和客户端的压缩策略，不是系统提示词。

## 验证

```powershell
# 看当前机器上有多少份轨迹、开关是否打开
tokentracker status

# 全量同步（开关打开时会顺带解析豆包轨迹）
tokentracker sync
```

`status` 的 Sources 段会显示：

```
- Doubao work-task agent: passive reader (42 agent transcripts, 4 IndexedDB stores found, enabled, exact input usage + estimated output)
```

## 精确数字在哪里（又不在哪里）

写这个解析器之前把这些地方都翻过一遍：

- `User Data\sdk_storage\log\saman_*.log`、`agent_infra_*.log`：只有事件和路径，没有请求体或用量。
- `User Data\Tea\tea.db`：埋点数据库，没有 token 字段。
- `chrome_doubao-general-agent-cot_0`、`chrome_doubao-launcher_0`、`chrome_doubao-text-picker_0`、`chrome_doubao-chat_0`：收获所在——它们的 LevelDB 写前日志、SSTable 和 im-sdk 日志带着每次模型调用的 `context_window_usage`（见「磁盘上的精确输入用量」），可用 `scripts/doubao-usage-audit.cjs` 只读审计。chat 库压缩得很勤，通常只保留每个任务的最新快照；另外三个库能保留逐次调用的完整历史。
- `saman_shell_db_storage`、`saman_shell_persistent_storage_v1`：应用配置和缓存，没有用量。
- `trajectory.jsonl`：完整对话，但没有时间戳和用量。

所以输入账单现在从磁盘精确读取。真正哪里都没有的是**输出**侧：任何库、日志、轨迹都不记录一次模型调用产出了多少 token，输出因此保持估算。抓包或改客户端仍然不做。
