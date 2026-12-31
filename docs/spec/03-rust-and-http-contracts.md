# Rust 与 HTTP/SSE 契约

## 现有入口

- Android 和 iPad 启动同一个 <code>yejian-server</code> 静态库；当前 C ABI 为 <code>yejian_v6_start_server</code>、<code>yejian_v6_stop_server</code>、<code>yejian_v6_free_string</code>。版本后缀属于现存符号名，不能凭 Web UI 版本号改掉。
- CLI 默认只监听回环；启动时产生 32 字节随机 token。主页面带 token 首次建立会话 Cookie；API、图片流和 SSE 继承会话鉴权。
- Android/iPad 的原生壳对外只提供文件、分享、验证页、触感、状态栏/屏幕常亮与图标等必要系统操作。
- 现存 route 由 <code>rust-reader/crates/yejian-server/src/routes</code> 管理。主要组为书库、阅读、书源、下载、翻译、系统和备份。

## 主要 REST 路由组

| 路由组 | 现有用途 |
|---|---|
| <code>/api/health</code>、<code>/api/events</code> | 服务就绪与 SSE 状态 |
| <code>/api/library/*</code>、<code>/api/reader/*</code> | 书库、分页图片、精确进度、预设、书签 |
| <code>/api/sources/*</code> | 源仓库、安装、浏览、筛选、全源搜索、章节、图片、跨源迁移 |
| <code>/api/downloads/*</code>、<code>/api/storage/*</code> | 下载队列、空间明细及缓存处理 |
| <code>/api/translate/*</code> | Provider 配置、页翻译、缓存、术语表和统计 |
| <code>/api/backup/*</code> | 原生备份预览、导出与恢复 |
| <code>/api/system/transfer-info</code>、<code>/transfer</code> | 为局域网浏览器生成一次性有 session token 的漫画上传入口 |

每个 route 的 body、响应、状态码和错误语义必须以当前 handler/test 为准。<code>rust-reader/API_CONTRACT.md</code> 是旧 v6 契约快照，不可直接复制成当前分支事实。

## 新增的局域网同步契约

普通 Web UI 只处理本机的进度选择，设备间交换始终使用独立的 mTLS listener。完整的 JSON、状态机和错误码见 [13-sync-wire-schema.md](13-sync-wire-schema.md)。

### 本地原卷进度子集 · Tide

- GET /api/reader/:book_id/pages 返回 last_read_at。本地阅读器按库内位置开书时，首次被动保存携带 passive_open=true 和 opened_at（开书时读到的 last_read_at，可为 null）。PUT /api/reader/:book_id/progress 只在页码、页内位置和上次阅读时间均未变化时更新阅读时间，位置已变则 recorded=false、position_changed=true，不更新已读状态。主动翻页、显式完成和未带新字段的原调用继续使用原有保存语义。
- GET /api/library 只对可见、准许接力且有分歧的原卷附 position_choice。POST /api/reader/:book_id/position-choice 提交 conflict_id、十进制字符串 revision、两侧原位置和 pick（keep_local / keep_remote / edit）；edit 另带 edited。位置为零起页码 page 和 0–1 的 page_fraction。任一比较依据已变则 409，须重读；waiting=true 表示另一端尚未确认。普通 HTTP 不接受设备间数据包或配对材料。
- 进度子集仅在双方明确选中的独立本地归档间运行。每次携带 request_id 和至多 32 个 book_id，返回该批可用项目的完整投影，单向最多 64 KiB。变更 ID 持久化到收到结果为止；重试可取回原处理版本和冲突编号，并与最新版本分别核对。相同版本不允许更改冲突；冲突消失必须有更新版本和对应解决编号。过期选择不能抹掉尚未送达的新阅读位置。不完整批次不确认游标。此子集没有实现全库分页、多实体或媒体 RPC。
- 配对在原生持有者和 Rust 之间交接，不经普通 Web 页面。邀请遵循 13；/pair 的设备名字段承载有界的版本、稳定设备 ID 和显示名。加入方核对主机指纹，主机核对加入端名称、来源地址和指纹；批准只产生内存配对结果，不等于持久化或启动共享。安全存储、前台生命周期与书目授权由原生持有者负责。

| 概念接口 | 责任 |
|---|---|
| 设备身份和 pairing invite | 返回地址集合、被 pin 的 host 指纹、短期一次性代码、协议版本和过期时间；批准后将 peer 指纹持久化 |
| 同步交换 | 通过独立 Rust mTLS listener 收发版本化 JSON changes、游标、tombstones 和未决冲突 |
| 冲突解决 | 用户选择/合并本地与远端内容后，写入新的 canonical revision，再分发给 peer |
| 媒体按需传输 | 按书籍 content hash 请求有界分块；临时落盘、校验完整哈希、成功后原子导入 |
| revoke/status | 查询已配对设备、最近同步状态、未解决冲突，并可立刻拒绝已撤销指纹 |

现有 transport crate 只提供 TLS、pairing、peer admission 和 request body 限制；它不负责移动端密钥存储、用户批准 UI 或业务冲突。新移动壳必须通过 Android Keystore/iPad Keychain 保存 identity 和 peer trust，失败时禁止回退到普通文件。旧进度同步包必须因版本不兼容而明确失败，不得按不完整字段静默导入。

## 必须写进 API 的通用语义

- 数据库写事务成功后才返回已应用结果；局部记录失败必须给出逐条失败或事务级错误。
- 每个操作要说明幂等键、超时、最大 body/分块大小、重试是否安全及不支持版本的响应。
- 同步冲突是可见状态，不是 HTTP 成功后悄悄覆盖。响应同时给游标和完整性状态，只有无遗漏的一轮完成才能提交同步 watermark。
- 任何 token、API key、Cookie、私有 IP 或漫画内容都不能写入普通错误 toast、公开日志或审计截图。


## 页间跨源预览入口（2026-12-29）

- POST /api/sources/search/global 可选 independent=true；仅接受一个已启用 source_ids 成员。各源不会争夺旧全局搜索的代次；客户端最多同时发出四个请求，展示成功数与失败数。
- POST /api/online/works/editions 以 origin、active、candidates 声明同作品版本（source_id、source_name、manga_key、title），confirmed 只在读图确认后为真。不同已有组冲突返回 409；无痕模式不保存。只存元数据，不存页面、请求头或凭据。
- GET /api/online/works 和 /state 可选 editions=1：书架按 stable_key 投影，优先最新实际进度；状态仍逐版本读取，links 记录备选和全组收藏状态。DELETE 加 editions=1 且 keep_history=1 时全组取消收藏，进度仍各自保留。未带此选项保留原调用语义。

- POST /api/library/updates/retry 只接收 JSON { "work_key": "来源::作品" }，使用既有本机鉴权、请求体、源超时和并发约束。只检查当前可见且匹配的来源版本；空键或格式错误为 400，未知、已隐藏或检查中撤销为 404，不退化为全量扫描。返回本机完整可见 groups，旧 /updates/check 仍作全量检查；同一目录重试不重复新增章节，原来源失败不查同名候选。

- 1.10：GET /api/sources/:id/filters 保留 filters 旧投影，Aidoku、Suwayomi 可另带 controls 和 hides_while_searching。controls 的位置与名称分开，选项提交内部值；POST /browse 原 filters 数组契约继续使用（Aidoku FilterValue 或 Suwayomi FilterChangeInput），JS 保留对象语义。POST /suwayomi/servers（位于 /api/sources 下）sync=true 时以 synced_count 为数字表示实际同步，null 表示仅保存。POST /suwayomi/servers/:id/sync 支持原地重试。

### 1.11 · 带上下文的图片

GET /api/sources/:id/pages 对需要原生处理的 Aidoku URL 页返回本机临时引用（yejian-page: 前缀），仍使用 pages[].url；按原样传给 proxy-image、翻译和下载。引用在本进程内按引擎实例和页表分别隔离，容量受限。来源不符、淘汰、重启、卸载或重装后必须拒绝旧引用，重新打开章节获取新页表。禁止将上下文、请求头、正文请求体塞入链接、备份、历史或错误响应；临时图片禁止 HTTP 缓存及条件请求提前命中。

### 1.12 · Suwayomi 只读书架

- GET /api/sources/suwayomi/servers/:id/library 可选 q、after、first，按服务器收藏、标题和递增漫画 ID 分页。游标由上游返回，单次最多 48 条。只用 GraphQL 读取；缺少能力时明确提示，禁止退化成整站热门或下载所有来源再猜。响应只传目录所需的漫画投影、原始来源标识、未读数和有效接续候选，不返回原始请求、登录字段、上游错误体或服务器本地路径。临时失联可重试；缺源条目保留但不能静默改读同名版本。

- 1.12 复验：已有阅读数据、书架会话或已退役的 Suwayomi 编号不可用于另一服务器，返回 409 suwayomi_identity_conflict，不提交新配置、不继承凭据。旧式不带本机阅读身份的空连接仍支持修改。通过本机来源清单确认可用性，不对普通 /browse 添加迁移预览凭据要求。

### 1.14 · 作品译组

GET /api/online/works/state 携带 source_id 与 manga_key 时返回 reading_group（null 表示全部，或 name 和 chapter_keys）。PUT /api/online/works/reading-group 使用同一组身份与 reading_group，覆盖本机偏好，不改历史。无痕返回 persisted=false；非法或重复键返回 400。只在已选译组内用精确章节键续读，完整目录仍用于进度写入。

仅在非无痕状态，成功读取来源目录后可校正既有译组的离线键：新增明确属于该组的键，排除已改属其他组或有歧义的键，保留本次目录缺席的旧下载键。校正不能覆盖在途切组或清空偏好。手动打开组外下载或指定的服务器章节时只读这话；换源只看目标来源的选择。

### 1.15 · 追更中的译组

GET /api/library/updates 和检查、重试返回的每个作品可携带 reading_group，含 name、total、unread_count、latest_chapter、latest_chapter_key、updated_at、checked。顶层字段沿用全目录契约，不改收藏和迁入书架。完整检查才可更新该组快照，未检查时按选组键与已知目录交集计算，不将离线键缓存当成追更发布记录。

### 1.16 · 单页超时

临时正文代理仍返回原来的状态码和错误码。连接超时、等待超时、响应中断或连接失败时，响应可带固定枚举 Server-Timing 指标 yejian-image，不含网址、请求头和请求体。阅读器只认本机、当前页的已知枚举，不另发诊断请求。明确超时后由读者决定重试或查看网络偏好，无法取得诊断时保留普通断图恢复。偏好页只在点按后打开。

### 1.19 · 来源阅读偏好

GET /api/sources/:id/reading-options 仅对已安装的 Aidoku 来源返回 source_id、version、revision 与 fields。PUT 以相同版本、修订号及完整 values 对象提交；空对象恢复默认。拒绝未知键、非法类型、非枚举值与空语言集合。提交前复查版本、修订号；冲突返回 409，数据不合法返回 400。读写均遵循原有本机认证。

### 单源详情身份

Suwayomi 的 GraphQL 和旧 REST 详情都须与请求的作品键相符。有明确来源号或章节所属作品号时一并核对。GET /api/sources/:id/manga 在身份冲突时返回 502 manga_identity_mismatch，不把其他作品的元数据交给客户端。该错误与普通详情暂不可用分开处理；后者仍允许使用原摘要。

### 正文图与封面

GET /api/sources/proxy-image 接受可选的 page_image=1，仅供 Mihon 阅读页图使用。未标记的旧调用继续按普通图片处理，即使封面恰好使用标准页地址。标记不替代服务端对协议、主机、有效端口、部署前缀和路径的核对。正文超时可通过既有 yejian-image 计时标记提示手动重试，不从错误文本提取或回传地址。
