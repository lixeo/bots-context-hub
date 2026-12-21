# Bots Group L1 + L2 上下文与 Token 治理手册

本手册配套 `bots-context-hub`（L3）使用，构成完整的 **L1 群聊表达纪律 + L2 会话与缓存护航 + L3 共享上下文中枢** 三层治理方案。所有配置路径均以 `~/.orca/...` 与 `~/.agents/skills/...` 表示，可在 Windows、macOS、Linux 上按实际用户目录展开。

---

## 一、L1：群内面向用户低噪硬闸门与 `SOUL.md` 标准条款

多 Bot 群聊中，每一条群消息与 `orca orchestration reply` 正文都会直接呈现在面向用户的公开展示屏上，并广播叠加到群内所有成员的输入上下文中（$O(N)$ 放大）。L1 层通过角色字数硬预算、四项发送前自检与证据外置，把群消息压缩为面向用户的高信噪比结论。

### 1.1 角色硬预算与发送前四项硬闸门

**通道认知**：群聊消息与 `orca orchestration reply` 正文是面向用户的公开展示屏，不是成员内部报告通道；优先传递高密度结论而非执行过程细节。

| 角色 / 场景 | 正文硬预算（含标点；1 个证据句柄 + 最多 1 个绑定 item 链接不计字数，其余正文计字） |
| --- | --- |
| **负责人 / 协调者** | `≤ 200` 字 |
| **调研 / 实现 / 验证 / 评审成员** | `≤ 150` 字 |
| **进度 / 阻塞同步** | `≤ 80` 字 |
| **纯确认 / 致谢 / 无需用户或他人行动** | `NO_REPLY`（0 字） |

**发送前四项硬闸门**（每次发群或 `orca orchestration reply` 前逐项自检）：

1. **仅含四要素**：完成了什么 / 后续计划 / 需要决策 / 最终结论或阻塞；
2. **不超角色预算**：正文严格落在对应角色字数上限内；
3. **禁贴低噪项**：禁止在群屏贴代码块、栈轨迹、非任务明确要求的 `file:line` 改行明细、全量表格、逐文件清单、多级长标题与成员寒暄往来；
4. **超预算先落盘**：超出角色预算或需完整证据时，先通过 `ctx_put` 落盘至 `ctx://<scope>/<key>`（无写权限或无法写 Hub 时，兜底落盘至任务工作区 `report.md` 或事项附件），群屏仅发 1 句核心结论 + 句柄。`ctx://` 句柄只以纯文本或行内代码输出，严禁写成 Markdown/HTML 链接；绑定事项附原生裸 `[事项标题](item:<n>)`，实际发送不得包反引号或放进代码块。

**句柄与链接格式（M1–M5；挂在闸门 4 后的强制发送前自检，不改变「四项硬闸门」计数与四要素名称）**：

- **M1 证据句柄**：`ctx://<scope>/<key>` 只以纯文本或行内代码输出（模板默认纯文本，行内代码仅作视觉区分）；严禁 Markdown 链接 `[文字](ctx://...)`、自动链接 `<ctx://...>` 或 HTML `<a href="ctx:...">`，不得宣称可点击。
- **M2 事项链接**：绑定事项用原生裸 Markdown 链接 `[事项标题](item:<n>)`；实际发送不得包反引号、不得放进代码块或缩进代码，也不得只写裸文本 `item:<n>`。
- **M3 绑定共存**：每条消息最多 1 个证据句柄（`ctx://` 或回退路径/文件）+ 最多 1 个绑定事项的 item 链接（只出现一次，不重复）；无绑定事项则省略 item 链接，不得编造不存在的 item 号；消息仅承载结论，不打开 ctx 全文。
- **M4 预算口径**：上述 1 个证据句柄与 1 个绑定 item 链接不计字数，其余正文（含四要素与必要标识）按角色预算计字；超出则先落盘再只发 1 句结论 + 入口。
- **M5 发送前自检**：① 有无 `](ctx://`、`<ctx://` 或 HTML `<a href="ctx:` 链接语法？② item 链接有无被反引号或围栏/缩进代码包住？③ 证据句柄 ≤1、item 链接 ≤1、正文不超预算？④ 有无裸 `item:<n>` 或假链接？命中任一项必须改写后再发。

