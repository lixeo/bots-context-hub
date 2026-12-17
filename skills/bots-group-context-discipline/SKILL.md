---
name: bots-group-context-discipline
description: Bots Group 低 Token 高保真协作模板：400 字群内微格式、SSOT 真理单模板、证据落盘与里程碑 /compact 指引。
---

# Bots Group 协作模板

## 1. 群内回复微格式（≤ 400 字）

群聊只同步高密度结论、关键决策影响、待决阻塞与证据指针，禁止在群内粘贴长篇日志、整份代码文件或完整调研正文。

- **结论**：1–2 句直给结果（通过 / 阻塞 / 建议方案）。
- **关键影响**：最多 3 条要点（精确到模块、接口或决策变化）。
- **待决 / 阻塞**：需负责人或下一棒成员处理的具体事项（无则省略）。
- **证据指针**：`ctx://<scope>/<key>`（首选，可附章节号或标题关键词）、`~/.orca/bots/group-orca/context/<topic>/<file>.md`（标明章节）或 `item:<n>`。

## 2. 真理单 `ssot.md` 模板（≤ 600 字）

每个议题维护一份单一事实源（优先通过 `ctx_ssot_get` / `ctx_ssot_patch` 维护，或在议题目录下落盘 `ssot.md`），阶段切换时先更新真理单再压缩会话：

- **目标与验收标准**：
- **已拍板决策**（带日期与 Item 号）：
- **硬约束与不做清单**：
- **当前阶段与阻塞**：
- **关键证据索引**（一句话摘要 + `ctx://` 句柄或文件路径）：

## 3. 证据落盘与按需拉取规则

1. **先写后发**：超过 400 字的分析报告、代码评审、验证日志或设计文档，先通过 `ctx_put` 写入 Context Hub（或落盘至议题 `context/` 目录），群内仅发送结论与 `ctx://<scope>/<key>` 句柄。
2. **先索引后读段**：消费他人长文时，优先调用 `ctx_index` / `ctx_search` 定位章节，再用 `ctx_get` 按 `section` 或 `offset` + `max_chars` 拉取所需片段，避免把整份长文档塞入上下文。
3. **乐观锁更新真理单**：更新 SSOT 前先调用 `ctx_ssot_get` 读取当前 `version`，提交 `ctx_ssot_patch` 时携带 `expected_version`（首次创建传 `0`）；若遇到 `VERSION_CONFLICT`，先合并最新内容再重试。

## 4. 里程碑定向压缩命令模板

在阶段收尾并更新 SSOT 真理单后执行：

```text
/compact 仅保留当前议题的目标、已拍板决策、SSOT 句柄与关键证据路径以及未闭环阻塞项，丢弃已结束的中间搜索与试错细节。
```

## 5. 父 Bot 写，子 Worker 只读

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
