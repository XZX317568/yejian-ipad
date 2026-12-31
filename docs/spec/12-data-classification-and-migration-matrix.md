# 数据分类与迁移矩阵

## 数据容器

新分支把数据分为四类容器。迁移和备份不能只检查 <code>library.sqlite3</code>。

| 容器 | 当前文件/来源 | 版本策略 | 备份/迁移 |
|---|---|---|---|
| 核心书库 | <code>library.sqlite3</code> | SQLite <code>user_version</code>，当前为 4 | 必须迁移；归档 hash、书籍元数据、chapter links 同步检查 |
| 阅读器扩展状态 | 阅读器扩展状态数据库 | 新增 <code>user_version</code>；当前未版本化，视为 v0 | 必须迁移；迁移前先快照 |
| 翻译状态 | <code>translations.sqlite3</code> | 由 translator schema migration 管理；补充显式版本记录 | 默认本机保留；备份可选择性包含，LAN v1 不自动同步 |
| 书源状态 | <code>unified-sources.json</code>、<code>sources/</code>、Cookie/代理配置 | JSON <code>state_version</code>，未知高版本拒绝写回 | 默认本机保留；不跨端复制凭据和源脚本安装包 |

WAL/SHM 文件必须在应用停止写入后随 SQLite 快照处理；不能只复制主 <code>.sqlite3</code> 文件。

## 同步白名单

| 数据 | LAN v1 | 冲突键/规则 | 备注 |
|---|---|---|---|
| 书籍元数据和 chapter link | 同步 | <code>book_id</code> / <code>(source_id,manga_id,chapter_id)</code> | 无媒体时建立 <code>needs_media</code> 状态 |
| 阅读进度 | 同步 | <code>book_id</code> | 同一 base revision 的分叉保留 Conflict |
| <code>BookExtra</code> 的收藏、完成、明确未读 | 同步 | <code>book_id</code> | <code>deleted_at</code> 用 tombstone，不物理删除 |
| 书签/摘录 | 同步 | <code>bookmark_id</code> | 新增按 ID 合并，修改/删除走 revision |
| chapter read states | 同步 | <code>(work_key,chapter_key)</code> | 保留 completed 与 explicitly_unread 的区别 |
| follows / 追更记录 | 同步 | <code>work_key</code> | 源缺失时保留记录并显示不可用来源 |
| reading preference layers | 同步 | <code>(scope,scope_id,field)</code> | 只同步用户阅读偏好字段 |
| 允许共享的书库设置 | 同步 | <code>setting_key</code> | 使用显式白名单，不能同步整张 <code>kv_store</code> |
| 下载队列和临时任务 | 不同步 | 设备本地 | 避免两端重复下载、路径和任务状态互相覆盖 |
| <code>translations.sqlite3</code> 的页缓存 | 不同步 | 设备本地 | 体积大、含 provider/model 上下文 |
| 术语表、人工译文和角色画像 | v1 不同步 | 设备本地 | 后续单独决定，不能被普通“偏好同步”隐式带出 |
| source repository、JS/AIX 安装包、Cookie、UA、代理配置 | 不同步 | 设备本地 | 作品记录可以指向缺失源 |
| tracker access token | 不同步 | 设备本地 | mapping 是否同步另列产品决定 |
| 设备 identity、peer fingerprint、pairing secret | 不同步 | 设备本地安全存储 | 永不进入备份 JSON 或普通日志 |

设备专属设置的默认白名单是：屏幕常亮、系统主题、下载并发、Wi-Fi 限制、文件目录、代理和语言环境全部留在本机。阅读预设和作品级阅读设置属于用户数据，可以同步。

## 迁移顺序

1. 停止写入并记录当前应用版本、四个数据容器版本和 WAL 状态。
2. 在同一 data root 建立只读快照；快照失败就停止，不改任何原库。
3. 迁移 <code>library.sqlite3</code>，再迁移阅读器扩展状态数据库，最后迁移翻译和源状态。
4. 每个容器使用独立 transaction 和目标版本 marker；任一容器失败时保留旧容器、临时容器和失败报告。
5. 检查跨容器引用：书籍、chapter link、BookExtra、bookmark、chapter state 和 follow 的 parent 必须存在或明确标为 <code>needs_media</code>/<code>orphaned</code>。
6. 所有检查通过后原子切换目标文件；旧文件在用户确认清理前保留。

迁移报告必须包含容器级状态、输入/输出版本、变更数量、缺失媒体、冲突、失败原因和恢复路径。<code>complete=true</code> 只有所有必须容器都切换成功时成立。
