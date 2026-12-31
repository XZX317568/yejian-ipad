# LAN Sync Wire Schema v1

## 传输拓扑

移动端普通 Web UI 服务和同步 host 是两个 listener：

- Web UI/API：现有 HTTP listener，使用 x-yejian-token/Cookie，只绑定回环或显式开发 LAN 模式。
- Sync host：独立 TLS 1.3 mutual-TLS listener，只绑定用户主动开启的本地网络地址，使用 peer certificate fingerprint，不接受 Web session token。

RunningServer 持有两个 listener 的生命周期；停止应用、进入不能继续运行网络服务的后台状态或用户关闭同步时，sync host 停止接受新连接。现有 app/rust/sync_host 的 /pair 和 /api/sync/v1 路径可复用，但新 payload 必须带本页定义的 format_version = 2，不能把旧 Flutter SyncEngine 的 payload 当作同一协议。

## Pairing invite

URI 使用：

yejian-sync://pair?u=<url>&f=<fingerprint>&c=<code>&p=2&e=<expires_at>

- u：一个或多个 https://host:port 地址，按优先级排列；只允许无 path/query/userinfo 的地址。
- f：host 证书 DER 的 SHA-256 大写十六进制指纹。
- c：一次性 pairing code；由不易混淆字符组成，5 次错误后关闭窗口，默认 5 分钟过期。
- p=2：业务协议版本。
- e：Unix milliseconds 过期时间；客户端必须在连接前检查。

必须支持二维码和粘贴链接两条入口。Android 注册该 URI scheme 并使用 Keystore-backed storage；iPad 注册该 URI scheme、声明相机权限并使用 Keychain。没有安全存储时，设备不能 host/pair，禁止把 PEM 写回普通文件。

Host 在 pairing request 中看到设备名、设备指纹和来源地址；用户批准后才把 peer 写入安全存储。Joiner 在批准成功前不保存 host peer trust。拒绝、超时和撤销都返回可恢复状态。

## Sync request

同步仍使用 mTLS listener 上的 POST /api/sync/v1。body 是：

~~~json
{
  "format_version": 2,
  "device_id": "stable-device-id",
  "cursor": "opaque-host-sequence",
  "changes": [
    {
      "change_id": "stable-id",
      "entity": "reading_progress",
      "entity_key": "book:sha256",
      "base_revision": 40,
      "operation": "upsert",
      "value": {},
      "deleted": false
    }
  ]
}
~~~

字段规则：

- device_id 是本机稳定随机 ID，与证书 fingerprint 分开；重置 identity 会生成新 device_id。
- change_id 在本机持久化，重试必须保持不变。
- entity_key 使用 [12-data-classification-and-migration-matrix.md](12-data-classification-and-migration-matrix.md) 的稳定键，不能用文件路径或显示标题。
- base_revision 是客户端最后观察到该记录的 host revision；没有观察过时为 null。
- deleted=true 时 value 为空，表示 tombstone。
- 同一 request 的 changes 按依赖顺序发送：书籍/chapter link → extra state → bookmark/follow。

## Sync response

~~~json
{
  "format_version": 2,
  "accepted_change_ids": ["stable-id"],
  "rejected_changes": [],
  "remote_changes": [],
  "conflicts": [],
  "next_cursor": "opaque-host-sequence",
  "has_more": false
}
~~~

- Host 对每个 accepted change 分配单调递增 revision。
- next_cursor 只表示本响应中的 remote changes 已持久化到本机，或已经形成用户可见 Conflict；应用可以推进 cursor。
- Conflict 不静默覆盖，也不阻塞后续无关记录同步。Conflict 自己有稳定 conflict_id，直到用户解决前一直保留。
- rejected_changes 必须包含 change_id、错误码和可读原因；被拒绝的 change 不推进本机 uploaded watermark。
- has_more=true 时客户端用同一个 cursor 继续请求，直到 false；不能用“响应为空”猜测完成。

## Conflict model

同一 entity_key 在同一 base_revision 上出现不同值时，host 写入：

- conflict_id
- entity/entity_key
- local change
- remote change
- base revision
- created_at
- status：open / resolved

解决动作只能是 keep_local、keep_remote 或提交一个用户编辑后的新 value。解决会生成新 change，base_revision 使用当前 host revision，并将旧 conflict 标记为 resolved。删除与更新并发时也生成 Conflict，不能直接把删除当胜者。

## Error codes

| HTTP | code | 处理 |
|---:|---|---|
| 200 | ok | 逐条结果在 JSON 中 |
| 400 | invalid_payload | 不写入任何 change |
| 401 | invalid_pairing_code | pairing code 错误 |
| 403 | peer_not_allowed | 未配对或已撤销 |
| 413 | body_too_large | 缩小 batch 后重试 |
| 426 | unsupported_protocol | 停止同步并提示升级 |
| 503 | host_unavailable | 保留本地队列，稍后重试 |
| 507 | storage_full | 不推进 watermark，先处理空间 |

## Media RPC

媒体不用 JSON base64 混入状态同步。使用同一 mTLS listener 的独立 POST path：

- POST /media/manifest：返回 archive content hash、大小、分块数和每块 hash；
- POST /media/chunk：携带 book hash、offset、length、chunk hash，单块原始数据上限 4 MiB；
- POST /media/commit：验证完整 hash 后原子导入。

未完成下载保存在 .part，取消、断线、hash 错误或空间不足都不能改变现有归档。媒体请求不推进状态同步 cursor。
