# 存储、迁移与备份

完整的容器、同步白名单和迁移顺序见 [12-data-classification-and-migration-matrix.md](12-data-classification-and-migration-matrix.md)。

## 当前本地数据

| 客户端 | 当前 data root | 当前安装身份 |
|---|---|---|
| Android | Activity 提供的 app-private <code>filesDir/server</code>；Web UI 资源位于 <code>noBackupFilesDir/web-ui</code> | <code>app.yejian.reader.mobile</code> |
| iPad | Application Support/<code>Yejian</code>；归档导入先经过 <code>inbox</code> | <code>app.yejian.reader.rust</code> |
| 旧 Flutter <code>app/</code> | Android private storage；Apple/desktop 位于其自有 Yejian 目录 | <code>app.yejian.reader</code> |

Active <code>reader-core</code> SQLite 的当前 <code>PRAGMA user_version</code> 为 4。补充状态数据库独立使用 user_version=2（v1 来源关系，v2 新增与章节进度同事务写入的本机画面特征）；首次启动在事务中添加 online_editions 关联表，保留每个来源自己的 online_works 和章节状态，默认不输出版本关系；启用阅读备份后写入单独的版本化附件。书籍 ID 与内容哈希相关；归档/封面路径相对当前 data root。升级不可在数据库事务外丢弃旧字段或真实归档。

## 已有备份格式和真实限制

| 格式 | 内容 | 当前 Rust restore 状态 |
|---|---|---|
| 页间 native ZIP v1 | <code>manifest.json</code>、归档、封面、settings、chapter links | 已支持；校验格式版本、hash 和单条导入结果 |
| <code>app/</code> Mangayomi JSON v1/v2 / ZIP 内 <code>*.backup.db</code> 或 <code>*.json</code> | 作品/章节/历史/设置/源/追踪等记录；压缩包本身不一定包含漫画归档 | 只支持未加密 JSON/ZIP 的有限迁移；原始 JSON 可保存在 legacy 表中 |
| 加密的 <code>app/</code> backup | 由旧 App 的 ZipFileEncoder 以用户密码写入；JSON 含 format version 2 | 当前 Rust legacy restore 报加密 ZIP 不支持 |
| Aidoku .aib、Mihon / Komikku .tachibk、.proto.gz | 外部迁入格式 | 走迁入书架，不走页间 ZIP restore；旧 Isar DB 仍不支持 |

旧 app 的不同 applicationId 和沙箱意味着“读取另一个 App 的 SQLite”不是兼容入口。迁移输入是用户导出的备份文件。旧 app 原生备份里的 archivePath 常是源设备路径，换设备后不能凭路径当作媒体已存在。

## 新分支迁移目标

1. 保留 Android/iPad 现有 applicationId 和 data root，走版本化、可恢复的就地迁移。
2. 导入开始前只读识别格式并预览：记录总数、可迁内容、同内容重复、缺失媒体、损坏项、需要密码和不支持项。
3. 新结构迁移在临时库/事务中完成。所有必需记录校验成功并同步目录后才切换；失败则保留旧库并返回可恢复原因。
4. 兼容 native 页间 v1 和 <code>app/</code> 的未加密/加密 Mangayomi backup（由用户输入密码解密；不得记录或信任备份内的 <code>backupEncryptionPassword</code>）。只迁移漫画产品相关数据，不把 anime/novel records 误当漫画。
5. 文件 hash 用于重复归并；标题/作者只作显示信息，不得作为唯一身份。冲突和缺少媒体保留成待处理记录，不能静默跳过后报告完整成功。
6. 备份和 restore 不删除来源文件、旧备份或旧数据库。坏条目单独失败，其他成功项有完整明细。
7. 设备本机路径、访问令牌、Cookie、API key、代理密码、设备私钥、LAN peer keys 不随普通书库备份或默认 sync payload 外发。

## 迁移结果模型

| 字段 | 用途 |
|---|---|
| <code>source_format</code>、<code>source_version</code> | 可追溯导入器 |
| <code>imported</code>、<code>updated</code>、<code>already_present</code> | 分离新建与已有数据 |
| <code>needs_media</code> | 元数据已迁入但本机无归档 |
| <code>conflicts</code>、<code>skipped</code>、<code>failures</code> | 显示未完成项及原因 |
| <code>source_preserved</code>、<code>recovery_path</code> | 标记原备份和回退入口 |
| <code>complete</code> | 仅所有必须项都处理完成时为 true |

