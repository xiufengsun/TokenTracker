# iOS 永久删除账号处理流程

客户端收到 HTTP 202 时，服务端已受理申请并冻结账号。预计 30 天内办结。清除跨系统数据、核对续费和通知用户由获授权的工作人员逐单处理。部署前需确认负责人、每日查单渠道、临近到期升级方式、账单保留依据及完成通知渠道，并用专用测试账号完整演练。参见 [Apple 账号删除要求](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion)。

## 受理和回执

先应用 [0059 迁移](../migrations/0059_account_deletion.sql)，再部署 Worker 和客户端。移动端使用第一方 Bearer 会话，向 `POST /api/auth/account-deletion?client_type=mobile` 发送 JSON `{"confirmation":"DELETE"}`。已绑定 Apple 的账号还须在设备上重新授权，并随请求提交 `apple_code` 和 `apple_nonce`。不接收目标用户 ID。Apple 身份验证或撤销失败时保留本地服务会话，旧凭据无法直接申请删除。

成功后，按 `request_id` 跟踪 `requested_at` 和预计办结时间 `due_at`，均为 UTC。相同会话在原签名令牌过期前可以重取回执。Worker 不保存 Apple 授权码或访问令牌。第三方撤销和 D1 无法组成同一个事务，如撤销后写入失败，先按已认证账号核对队列，没有申请记录时再重新授权并提交。

受理事务会撤销本账号的会话、待兑换凭证、设备令牌、已批准的配对码和共享链接，关闭上榜并移除公开快照。后续登录、旧的公开写入和设备重新授权受到限制。该事务保留待处理的身份、用量和账单。它不会自动取消站外订阅、通知用户或删除其电脑上的本地文件。

## 逐单处理

在受限后台按预计办结时间查单。只将非敏感的回执编号、时间和处理状态写入工单。不要将邮箱、授权码、密钥、原始账单或数据库行贴入工单或日志。

```sql
SELECT request_id, requested_at, due_at
FROM tt_account_deletion_requests
WHERE status='pending'
ORDER BY due_at, request_id;
```

1. 以回执编号在后台读取唯一待办记录，取得其 `user_id`。以该 ID 确认关联范围和已验证的通知渠道。禁止用姓名或邮件前缀匹配。若邮箱未验证或有同址冲突，先核对归属，避免把删除确认发给第三方。
2. 先检查待支付订单、自动续费和退款争议。核实支付服务商停续费结果，等待对账状态一致。仅按已确认的法定义务保留必要的结算记录，记录依据、保留期限和访问权限。不得把冻结账号当作停续费成功。
3. 处理历史 InsForge 身份、第三方授权及同步来源，确认旧凭据、导入任务和待投递镜像事件不能重新导入该账号。对照本案核查 `tt_auth_legacy`、`tt_auth_providers`、邮箱验证记录和旧会话，保留其他同址账号的数据。
4. 小时用量通过 `hourly_usage` 核查。清理时按本案用户 ID 限定 `tokentracker_hourly` 和 `hourly_series` 关联的 `hourly_slots`。最后一条明细清除后，触发器会移除对应的设备与模型映射。核验该账号在 `hourly_series` 中无残留。共享时间字典 `hourly_clock` 无账号标识，保留其他用户依赖的时间键。
   从现行 schema 核对该用户的设备、设备码、额度、技能清单、用量和对话计数、隔离记录、汇总、成就、分享、公开资料、赞和试用信息。使用经过审批的单账号操作逐项清除，检查关联行和派生数据。重新生成相关汇总并清除受控缓存。核对备份保留安排及恢复时重新应用删除的流程。
5. 删除已核实的账号主体，复查其会话、个人数据、旧系统身份及各公开入口。用第二个测试账号验证无串号影响。完成后经获授权渠道通知申请人，说明实际办结时间和必须保留的记录。外部撤销、数据核对或通知尚未完成时，保持待办并升级处理，避免因到达预计时间直接结案。

## 记录办结

在受限后台绑定三个参数，依次为不含个人信息的通知回执编号、申请编号和已核实的账号 ID。只有通知已发出、数据清理和保留义务已核对，才执行下面的单案更新。它仅更新处理记录，不会代为删除任何账号。

```sql
UPDATE tt_account_deletion_requests
SET status='completed', completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    confirmation_ref=?1, user_id=NULL, session_digest=NULL
WHERE request_id=?2 AND user_id=?3 AND status='pending'
RETURNING request_id, status, completed_at;
```

预期返回恰好一行。再按申请编号读取状态，确认 `completed_at` 已写入、账号 ID 和会话摘要均为空。返回零行时先查是否已经处理或绑定值不匹配。若数据库拒绝结案，核对残留数据和自动续费状态，不要跳过检查。数据库无法核实外部服务和通知是否真实完成，需保留相应的受控审计凭据。
