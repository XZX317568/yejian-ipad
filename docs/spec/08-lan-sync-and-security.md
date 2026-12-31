# 局域网同步与安全契约

## 范围

不建云账户。Android 或 iPad 在用户打开同步功能时可以担任临时 host，另一端使用 paired client；两端都运行在前台。同步 host 是独立的 mTLS listener，不复用 Web UI 的普通 HTTP listener。TLS/mTLS、配对和 peer admission 复用已有 <code>app/rust/sync_host</code>，新产品的业务协议在 Rust sync adapter 中实现，不改冻结的旧 Flutter UI/协议。

当前屏幕上的“Wi‑Fi 传书”只让浏览器把归档上传到一台设备。<code>rust-reader/src/sync.rs</code> 是 eframe 入口的旧 ProgressRecord packet，并把 private key 写成 data-root JSON。二者不是移动 Web UI 的完整安全同步实现，旧 JSON key 写法不得复制进新双端。

## 复用的传输基础

现有 transport 的可复用能力：

- TLS 1.3，双方自签 ECDSA P-256 identity；证书 SHA-256 fingerprint pinning，没有中间 CA。
- Host 在握手和每次 request 验证 peer；已 revoke 的连接下一次 request 立即拒绝。
- 一次性 pairing code 默认 5 分钟；5 次错码关闭窗口。用户批准 UI 和 peer 持久化不在 transport crate 内，由移动端实现。
- 当前 active rust-reader 尚未接入 Android Keystore/iPad Keychain。目标实现必须用这两种安全存储；不能写入 SQLite、普通 JSON、日志或分享备份，也不能安全存储失败后继续 host/pair。
- 收到 invite 后 pin host fingerprint；断线按 invite 的地址列表逐一连接，成功地址被记住。地址变化时提示重新扫描/配对刷新地址。
- 默认只允许本地/私有网络；不提供公网上行入口。复用 adapter 要保留 resource limits、body limits 和握手/response timeout。

邀请二维码使用版本化的 <code>yejian-sync://pair</code> URI，包含有序 host 地址、fingerprint、一次性 code、expires_at 与 protocol version。Android/iPad 都必须支持二维码和粘贴链接；需要注册 URI scheme、Android 相机能力和 iPad 相机用途声明。Host 显示 request 的 device name、fingerprint 和来源地址后由用户批准；Joiner 确认 QR 所指向的 host fingerprint，完成两边身份确认后才保存 peer trust。具体字段见 [13-sync-wire-schema.md](13-sync-wire-schema.md)。

## 要同步的数据

自动同步白名单、设备本地数据和密钥分类以 [12-data-classification-and-migration-matrix.md](12-data-classification-and-migration-matrix.md) 为准。源站目录、源脚本包、登录 Cookie、API key、代理密码、本地目录路径、设备身份不自动共享。

漫画原图/压缩包不跟普通状态同步；用户在另一设备打开缺媒体条目后可发起按需获取。两端有不同 source install 时，不因缺失源安装而删除作品记录；给出不可用来源说明。

## Wire contract v2

完整协议已经冻结在 [13-sync-wire-schema.md](13-sync-wire-schema.md)。Transport 只负责 mTLS、pairing、peer revoke、local-network 限制、body limit 和 timeout；业务层负责 DTO、游标、冲突和迁移。

旧 payload/未知高版本必须在写库前拒绝。响应要返回逐条 accepted/rejected、可应用 remote changes、游标推进、冲突及错误集合；重复 change_id 幂等。

## 离线冲突和删除

- 每条 record 有 host sequence/revision、origin device 和 last common base revision；禁止只靠 wall clock 判胜。
- base_revision 等于当前 revision 时可接受并推进 host revision；相同 payload/hash 的重复写可幂等确认。
- 同一 base 上出现不同 progress/bookmark/note/preference/follow 编辑，生成持久化 Conflict，保留本地和远端两份；两端均展示待处理状态，绝不采用最后到达覆盖。
- 用户选本地、远端或编辑合并值后，以当前 revision 为 base 生成新 change，并标记已解决 conflict id。
- 删除是带 revision 的 tombstone。删除与离线更新冲突时两份都保留并要求用户处理；缺少对象不能推断为删除。
- 原始归档缺失只阻止该漫画打开，不删除该漫画的 metadata/progress。

## 按需媒体传输

媒体 manifest、chunk 和 commit 使用 [13-sync-wire-schema.md](13-sync-wire-schema.md) 的独立 mTLS POST path，不开放第二个免认证 URL。每块原始数据上限 4 MiB，采用偏移与总长断点续取。完成后校验 archive content hash，写临时文件并原子导入。取消或坏 hash 不改变已有归档。

## 故障反馈

配对码过期、指纹不符、peer revoked、host 离线、body 超限、协议不兼容、媒体分块失败、hash 不符、存储不足和未决冲突都有独立可读状态及恢复动作。token/private key 不能出现在普通 toast 或日志。

