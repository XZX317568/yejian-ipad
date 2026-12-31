# 页间 Android 手机端

目标范围与共享 API 见 [双端规格总索引](../../../../docs/spec/00-index.md) 和 [Android 客户端规格](../../../../docs/spec/04-android-client.md)。

独立应用 ID `app.yejian.reader.mobile`，与 Flutter 版及旧 Rust 版可以并装。仅面向 `arm64-v8a`，minSdk 24，compileSdk 和 targetSdk 36。入口为 `app.yejian.reader.RustActivity`，使用系统 WebView。请使用支持现代 JavaScript 模块的新版 Android System WebView。

## 本地构建

在 Windows 仓库根目录使用 PowerShell 7。需要 SDK 36、Build Tools 36.0.0、NDK 28.2.13676358、Android Studio JBR 以及项目 `.tools/gradle` 中的 Gradle 9.3.1 和 AGP 9.1.1 离线缓存。脚本优先取 `ANDROID_HOME`，否则使用本机默认 SDK 位置。可传 `-AndroidSdk` 和 `-JavaHome` 覆盖。重任务串行执行，开始前检查磁盘空间。

已有 `rust-reader/target/aarch64-linux-android/debug/libyejian_server.a` 时直接执行以下命令。

```powershell
pwsh -NoProfile -File .\tools\build-rust-android.ps1 -SkipRust
```

只链接并检查 ELF 可追加 `-SkipGradle`。静态库放在别处可追加 `-StaticLib <路径>`。`-Profile release -SkipRust` 默认使用 `release` 目录的静态库，输出未签名 APK。

需要从头编译时可省略 `-SkipRust`。其 debug Rust 步骤等价于在 `rust-reader` 下执行以下命令。

```powershell
cargo ndk -t arm64-v8a --platform 24 build --offline --locked -j 1 -p yejian-server --lib
```

1. NDK clang 将 `crates/yejian-server/android/yejian_jni.c` 与静态库链接成 `app/build/generated/yejianJni/<profile>/arm64-v8a/libyejian_android.so`。使用 `aarch64-linux-android24` 和 16 KB 页对齐，脚本用 `llvm-readelf` 检查 LOAD 段。执行 Gradle clean 后需重新链接。
2. Gradle 从工作树同步整个 `rust-reader/web-ui` 到 `assets/web-ui`，包括 `sources`，排除 `tests`。本地未跟踪文件也会参与打包，跨工作树集成时请确认源文件一起交付。调试与发布各用自己的 JNI 目录，忽略旧版 `src/main/jniLibs`。
3. `--offline --max-workers=1 --no-daemon` 构建完成后，脚本用 `zipalign -c -P 16 4` 检查 APK，对照原生库路径、压缩方式及各 Web 文件 SHA-256。调试产物在 `app/build/outputs/apk/debug/app-debug.apk`。脚本不安装、不发布。

## 运行契约

- 进程首次启动从 APK 重新展开内置资源至 `noBackupFilesDir/web-ui`，服务数据独立放在 `filesDir/server`。串行后台线程调用 `yejian_server_start(data, ui, 0)`，JNI 复制 UTF-8 JSON 并调用 `yejian_server_free_string`。最后一个 Activity 销毁后调用 `yejian_server_stop`。系统选择器、分享及切后台只暂停 WebView。
- 校验成功标记、端口、凭据格式及回环 URL。WebView 以 HttpOnly、SameSite=Strict 会话 Cookie 访问干净首页。首页使用 APK 同一份 HTML 并附加 CSP，其他静态资源、上传、API、SSE 通过随机端口的本地服务。拒绝外部导航和新窗口，无通用 JavaScript 原生接口。需要外部网页的登录流程不会在这个 WebView 里打开。
- 文件选择走标准浏览器 `<input type="file">` 和 SAF `ACTION_OPEN_DOCUMENT`。单选和多选均用 `*/*`，仅回传临时授权的 `content://`，不按文件后缀过滤。具体格式解析由 Web UI 和服务负责。未注册外部文件打开入口，不申请存储权限。
- 仅向当前回环页面传递分享消息端口。现有设置页导出成功后，依据 `#backup-export-result .diag-title` 中的服务生成文件名分享备份 ZIP。阅读器下载的 JPEG、PNG、WebP、GIF 通过分块传输到临时缓存，单图上限 32 MiB。系统分享仅授予所选文件只读权限。上游调整导出 DOM 或备份命名时需要同步核对。
- 允许竖屏小窗、旋转及分屏。API 30+ 取系统栏、刘海和 IME 联合边距，旧系统使用系统布局与 `adjustResize`。系统返回依次交给弹窗或阅读器的 Escape、详情返回、书库页签、历史和退出。

## 集成验证建议

在隔离的测试环境使用合成样例验证冷启动、快速退出重开、返回、旋转、软键盘和系统栏。多选 `.tachibk`、`.komibk`、`.komikkubk`、`.venera`、`.zip`、`.json`、`.db` 和未知扩展名，检查文件名与浏览器上传内容、取消后再次选择。验证备份及图片的系统分享只包含文件 URI，外链和其他回环端口被拒绝。避免在报告、日志和截图中记录凭据或私人数据。
