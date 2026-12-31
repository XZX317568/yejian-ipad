# 同一后端的三话阅读回归

从第 1 话读到第 2 话上、下篇，退出后找回下篇和上篇的位置，再手动标未读回到首页。分页与条漫通过一条 `--direction both` 命令顺序运行，共用一个真实 Rust 进程和一个新建合成库。

## 用现成 Rust 产物复跑

在本次隔离工作树根目录运行，使用本地现有 Node 24 和已编译、与所选源码匹配的 `yejian-desktop`。脚本不构建、不安装、不打开浏览器、不连接书源。

```powershell
# 只指定已核对的现有二进制，不把机器临时路径写进脚本。
$backendExe = '你的现有 yejian-desktop.exe 绝对路径'
New-Item -ItemType Directory -Path .scratch -Force | Out-Null
node rust-reader/scripts/chapter-resume/run-sequence.mjs --backend-exe $backendExe --root . --direction both > .scratch/sequence-anchors.log 2>&1
$LASTEXITCODE
node rust-reader/scripts/chapter-resume/run-sequence.mjs --backend-exe $backendExe --root . --direction both --no-anchors > .scratch/sequence-no-anchors.log 2>&1
$LASTEXITCODE
```

两条命令各自创建一个空合成目录，保存在**脚本所属仓库**的 `.scratch/chapter-sequence/synthetic-*`。每条命令内部两方向共用该目录，不清库、不清读数。退出保留目录和原始日志，只释放自己启动的进程。已有普通库和已运行的服务不属于测试入口。

启动参数固定为 `--no-open --port 0 --ui-dir <所选 root 的 UI> --data-dir <新合成目录>`，不使用 `--lan`、`--seed-demo` 或命令行令牌。随机凭证从进程输出读入内存，再通过子进程环境传递；启动原文、令牌和认证头不写日志。`ready` 行记录无凭证的回环地址和 PID，`released` 行记录本单资源释放。

### 原 CLI 保持可用

- `--direction ltr` / `--direction webtoon`：只运行该方向的 7 个检查点。
- `--root <仓根>`：只读加载该产品树的 Rust SQL 与 Web UI；默认脚本所属仓根。
- `--no-anchors`：不向存储提交锚点，仍检查相同位置、手动未读和旧话迟到解码。
- `reader-sequence.mjs --backend <origin>`：真实 HTTP 模式，由 `run-sequence.mjs` 使用同一参数调用。拒绝直接接入普通后端、非 IPv4 回环、URL 凭证、重定向和非本单父进程；不要手工设置其内部环境变量。
- 不给 `--backend`：纯内存 Node-SQL 合成模式，用于定向测试，不替代 Rust 联调。
- `--expect-gap`、未知参数、缺值、重复参数、非法方向或任何严格断言失败均返回非零；不会把有锚点失败退化为无锚点成功。

## 身份隔离修复了什么

原严格脚本两方向都使用 `S::M`：分页已存的锚点会在条漫首次切章时读入，因此有锚点 `both` 可能读入 4 次，而单方向只有 2 次。

新入口在 `sequence-options.mjs` 按方向生成 `S::M-ltr` 和 `S::M-webtoon`。同一方向的打开、页表请求、进度 PUT、状态 GET、逐话恢复和手动未读 PATCH 均使用该方向的同一个身份；章节键仍是 `one`、`two-upper`、`two-lower`。不替换生产阅读器或生产存储。

每个方向开始断言自己的作品和章节状态为空，已有状态直接失败，不删除。第二方向开始和结束分别 GET 第一方向，逐字段断言其在线状态未变；日志保留 `http` 请求身份、`identity`、`online-state` 与 `mode-isolation`。这同时证明同一实例里的两本作品并存，而不是通过重启或清库隔离。

## 检查点与失败信号

两方向各 7 个位置检查点（页索引从 0 计）：

1. 第 1 话第 0 页。
2. 第 1 话第 4 页。
3. 上篇第 2 页：分页比例 0，条漫比例 0.375。
4. 下篇第 2 页：分页比例 0，条漫比例 0.625。
5. 退出重开下篇，保持第 2 页及原比例。
6. 返回上篇，保持第 2 页及原比例。
7. 上篇手动未读后第 0 页，恢复结果严格等于 `{page:0,count:0,fraction:0}`。

原有完整页表、锚点内容、分篇不同锚点、旧会话销毁、迟到旧话解码不增写等断言保留。有锚点组每方向严格 2 次真实状态锚点读入，依次下篇、上篇，锚点内容、页索引 2 和各 5 个 URL 全量匹配；无锚点组严格 0 次。每方向最后仍有手动未读检查，不借其他任务的末页检查点。

成功日志包含 `summary.checkpoints:14`、空 `misses`、两个身份、`backend:"real-Rust-owned-loopback"`、`sequence-exit.code:0` 和 `released`。HTTP 非成功、异步保存失败、状态串扰或任何断言失败都会使命令非零退出；不能只看 `summary`。

## 定向测试

```powershell
node --test rust-reader/scripts/chapter-resume/sequence.test.mjs
Get-ChildItem rust-reader/scripts/chapter-resume/*.mjs | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { throw '语法检查失败' } }
```

定向测试覆盖 CLI、身份与 URL、同一个 SQLite 模型内的状态独立、普通后端拒绝、有/无锚点各 14 个严格检查点和两种单方向入口。只读抽取已有 `reader-progress.test.mjs` **第一条测试之前**的共享 VM/DOM helper，重写其相对导入以加载所选产品树；不导入或执行旧测试用例。真实依赖含 `reader-webtoon-restore.js`。

这些位置与像素来自合成 DOM/画布，Rust 联调证明 HTTP 保存和查询。视觉、真实解码几何、Android/iPad 原生以及最终独立证伪由各自验收负责；此入口不签视觉，不处理短末页任务。
