# Android 手机客户端

## 已实现的壳与身份

- 当前 Android 安装 ID：<code>app.yejian.reader.mobile</code>；checkout 中版本为 1.5.0 / versionCode 21，minSdk 24、targetSdk 36、arm64。
- 入口是 <code>app.yejian.reader.RustActivity</code>。它启动本地 Rust 服务并建立 WebView，内置 Web UI 由 Gradle 从 <code>rust-reader/web-ui</code> 同步进 APK。
- WebView 不开放通用文件系统桥；文件访问通过标准选择器/SAF、受限的本机页面和窄桥。状态栏/安全区、IMEs、系统返回和音量键翻页由 Activity 处理。
- 当前 Rust 服务默认只提供本机回环 API；LAN 传书已有单向上传入口。自动双端同步是待实现目标。
- 当前 Manifest 只有 INTERNET 权限；同步 host 的 identity/peer 数据必须通过 Android Keystore-backed bridge 保存，不能沿用旧 eframe 的 data-root JSON identity。

## 目标交互

Android 和 iPad 使用同一书库、阅读/源/翻译/同步模型，手机使用自己的导航密度、系统返回、IME、安全区、文件选择和分享入口。Android 不额外要求安装旧 Flutter App 或 Windows 服务。

Android 主流程：

1. 用户导入一个本地归档，页面显示处理进度与失败原因。
2. 用户在书库找到漫画，打开详情/章节或直接继续阅读。
3. 阅读位置、书签和预设立即保存在本机 Rust store。
4. 连接已配对 iPad 时，前台自动交换轻量状态；漫画文件缺失时显示按需获取入口。
5. 用户可导出/恢复备份；冲突、加密备份和缺失媒体均显示可恢复结果。

## 构建入口

在 Windows 仓库根目录以 PowerShell 7 执行：

~~~powershell
.\tools\build-rust-android.ps1
~~~

脚本以 <code>cargo ndk --offline --locked -j 1</code> 构建 <code>yejian-server</code>、生成 JNI、校验 16 KB ELF/ZIP 对齐及 APK 内每个 Web UI 文件。该入口只构建和验证 APK，不安装也不发布。

## 验收情形

- Android 目标 viewport 使用当前报告基线 360×800 CSS px；同时检查常用较宽屏、横屏、IME 弹出和 200% 字体。
- 返回键正确关闭弹层/返回阅读或书库；后台、Activity 重建和本地服务冷启动不丢本机进度。
- 系统文件选择取消后可重试；单个坏文件不误报整批成功。
- 新配对在 host 明确批准后成功；失效码、错误指纹、撤销、断网或 schema 不兼容都给出可恢复结果。
- 配对入口同时支持 QR 扫描和粘贴 invite；URI scheme、相机权限、Keystore 不可用和后台停 host 都要有独立验收结果。
- Android SDK 构建只证明 APK 结构与链接，不冒充真机手势/系统权限实测。


## 本机并行预览（2026-12-29）

仅带 -PfolioPreview=true 的 debug 构建追加 .folio 后缀，应用名为页间。原包 ID、签名、用户目录与更新路径不变；预览版不读取旧目录。文件共享 authority 取构建应用 ID 加 .files，与 Manifest 一致。
