# 页间（Yejian）· LLM Wiki 总索引

> 项目：aidoku / 页间（Yejian）。基线：`work/v6-books-reader` 的 `0aa1c8b`（v8.0）。
> 用法：给后续 AI 与开发者开工先读的高频复用知识库；不是流水账，也不替代代码与原始证据。

## 先用什么、去哪查

1. 全局偏好与红线总卡：`C:\Users\28198\.claude\CLAUDE.md`（唯一来源；与项目冲突按更严一条执行并报告）。
2. 项目硬约束：[../AGENTS.md](../AGENTS.md)。
3. 本 wiki 专题页（见下表）。
4. 需要细节时看权威长文档：[../工程清单.md](../工程清单.md)、[../STATE.md](../STATE.md)、[../ARCHITECTURE.md](../ARCHITECTURE.md)、[../rust-reader/API_CONTRACT.md](../rust-reader/API_CONTRACT.md)，其余历史看 git。

## 专题手册

| 专题页 | 讲什么 |
| --- | --- |
| [产品与红线](product-redlines.md) | 产品定位、已拍板决策、硬约束、3 句话报备与停下问用户 |
| [架构与工作流](architecture-workflow.md) | Rust 内核 + WKWebView 壳 + web-ui、构建测试与证伪流程 |
| [标杆与参考](benchmarks-references.md) | Apple Books 标杆、竞品取舍、三视口验收基线、报告入口 |
| [排错与决策](troubleshooting-decisions.md) | 常见故障定位、数据与安全边界、文档漂移与待补 |

## 保鲜规则（必须遵守）

- **杂事不进库**：一次性任务、流水账、日志、临时截图、个人偏好、密钥/令牌/API Key 不写进 wiki；证据留在 git、`reports/`、`STATE.md` 等原地。
- **新知识覆盖旧知识**：确认新规矩或新标杆后直接改对应专题页（注明日期/依据），旧结论不要并列堆叠；过期内容删除或移到历史文档。
- **每周日备份去重瘦身**：每周日备份 wiki 并去重、合并重复条目、删过时与低复用内容；每页保持 ≤8KB。
- **只写可复用内容**：规矩、红线、标杆、入口指针、已核实事实；没依据就写「待补」，不得编造。
- **证据与指针**：引用现有文档用相对路径链接，不复制大段原文或日志。

## 入口与同步说明

- 项目根：[AGENTS.md](../AGENTS.md)、[ARCHITECTURE.md](../ARCHITECTURE.md)、[工程清单.md](../工程清单.md)、[STATE.md](../STATE.md)、[BUILD.md](../BUILD.md)、[IMPLEMENTATION.md](../IMPLEMENTATION.md)、[MEMORY.md](../MEMORY.md)。
- 桌面本地启动：[tools/run-yejian-v6.ps1](../tools/run-yejian-v6.ps1)、[启动-页间v6.cmd](../启动-页间v6.cmd)；iOS 构建：[tools/build-rust-ios.sh](../tools/build-rust-ios.sh)；CI：[.github/workflows/](../.github/workflows/)。
- 主工作区 `D:/Documents/aidoku` 的 `docs/` 目前是未提交副本（待入库）；其中相对本基线新增的内容（如 2026-12-14 奶蛙图标条目）在各页用文字标注「主工作区未提交/待入库」。本 wiki 的相对链接只指向本分支 `0aa1c8b` 真实存在的文件。