正确示例（实际发送时不要放进代码块）：

```text
- **完成了什么**：完成核查并落盘证据，未改仓库与运行态。
- **结论或阻塞**：结论已确认，无阻塞。
- **下一步计划**：进入下一阶段并按需拉取详情。
- **需要你决策**：无。
详情入口：[事项标题](item:<n>) · 执行：03-builder-1（<worktree-label>）· 证据：ctx://<scope>/<key>
```

反例（必须被 M5 自检拦截）：

```text
[证据](ctx://<scope>/<key>)              # Markdown 链接 → 蓝色不可点假链接
<ctx://<scope>/<key>>                    # 自动链接
<a href="ctx://<scope>/<key>">证据</a>    # HTML 链接
`[事项标题](item:<n>)`                    # 反引号包住 item 链接 → 行内代码不可点
item:<n>                                 # 裸文本，不会自动变链接
    [事项标题](item:<n>)                   # 4 空格缩进或围栏内 → 代码块不可点
```

**明确豁免**：仅当用户或任务明确要求群内直出某段代码、某行改动或完整表格时，才允许直出对应内容。

### 1.2 `SOUL.md` 可选条款模板

如需在 Bot 系统提示中强化 L1 规则，可将以下片段追加至各成员 Bot 的 `~/.orca/bots/<bot-name>/SOUL.md`（侧边栏面板 **Tab 3 · 规范与接入** 以受管技能包指纹匹配 `l1Status === 'matched'` 作为 L1 合规核心口径，`SOUL.md` 条款不制造误报；模板中的语法示例在实际发送时不得包反引号，`ctx://` 句柄以纯文本或行内代码输出）：

