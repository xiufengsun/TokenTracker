# 豆包桌面端「工作任务」Agent 模式的用量估算

> 英文版见 [doubao-agent-estimate.md](./doubao-agent-estimate.md)。

## 结论先说

豆包桌面端不把 token 用量写到本地。模型返回的用量统计只用于界面展示和额度扣减，落不到任何能读的文件里。所以 TokenTracker 对这个来源给的是**估算值**，而且默认关闭，需要手动打开。

估算对象是豆包桌面端的工作任务 / Agent 模式（`agent_mode`），不是网页版聊天，也不是火山方舟 API。

## 唯一能读到的数据：会话轨迹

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

没有时间戳，没有 token 字段。这是估算的全部原料。

## 估算口径

Agent 的每一轮工具调用都是一次完整的模型请求：系统提示、工具说明、到目前为止的全部对话（含工具输出）都会重新发一遍。所以：

- **输入** = 固定开销 + 到这一轮为止累计的对话内容，超过上下文窗口的部分按窗口上限截断
- **输出** = 本条 assistant 文本 + 工具调用的函数名和参数
- **字符换算**：中文按 1 字 ≈ 1 token，其它字符按 3.6 字符 ≈ 1 token

固定开销分两块：

- **指令 + 工具 schema**：服务端拼装，落不到磁盘。桌面端安装包里只有给客户端执行的那几个工具留了说明片段，没有主提示词。这部分保留 8000 的保守底数。
- **技能目录**：每装一个技能，运行时都会把「名字 + 约 100 字描述 + 位置」塞进系统提示，逐轮重发。这部分本地能读到，所以直接实测：内置技能读运行时 manifest 的 `skill_meta_list`，本地技能读各根目录下 `SKILL.md` 的 YAML 头。

实测下来，技能装得多的机器，技能目录约 2.9 万 token，加上 8000 底数，每轮固定开销约 3.7 万。技能装得越多，这个数越大，估算器每次同步会重新测。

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
| `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` | 直接覆盖每轮固定开销，设了就不再算技能目录 | 不设 |
| `TOKENTRACKER_DOUBAO_SKILL_CATALOG` | 设为 `0` 关掉技能目录实测，只留 8000 底数 | 开启 |
| `TOKENTRACKER_DOUBAO_IMAGE_TOKENS` | 每张附图折多少 token | `1000` |
| `TOKENTRACKER_DOUBAO_CONTEXT_LIMIT` | 上下文窗口上限，超过按上限算；`0` 关闭截断 | `256000` |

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
2. 指令和工具 schema 仍是 8000 的底数，不是实测值；这是目前最大的单项误差。
3. 推理 / 思考 token 不在轨迹里，完全没算，输出会偏低。
4. 缓存命中没建模，全部按未缓存输入算，输入会偏高。
5. 图片按每张 1000 token 估，没按实际分辨率算；附件文件不计。
6. 只扫 `Default` 这一个配置目录。
7. 时间只落到半小时，轨迹本身没有逐条时间戳。
8. 技能目录按「全部已安装技能都会进提示」计算；如果某天运行时改成按需加载，这里会偏高。
9. 超长会话按 256k 窗口截断；如果运行时实际是压缩摘要而不是截断，长会话的输入会偏高。

## 系统提示词到底能不能读到

能读到一部分，读不全：

- 桌面端安装目录 `Application\app\local_webcontents\extensions\ai-views\static\js\39371.js` 里有 Agent 工具的说明文本（例如 `create_agent` 的整段描述），这些是本地拼进请求的。
- 但主提示词（身份、安全规则、协作流程）不在安装包里，是服务端下发的，本地任何日志、数据库、LevelDB 都没有落盘。安装包里还有一个 `base-*.tar.zst` 运行时包，解开只有 node / python / pwsh 这些执行环境，没有提示词。

所以「精确值」只能做到技能目录这一层：这部分占了固定开销的大头，而且是本地可测的。剩下的指令和工具 schema 只能保留底数，或者你用 `TOKENTRACKER_DOUBAO_SYSTEM_TOKENS` 按经验覆盖。

## 验证

```powershell
# 看当前机器上有多少份轨迹、开关是否打开
tokentracker status

# 全量同步（开关打开时会顺带解析豆包轨迹）
tokentracker sync
```

`status` 的 Sources 段会显示：

```
- Doubao work-task agent: passive ESTIMATE (42 agent transcripts found, enabled, ~37.0k system tokens/request)
```

## 为什么不做“真数”

写这个解析器之前把这些地方都翻过一遍，全都没有 token 明细：

- `User Data\sdk_storage\log\saman_*.log`、`agent_infra_*.log`：只有事件和路径，没有请求体或用量。
- `User Data\Tea\tea.db`：埋点数据库，没有 token 字段。
- `User Data\Default\IndexedDB\chrome_doubao-chat_*`：会话元数据，没有用量。
- `saman_shell_db_storage`、`saman_shell_persistent_storage_v1`：应用配置和缓存，没有用量。
- `trajectory.jsonl`：完整对话，但没有时间戳和用量。

要拿真数只能抓包或改客户端，这两条都不适合做成常驻功能。
