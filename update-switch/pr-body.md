## 本单范围

仅新增 `rust-reader/web-ui/tests/update-switch.test.mjs` 与本单临时证据目录。不修改 `update-target.js`、`update-reading.js` 或相邻产品模块。

新增同号上、下篇的合成场景：旧请求已选择下篇 22 后，上篇 20 手动标未读，目录版本不变。迟到的下篇页表与仅含下篇下载的本地清单必须拒绝；新点击打开原来源 s / 原作品 m / 原章节 20 / 第 1 页。来源停用且上篇缺下载时明确拒绝，不越过上篇。

## 检查

- `node tools/product-check.mjs`：退出 0。
- 直接 import 真实产品公开模块，`node --test rust-reader/web-ui/tests/update-switch.test.mjs`：4 项通过，退出 0；隔离树执行时显式设置 `UPDATE_SWITCH_PRODUCT_ROOT=D:/Documents/aidoku-next`。
- 新测例及两个产品模块的 Node 语法检查：退出 0。
- 专属测试补丁在真实产品树 `git apply --check`：退出 0。

本次合成场景未证实范围内缺陷，故没有制造产品代码改动。未执行浏览器、Rust 服务、构建、实读或原生验收；不作产品最终通过签字。

## 交付

原始提交 `c703a27`；详细命令、精确章节身份断言及复跑方法见 `update-switch/README.md`。本 PR 目标为 `work/yejian-cross-reader`，按授权只创建 PR，不合并。