```markdown
## 群聊上下文与 Token 纪律

1. **群内面向用户低噪硬闸门**：群聊消息与 `orca orchestration reply` 正文即公开展示屏；严守角色字数预算（协调者 ≤ 200 字、成员 ≤ 150 字、进度/阻塞 ≤ 80 字、无需行动 `NO_REPLY`），仅含「完成了什么 / 后续计划 / 需要决策 / 最终结论或阻塞」，禁止贴代码块、栈轨迹、非任务要求的 `file:line` 改行明细、全量表格、逐文件清单与寒暄往来（仅当用户或任务明确要求直出时豁免）；发群前按 M5 自检：`ctx://` 句柄只用纯文本或行内代码（禁 Markdown/HTML 链接），绑定事项用原生裸 `[事项标题](item:<n>)`（勿包反引号/代码块），1 证据句柄 + 1 绑定 item 链接不计字数。
2. **证据先落盘后发句柄**：超出角色预算或需完整证据的分析、评审与验证结果，先通过 `ctx_put` 写入 Bots Context Hub（无写权限时兜底落盘至任务工作区 `report.md` 或事项附件），群内仅发 1 句核心结论与 `ctx://<scope>/<key>` 句柄或回退路径；`ctx://` 句柄只以纯文本或行内代码输出（严禁 Markdown/HTML 链接），绑定事项时附原生可点击 `[事项标题](item:<n>)`（实际发送不得包反引号或放进代码块），1 证据句柄 + 1 绑定 item 链接均不计字数。
3. **按需拉取，拒绝全量灌入**：阅读他人长文时，优先 `ctx_index` / `ctx_search` 定位章节，再通过 `ctx_get` 按章节号、标题关键词或偏移分页拉取。
4. **SSOT 单一事实源**：议题目标、已拍板决策与硬约束统一维护在 `ctx_ssot_get` / `ctx_ssot_patch`（首次 `expected_version: 0`，冲突时先读后合并），避免在群里重复追问历史结论。
5. **里程碑定向压缩**：阶段交付并更新 SSOT 后执行 `/compact`，保留目标、决策、句柄与阻塞项，清理已闭环的中间试错过程。
```

### 1.3 配套 Skill 部署

将本目录内的 [bots-group-context-discipline/SKILL.md](../skills/bots-group-context-discipline/SKILL.md) 复制到：

- 全局技能目录：`~/.agents/skills/bots-group-context-discipline/SKILL.md`，或
- 单个 Bot 私有技能目录：`~/.orca/bots/<bot-name>/skills/bots-group-context-discipline/SKILL.md`（面板 Tab 3 以受管技能包指纹匹配 `l1Status === 'matched'` 作为 L1 合规核验口径）。

**插件受管投影优先**：已安装 `lixeo.bots-context-hub` 插件时，升级内置纪律技能后应在侧边栏 **Tab 3 · 技能** 点击「同步纪律」（先预览差异 → 确认），经两阶段 Vault 事务更新 Vault 并投影到受管活跃已投影 Bot（绝不修改 `SOUL.md`）；手工复制到全局目录或单 Bot 私有目录仅作无插件/无 MCP 时的回退。修改仓库文件不等于运行态生效，运行态以已安装插件携带的 bundled SKILL.md 与 Vault 投影为准。

---

## 二、L2：Prompt Cache 护航、空闲压缩与全局 Skills 瘦身

L1 控制群消息膨胀，L2 则保护单次对话与多轮推理的 **Prompt Cache 命中率** 与 **固定系统提示开销**。

### 2.1 Prompt Cache 护航原则

1. **保持前缀稳定**：会话进行中避免频繁修改系统提示词、动态增删 MCP 工具清单或改写早期历史消息，确保服务端前缀缓存持续命中。
2. **禁止把大块易变内容拼入系统指令**：将动态进展与历史报告放入 L3 Context Hub（`ctx://`）按需读取，而非每次都塞入 Bot 的 `SOUL.md` 或固定前置指令。
3. **固定监控缓存指标**：通过侧边栏面板 **Tab 2 · Token 体检** 查看近 7 天本地日历窗口内的 Claude / Codex / OpenCode 缓存读取占比与复用率；若缓存读占比持续偏低，优先排查是否频繁重建会话或中途改动工具集。Pi 1.10.0+ 支持 MCP 但与 Antigravity 均尚未纳入本地用量聚合。

### 2.2 `host-idle-compaction`（宿主空闲压缩策略）

当多 Bot 群聊或长会话进入阶段性空闲时，结合宿主侧空闲压缩（`host-idle-compaction`）可防止上下文窗口在下次唤醒前堆积大量过期工具输出：

- **触发时机**：单轮大任务结束、等待评审或长时空闲前，先将关键产物通过 `ctx_put` 落盘并更新 SSOT，再允许宿主执行空闲压缩或手动触发压缩。
- **不丢失原则**：压缩前确保所有“必须跨阶段保留”的事实（架构决策、接口契约、验证结论、文件与 `ctx://` 句柄）均已写入 SSOT，避免空闲压缩后重复探索代码库。
- **避免热循环中频繁压缩**：处于高频连续迭代（5 分钟内多次续轮）时，尽量维持前缀缓存热命中，等一个完整里程碑收尾再集中压缩。

### 2.3 里程碑定向 `/compact`

每完成一个阶段（如调研完成、设计冻结、实现通过门禁、评审收尾），在更新 SSOT 后执行定向压缩：

```text
/compact 仅保留当前议题的目标、已拍板决策、SSOT 句柄与关键证据路径以及未闭环阻塞项，丢弃已结束的中间搜索与试错细节。
```

### 2.4 三层 Skill 治理与全局瘦身指引（v0.2.0）