跨设备的原始媒体按 <code>08-lan-sync-and-security.md</code> 分块按需取回；收全并校验后再原子入库，下载未完成的 .part 文件不能被 reader 当作可读漫画。


## 1.7 · 可携带阅读记录
- 在现有 native ZIP v1 内可选携带独立版本的 folio/reading-v1.json，保持老包可读、v1 读者可忽略。只含用户选择的阅读数据，用明确字段白名单，不打包数据库、脚本、凭据、网络配置、私密项或临时图像。先预览再确认，非法扩展在任何恢复写入前拒绝。
- 恢复时只合并缺失的在线作品、版本关系、追更、章节状态和已配对的画面特征；已有身份不覆盖，冲突显式计数。保留来源键及原进度，未安装来源不得宣称可阅读。恢复不执行扩展、不触网。重复恢复不得倒退已有进度。核心 archive 仍使用原生恢复路径和逐本结果；扩展状态使用单独事务。
- 正式换源迁移必须在同一事务确认目标追更和章节写入；目标已读进度与用户明确未读不被自动覆盖，无法确认的半读画面必须重新确认。不得因部分失败、未匹配或失败的追更写入撤销原来源。


## 1.8 · 从 Aidoku 与 Mihon 迁入
- 只在「迁入书架」中接入。保持旧版页间 ZIP 的恢复入口独立；不改旧应用沙箱、不执行来源包或导入账号配置。通过现有预览票据与预演确认后才合并，重复导入幂等。
- Aidoku .aib：以官方 BackupManager 的二进制属性列表及旧版 JSON 为准；严格按 (sourceId, mangaId, chapterId) 关联，在状态能确认时保留收藏、分类、历史、半读、完成、卷号与小数话。保持源标识大小写，无法安全识别或越界时拒绝而非猜测。来源设置、跟踪、下载、源仓库列表不随同迁入。
- Mihon 原始 .tachibk / .proto.gz 使用现有 Komikku 解析路径。两者重叠的线格式不宣称能区分应用；沿用 Komikku 内部身份与已有绑定，界面标示 Mihon / Komikku。64 位源 ID 不经 JS 浮点数。仅说明实际可识别的作品、章节、书签、历史、分类；不搬运 JWT、扩展或下载。
- 未接入的来源必须可见。Aidoku 源标识必须与安装的 aidoku:<id> 精确相符，不能仅凭显示名自动选源；Mihon 仍通过用户自备 Suwayomi，不执行 APK。原始备份保留；不将合成格式夹具视为实机导出验证。


### 1.7 证伪后的补充门禁
- 确认私密状态后，私密书键和版本组必须按书库保留，不能依赖随机端口的 localStorage。备份强制并入本机私密排除项；启动核对失败不得绕过，清单未核实的旧库在备份前须明确核对。解锁态仍只在内存，继续使用已有 PIN 校验流程，不导出校验信息。
- 换源预览及实际写入都要排除卷号冲突。首图已存在页内进度或画面特征也视为半读；索引转用户页码仅加一次。

- 多包合并：Aidoku 合法标识按原字串区分，不整理末尾斜杠和查询参数顺序。不同章节键不因卷话号相同而合并；历史先到、元数据后到时按同一来源、作品、章节键补全。存在互斥元数据的同一键拒绝静默写入。


## 1.9 · 本地章节别名
- 在 reader-core 内独立增量存储多对一的下载关联，保留 chapter_links 和 link_chapter 的既有含义。每一来源/作品/章节三元组只能归属一本可见原卷。旧队列中完成、有相同 book_id 且页数与可见归档一致的下载可幂等补录。不得按书名补录。
- 页间 ZIP v1 增加可选 chapter_aliases 字段，和 links 一样受隐私可见性、凭据及媒体有效性约束。旧包无此字段仍按旧路径还原。恢复冲突应保留本地并报告，不能因新附件执行外部请求。
