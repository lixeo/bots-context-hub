---
name: bots-group-context-discipline
description: Bots Group 面向用户低噪协作规范：角色字数硬预算、发群四项硬闸门、SSOT 真理单模板、证据落盘与里程碑 /compact 指引。
---

# Bots Group 协作模板

## 1. 群内面向用户低噪硬闸门

- **通道认知**：群聊消息与 `orca orchestration reply` 正文即面向用户的公开展示屏，不是成员内部报告通道；前端展示第一原则为“面向用户”，优先传递高密度结论而非执行过程细节。
- **角色硬预算**（正文含标点；`ctx://` / `item:<id>` / 报告路径句柄最多 1 个且不计字数）：
  - 负责人 / 协调者：`≤ 200` 字；
  - 调研 / 实现 / 验证 / 评审成员：`≤ 150` 字；
  - 进度 / 阻塞同步：`≤ 80` 字；
  - 纯确认 / 致谢 / 无需用户或他人行动：`NO_REPLY`（0 字）。
- **发送前四项硬闸门**（每次发群或 `orca orchestration reply` 前逐项自检）：
  1. **仅含四要素**：完成了什么 / 后续计划 / 需要决策 / 最终结论或阻塞；
  2. **不超角色预算**：正文严格落在对应角色字数上限内；
  3. **禁贴低噪项**：禁止贴代码块、栈轨迹、非任务明确要求的 `file:line` 改行明细、全量表格、逐文件清单、多级长标题与成员寒暄往来；
  4. **超预算先落盘**：超出预算或需完整证据时，先通过 `ctx_put` 落盘至 `ctx://<scope>/<key>`（无写权限或无法写 Hub 时，兜底落盘至任务工作区 `report.md` 或事项附件），群屏仅发 1 句核心结论 + 句柄。
- **明确豁免**：仅当用户或任务明确要求群内直出某段代码、某行改动或完整表格时，允许直出对应内容。

## 2. 真理单 `ssot.md` 模板（≤ 600 字）

每个议题维护一份单一事实源（优先通过 `ctx_ssot_get` / `ctx_ssot_patch` 维护，或在议题目录下落盘 `ssot.md`），阶段切换时先更新真理单再压缩会话：

- **目标与验收标准**：
- **已拍板决策**（带日期与 Item 号）：
- **硬约束与不做清单**：
- **当前阶段与阻塞**：
- **关键证据索引**（一句话摘要 + `ctx://` 句柄或文件路径）：

## 3. 证据落盘与按需拉取规则

1. **先写后发**：超出角色字数预算或需完整证据的分析报告、代码评审、验证日志或设计文档，先通过 `ctx_put` 写入 Context Hub（无写权限时兜底落盘至任务工作区 `report.md` 或事项附件），群内仅发送 1 句核心结论与 `ctx://<scope>/<key>` 句柄或路径。
2. **先索引后读段**：消费他人长文时，优先调用 `ctx_index` / `ctx_search` 定位章节，再用 `ctx_get` 按 `section` 或 `offset` + `max_chars` 拉取所需片段，避免把整份长文档塞入上下文。
3. **乐观锁更新真理单**：更新 SSOT 前先调用 `ctx_ssot_get` 读取当前 `version`，提交 `ctx_ssot_patch` 时携带 `expected_version`（首次创建传 `0`）；若遇到 `VERSION_CONFLICT`，先合并最新内容再重试。

## 4. 里程碑定向压缩命令模板

在阶段收尾并更新 SSOT 真理单后执行：

```text
/compact 仅保留当前议题的目标、已拍板决策、SSOT 句柄与关键证据路径以及未闭环阻塞项，丢弃已结束的中间搜索与试错细节。
```

## 5. 任务执行上下文纪律（保质降本）

- **里程碑主动压缩**：上下文达 200k–300k 或阶段收尾前，先落盘 SSOT / 变更胶囊再执行 `/compact`，杜绝拖入 >500k 缓存悬崖区。
- **跨角色交接胶囊（≤ 1.5k 字）**：调研→实现→评审→验证交接统一输出「目标 + 变更文件与行号索引 + 核心决策 + 门禁数字 + 证据句柄」，下游按索引精准 `Read(offset, limit)` 与 `ctx_get(section)`，避免整篇盲拉与重复读文件。
- **长命令默认降噪**：测试、构建与日志命令默认加 `--quiet`、按需过滤或重定向到日志文件，避免万行噪声直接灌入上下文；保留失败堆栈、退出码与原文路径供精读。

## 6. 父 Bot 写，子 Worker 只读

父 Bot 用 `ctx_put` 写证据并注明 `author_bot`，用 `ctx_ssot_patch` 维护目标和版本。派工时给出句柄、章节、验收标准及 Tab 3 的只读命令。子 Worker 返回结论和证据位置，由父 Bot 汇总写回。

常驻技能未包含或任务点名低频流程时，先调用 `skill_search(query="review", source="vault")`，按返回 ID 调用 `skill_get(skill_id="review", source="vault", section=1)`。仅在需要时用 `reference_path="references/guide.md"` 补读附件。

没有私有 MCP 时，严禁直接 `import ContextHubStore` 或直开 `hub.sqlite`，必须复用 Tab 3 生成的只读 CLI 命令（优先通过稳定入口 `~/.orca/context-hub/bin/cli-shim.mjs`，跨插件升级零漂移）。以下为 POSIX 示例，PowerShell 保留模板开头的 `&`。替换示例句柄和技能 ID，截断时按返回的 `next_offset` 续读。

```sh
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' index --scope release --limit 20 --offset 0
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' search '水印 验收' --scope release --offset 0
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' get 'ctx://release/report' --section 2 --max-chars 2000
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' ssot-get release --list-offset 0 --list-limit 20
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' skill-search review --source vault --category pstack-workflow --offset 0
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' skill-get review --source vault --section 1
'/abs/node' '$HOME/.orca/context-hub/bin/cli-shim.mjs' skill-get review --ref references/guide.md
```