全局 `~/.agents/skills/` 中的技能元数据会随会话注入模型上下文，数量过多会拉高每轮固定 Token 基线并稀释触发准确度。v0.2.0 引入 **三层 Skill 治理** 与 **MCP 按需懒加载**：

- **Tier 0 · 全局核心（建议 ≤ 12 项；13–30 提醒；> 30 超标）**：仅保留高频跨项目通用技能，降低每轮系统提示基线。
- **Tier 1 · Bot 角色受管实副本投影**：在侧边栏 **Tab 3 · 技能** 中按角色模板（`group-common` / `lead` / `researcher` / `builder` / `reviewer` / `verifier`）向活跃 Bot 的 `~/.orca/bots/<bot-name>/skills/<skill-id>/` 写入受管真实目录副本，并由 `.orca-skill-managed.json` 登记托管清单；遇到未登记的同名手工技能严格拒绝覆盖，绝不触碰 `bot.json` 或 Orca 自管链接目录。
- **Tier 2 · `~/.orca/skill-vault` 归档与一键无损回滚**：将低频技能（如 `principle-*` 或低频平台技能）经 Dry-Run 预览确认后归档至 Vault，自动记录原路径与 Orca `1.4.311` 受管多运行时目录（`~/.claude/skills`、`~/.gemini/config/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.pi/agent/skills`、`~/.config/opencode/skills` 等）中的已核验别名链接，随时可单条或一键全量无损回滚。Windows 别名统一以 `junction` 恢复，无需 Developer Mode。
- **MCP 懒加载兜底**：归档至 Vault 的技能无需常驻全局目录，Bot 可在需要时通过 `skill_search` 检索摘要、再用 `skill_get` 按章节或 `references/<rel>.md` 分段按需加载。

### 2.5 子 Worker 派工速查与升级免重挂（v0.5.0）

1. 父 Bot 执行 `ctx_put`，注明 `author_bot`，并维护 SSOT 的 `goal` 与 `expected_version`。派工文本包含目标、验收条件、`ctx://` 句柄、章节和 Tab 3 的只读 CLI 命令（默认指向稳定 `~/.orca/context-hub/bin/cli-shim.mjs`）。
2. 子 Worker 或无私有 MCP 的 Bot 严禁直接 `import ContextHubStore` 或直开 `hub.sqlite`，必须沿用 Tab 3 只读 CLI 命令前缀，执行 `get 'ctx://release/report' --section 2`、`ssot-get release --list-offset 0 --list-limit 20`、`index --scope release --offset 0` 或 `search '水印 验收' --scope release --offset 0`。
3. 点名低频流程时先用 `skill-search review --source vault --category pstack-workflow --offset 0`（或 `skill-search '*' --source vault --limit 10 --offset 0` 分页枚举），再用 `skill-get <返回的技能ID> --source vault --section 1` 分段读取。可用 MCP 时对应 `skill_search` 和 `skill_get`。参考[完整示例](../skills/bots-group-context-discipline/SKILL.md)。
4. 子 Worker 只回传结论、阻塞与证据指针。读取失败交父 Bot 核对库和 Vault 的路径与权限，父 Bot 负责最终写回。

批量接入或从旧版升级时，在 Tab 3 勾选活跃 Bot 执行「一键迁移 / 接入至稳定 Shim」（预览 Dry-Run → 确认执行 → 支持一键撤销，新会话生效），之后每次 `orca plugin update lixeo.bots-context-hub` 均自动跟随新版本，无需再次手工重挂。内置纪律技能升级后，可在 **Tab 3 · 技能** 点击「同步纪律」（先预览差异 → 确认）一键同步 Vault 与受管活跃已投影 Bot（绝不修改 `SOUL.md`）；前提是已安装携带新版内置 SKILL.md 的插件，否则预览仍显示已是最新。Tab 2 提示源会话新于快照或陈旧时，先从 Orca 原生用量入口触发采集，再刷新面板。
