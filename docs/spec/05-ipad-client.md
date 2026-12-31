# iPad 客户端

## 已实现的壳与身份

- 当前 bundle id：<code>app.yejian.reader.rust</code>；checkout 中版本为 0.6.0 / build 8，iOS deployment target 15.0。
- Swift 启动 C ABI 拉起 <code>yejian-server</code>，主控制器托管 WKWebView。Web 页面加载本机服务上的 <code>rust-reader/web-ui</code>，不是 eframe/wgpu Canvas。
- <code>NativeBridge</code> 通过 <code>yejianNative</code> 提供文件选择、分享、站点验证、状态栏/常亮和图标操作；<code>HapticBridge</code> 使用独立消息通道。
- <code>Info.plist</code> 声明文档类型、分屏、局域网说明和源站 HTTP 兼容。当前主服务仍按本机回环启动；plist 文案不证明全量进度同步已落地。
- 应用数据位于 Application Support/<code>Yejian</code>；外部文档先安全复制到 inbox，再由 Rust 导入。
- 当前 Info.plist 已声明局域网用途，但尚未声明同步 QR 扫描所需的相机用途；新同步 UI 接入前必须补齐相机权限、URI scheme 和 Keychain identity 生命周期。

## 目标交互

Air 5 竖屏 820×1180、横屏 1180×820、窄分屏 375×1180 是 Web UI 对比基线。布局遵守 safe areas、Apple HIG 热区和系统文件/分享弹层。双端能力对等，iPad 可将屏幕留给漫画画面并在阅读器里使用键盘、分屏与原生分享。

设备同步只能在 iPad 位于前台时提供本机 host；系统后台时停止对外接受新同步请求。进入后台时应优雅关闭 sync listener；已有 peer 只收到可重试的 host unavailable，不得留下半写入的 sync transaction。用户打开同步页时看到配对设备、连接状态和未解决冲突。

## Windows 上的可验证入口

模拟器脚本只能在 macOS/Xcode 环境真实运行。命令入口是：

~~~bash
bash tools/build-rust-ios.sh --sim --package yejian-server
bash tools/capture-ipad-simulator.sh <Yejian.app> <output-dir> <derived-data-dir>
~~~

工作流执行 WKWebView 首屏与旋转 XCTest，并核对方向截图和就绪 JSON。Windows Chrome 在 820×1180 等视口能查共享 HTML/CSS，但不能证明 UIKit、UIDocumentPicker 或真实 iPad 行为。

## 验收情形

- 竖屏、横屏和 1/3 分屏都能完成书库—详情—阅读—返回路径；安全区/键盘出现时不遮住关键动作。
- 旋转或 split view 调整后恢复书籍与当前阅读位置；系统选文件、取消、分享备份和单页导出各自正确。
- 需要 iPad 真机安装或手势实测时遵守 <code>AGENTS.md</code> 停止边界，不以本机模拟布局代替真机结论。

