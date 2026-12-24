# Android 双备份迁入独立复核 · 2026-12-13

**结论：APK 网页与当前源码服务联测通过。** 三轮独立 Chrome 均成功，未发现阻断问题。Android 原生选档、WebView 与内嵌 ARM64 服务只做静态核验，未运行手机或模拟器。

- 分支 `work/source-quality-v8`，起测 HEAD `0aa1c8b`，包含工作树未提交代码。
- 交付物 `Delivery/Yejian-Android-1.0-arm64.apk`，80,049,545 字节。前后 SHA-256 均为 `929f48c8aaef056ff63696b95873a3ef9ae8e331ae64178af70a13535fbb1241`。
- `unzip -tq` 通过。解出 `assets/web-ui/` 共 52 个文件，`diff -qr` 比对 `rust-reader/web-ui/` 仅差构建排除的 `tests/`。包含迁入模块、样式与两份内置来源。`classes.dex` 可检出 `onShowFileChooser`、`OPEN_DOCUMENT`、`ALLOW_MULTIPLE`、`getClipData`、`setCookie`。`lib/arm64-v8a/libyejian_android.so` 可检出 `Komikku`、`VeneraNext`、`joined-shelf.sqlite3`。未做签名验证。

## 实测证据

在 `rust-reader/` 运行 `cargo build --offline --locked -j 1 -p yejian-server --bin yejian-desktop`，仅作为隔离的回环测试服务。`node --no-warnings .scratch/qa-android/drive.mjs` 退出码 0。三轮各启新 Chrome 159 配置和新服务进程，仅复用合成数据目录。真实 API 状态来自浏览器资源记录和同源请求。

| 验收点 | 结果与证据 |
| --- | --- |
| Cookie 与导航 | 服务入口为临时配置签发 Cookie，子页以干净的 `/` 路径运行。三轮直接 GET `/api/migration/library` 均为 200。设置与书库两处入口可点击。360×800 下预览、书架弹层内容宽与可视宽均为 343 px，无横向溢出。 |
| 一次两份 | 选择按钮触发 `type=file` 且 `multiple=true` 的控件。一次放入两个合成 File，触发一次 change，页面依次 POST 两次 `/api/migration/preview`。 |
| 第二份损坏 | 第一份有效，第二份为截去尾部 40 字节的 `.venera`，依次返回 200、422。仅保留首张预览，要求整批重选，确认禁用，无 commit，查询书架为 0 部。验证的是前端整批阻断。 |
| 重选与确认 | 合成 gzip/protobuf `.tachibk` 与含收藏、历史 SQLite 的 ZIP `.venera` 均为 200。两张预览分别显示 Komikku 1 话、VeneraNext 3 话，确认前仍为 0 部。一次 POST `/api/migration/commit` 返回 200，新增 1、合并 1、共 1 部。 |
| 合并与重开 | `Sky / Lin` 同一作品保留 `Shelf`、`Stars`、两份来源、收藏、已读 2/3、书签 1。第一次重启仍显示第 3 话第 8/11 页。 |
| 续读与再重启 | 首次手选本地合成来源及作品，确认后显示 8/11，实际可见图片 240×360，页索引 7。进度条调至 10，进度 POST 200，API 回读索引 9 且已有绑定。第二次重启沿绑定续读，实际显示 10/11，图片 240×360，页索引 9。 |

## 边界与小问题

调试端口未就绪，改用 `tools/qa-source/qa.mjs` 的独立同源框架方法。临时 HTML 副本加入路径归一化和取自 `LocalPage.java` 的 CSP，APK 的 JS、CSS 未改。DOM 点击配合命中检查，使用 DataTransfer 模拟选档结果。未操作系统对话框。`RustActivity.java` 在 Cookie 写入成功后加载本地根页，`WebFilePicker.java` 要求根页匹配并处理多选与 ClipData。设备文件提供方、原生 Cookie 回调及 JNI 运行效果仍待 Android 环境验证。

低优先级文案问题：坏档提示出现“数据库。。请重新选择整批备份。”，建议 `rust-reader/web-ui/js/views/migration.js` 拼接提示时只保留一个句号。未修改产品。测试只用合成数据和本地图片，未打包或分发。临时驱动、配置、数据和进程已清理。
