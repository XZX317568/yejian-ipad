# 构建、测试与验收门禁

## 产品门禁（仓库根目录）

1. 开工或恢复执行 `node tools/product-check.mjs`，读[看板](14-product-gaps.md)与打印的主验收。更新阶段时写明最大差距、读者收益和可证伪路径。局部项按根因登记连续投入轮次、责任模块和恢复条件；禁止把原样重试包装成新阶段。
2. 收尾执行 `node tools/product-check.mjs --review`。把本阶段的同条件前后结果、未闭环项、独立证伪、下一优先项写回看板；上阶段可定位证据保存在 10 或专题报告。检查器变化用 `node --test tools/product-check.test.mjs` 验证拒绝路径。
3. 检查只验证结构、证据路径、状态和停线条件。独立监督核对实际价值与证据适用性，独立证伪查行为、回归和画面。两者不能由脚本替代。没有同条件竞品证据不能标持平或领先。

## 工程命令

所有 Rust 构建/测试串行单任务：

~~~powershell
cd D:\Documents\aidoku\rust-reader
cargo test --locked --workspace -j 1 -- --test-threads=1
~~~

~~~powershell
cd D:\Documents\aidoku
.\tools\build-rust-android.ps1
~~~

在 macOS/Xcode 环境构建和启动 iPad 模拟器：

~~~bash
bash tools/build-rust-ios.sh --sim --package yejian-server
bash tools/capture-ipad-simulator.sh <Yejian.app> <output-dir> <derived-data-dir>
~~~

Android 脚本还检查 16 KB native library/ZIP 对齐和 APK 内每个 Web UI 文件；iPad 工作流用 WKWebView 实际启动、方向测试和带就绪 JSON 的截图。GitHub workflow 或设备安装不会作为本地文档任务的隐含发布步骤。

## 当前代码基线

规格阶段用当前 Android/iPad 共享代码建立可重跑的 baseline：

- Rust workspace test 保存完整 log，报告写命令、真实退出码、通过/失败数量和 log 路径。
- 对共享 Web UI 运行现有 JavaScript syntax check。真实 yejian-server / Chrome 书库、详情、阅读/续读、窄屏导航、翻页、翻译面板、下载和备份设置属于后续独立验收，不得把本次规格基线当成已完成的浏览器全流程。
- 机检和人眼结论分开；没有在 Kettu 浏览器实际观察到的画面不能记为“视觉已通过”。
- 浏览器 360×800/820×1180 等 viewport 是共享 Web UI 证据，不等于原生 Android/iPad 真机或模拟器结果。
- Windows 环境若默认 TEMP/TMP 无法创建 tempfile，验收脚本必须先把它切换到仓库内可写的隔离目录，并把路径写入日志。

## 新实现的独立门禁

1. **Rust contract**：迁移 old backup format、新 backup/schema version、sync versioning、重复请求、tombstones、并发冲突、撤销 peer 与媒体哈希均有单元和集成测试。
2. **安全**：错误指纹、错误/过期 pairing code、未批准设备、已撤销设备、超限 body、非本机网络与不兼容 payload 都在写数据前拒绝；不会把 credential/token 写入备份或普通日志。
3. **真后端联调**：真实 Rust 后端 + 本地 mock source/VLM；完整走导入→书库→阅读→翻页→下载/翻译→备份恢复→LAN 双端冲突解决。
4. **视觉复核**：Android 手机和 iPad 竖/横/窄分屏，暖纸与 OLED 深色，长标题、空/满书库、200% 字体、加载/失败态；截图逐张检查触点、溢出、可读性和系统安全区。
5. **独立证伪**：实现者只报事实和日志；另一位 verifier 根据本规格重跑关键路径并挑出 P0/P1/P2。没有报告或有未闭环 P0/P1，不能写 PASS。

## 项目停止边界

无 Xcode 的 Windows 环境将 iPad simulator/真机状态标为待验证；不推公开仓、不触发远程 IPA 构建。若需用户 iPad 真机安装/实测、改权限、迁移会覆盖真实数据库、删除文件或更改本规格冻结项，暂停相应动作并向用户明确说明。



### Android 模拟器验证
- ARM64 预览仍为默认交付目标。现有 x86_64 模拟器不提供 ARM 转译时，允许通过同一工具链的 -Emulator 构建隔离的 debug 验证包，输出在 app/build/folio-emulator。不能混入正式包、改签或将模拟器结果当真机实测。
