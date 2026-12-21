# Bots Context Hub

面向 Orca 多 Bot / 多运行时协作的 **L1 + L2 + L3 上下文与 Token 治理套件**：

- **L1（群聊表达纪律）**：面向用户的低噪群聊硬闸门（角色字数硬预算 200/150/80/`NO_REPLY` + 四项发送前自检 + 先落盘后发句柄 + 句柄/链接格式规范 M1–M5：`ctx://` 只作纯文本或行内代码、绑定事项用原生 item 链接）、受管投影通用协作 Skill（[SKILL.md](skills/bots-group-context-discipline/SKILL.md)）与可选 `SOUL.md` 条款（[L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md)）。
- **L2（会话与缓存护航）**：Prompt Cache 护航、`host-idle-compaction`、里程碑 `/compact` 与全局 Skills 瘦身（[L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md)）。
- **L3（共享上下文中枢与三层 Skill 治理）**：零第三方依赖的 **Stdio MCP Server**（8 个固定顺序工具：6 个 `ctx_*` + 2 个 `skill_*` 懒加载工具）+ **Orca `worker-panel` 侧边栏插件 v0.10.0**（运行时源头护栏 `agent.launch.before` 与可选 Claude `PostToolUse` Bash 大输出外置裁剪 + `ctx_get` 智能按段防灌入 + 上下文效率与缓存健康诊断（metricBasis 口径区分、按日缓存坍塌告警与自定义大窗口压缩阈值）+ 面向 280px 窄侧栏的紧凑 Box 与 2×2 KPI 视觉层次 + 默认「群组」首屏与整组规则对齐 + 按 Bot/Group 精确 Token 归因 + 稳定自动升级 Shim + Keep-Warm 状态栏自检 + 知识 Tab 粘贴 `ctx://` handle 直达与全文搜索），基于 **Node.js 24** 原生 `node:sqlite`（WAL + FTS5）与 `node:test`。
- **v0.10.0（当前）**：F1+F2a 集成发布——F1：插件「知识」Tab 新增粘贴 `ctx://` handle 直达（校验、Enter/打开、只读详情/章节/2400 字符分页/复制句柄/元信息）与只读全文搜索（CJK/英文/句柄、300ms 防抖、结果≤20、点击打开、安全错误降级）；既有条目列表按 `updated_at` 倒序展示最近更新条目（不新增独立「最近条目」区块）；F2a：群消息句柄/链接格式规范 M1–M5（`ctx://` 只作纯文本或行内代码、绑定事项用原生 item 链接、1 证据句柄 + 1 绑定 item 链接预算豁免、模板反引号修复）与配套协议技能 2.2.0 规范引用（orca-bots-group 仓库同步更新，运行态投影另立 F2b），并同步 README/手册/技能文档；本版本不扩展 MCP 8 工具、CLI 6 白名单或 schema。
- **v0.9.0**：D2 Hub 一致性与备份治理——新增只读 `scripts/hub-doctor.mjs`（`integrity` / `fts_drift` / `fts_smoke` / `authors` / `ssot_caps` / `storage_meta` / `backups` 7 项检查，支持 `--deep` 私有副本 FTS integrity-check，退出码 0/1/2）与 `backupDatabase` / `scripts/hub-backup.mjs`（快照 `VACUUM INTO` 单文件备份、0600 + `.sha256` 侧车、默认保留最近 7 份）；运行态记录：hub 文件权限收紧至 0600，并以单事务补插缺失 FTS 行 / 清理孤儿行（不改 schema / SSOT，不扩展 MCP 8 工具或 CLI 6 白名单）。
- **v0.8.0**：D1+D4 上下文健康与成本治理——`metricBasis` 区分单回合峰值 / 会话均值 / 混合 / 无样本，`MetricsTab` 新增按日缓存坍塌告警 Callout，并支持策略文件自定义 `largeWindowAutoCompactPct`（代码默认仍为 35）。

> 实测数据与已知边界见 [实测验证摘要](docs/validation-summary.md)（8 工具 MCP 固定顺序清单、多运行时协作压测与自动化门禁覆盖）。

---

## 环境要求

- **Node.js >= 24**（需支持内置 `node:sqlite` 与 FTS5；自动探测 PATH 与 nvm / fnm / mise / volta / asdf / nodenv / n / scoop / winget / Chocolatey，也可通过 `BOTS_CONTEXT_HUB_NODE_PATH` 显式指定）。若本机未安装独立 Node 24+，插件会自动探测并验证 Orca 内置 Electron（通过 `ELECTRON_RUN_AS_NODE=1` 回退运行）。
- **Orca >= 1.4.248**（支持 `statusBarItems` Keep-Warm 自检、加载侧边栏插件与运行 `orca plugin` 门禁命令）。
- **跨平台 SQLite 只读快照**：默认 WAL 与非 WAL（5 种回滚日志模式）均使用内置 `node:sqlite` 完成隔离快照读取，无需 `/usr/bin/python3`，支持 Linux / macOS / Windows。
- **Skill 治理写操作**：采用跨文件系统可移植的原子 `mkdir` 锁目录；独占目录发布须在同一卷内完成，Windows 目录别名统一使用 `junction`（无需 Developer Mode 或 PowerShell 探测）。不支持稳定 inode（`ino === 0`）的卷在只读盘点中显式标为 `UNSUPPORTED_FILESYSTEM`，写操作安全拦截。
- **Windows 11 适配与验收（Node 24.16.0 / Orca 1.4.316）**：
  - 只读快照临时目录在 Windows 落于用户私有 `%TEMP%\.tmp-snapshots`（若 `BOTS_CONTEXT_HUB_HOME` 已存在则使用其 `.tmp-snapshots`），关闭快照时清理 `context-hub-read-*` 子目录并在父目录为空时回收 `.tmp-snapshots`，不在源数据库目录创建临时目录；
  - `hub-doctor` 的 `storage_meta` 不再把 Windows 合成的 `stat.mode` 位（0666/0444）当作 POSIX 权限判断，报告显式记录 `permission_check: "skipped_windows_acl"`、`permission_checked: false`、`acl_checked: false`，POSIX 下 644 过宽告警保持有效；
  - `backupDatabase` 在并发写入造成 `DB_UNSTABLE` / `SNAPSHOT_BUSY` 时在 8s 预算内抖动重试只读快照获取，不修改源 DB / WAL / `-shm`；
  - 无 Windows symlink 特权时，目录符号链接测试改用 `junction`，无法创建 reparse/文件 symlink 的子断言按平台跳过并用只读的非目录路径继续验证 fail-open。

---

## 目录结构

```text
bots-context-hub/                # 独立公开仓库根（github.com/lixeo/bots-context-hub）
├── mcp/
│   ├── store.mjs                # 共享纯 ESM SQLite 存储层薄门面（委托 mcp/store/）
│   ├── store/                   # constants / errors / text / snapshot / entries / search / ssot / client
│   ├── store.d.mts              # 供 src/ 复用的 ESM TypeScript 类型声明
│   ├── shim-runtime.mjs         # 稳定 Shim 生成器、runtime-pointer.json 校验与平台 userData 解析
│   ├── shim-runtime.d.mts       # shim-runtime.mjs 类型声明
│   ├── skills-store.mjs         # 三层 Skill 治理存储层薄门面（委托 mcp/skills/）
│   ├── skills/                  # constants / args / locks / paths / metadata / package / catalog / manifest / inventory / vault-ops / bot-projection / maintenance / content / discipline
│   ├── skills-store.d.mts       # skills-store.mjs 的 ESM TypeScript 类型声明
│   ├── skill-publish.mjs        # 跨平台同卷独占目录移动原语
│   ├── cli.mjs                  # 子 Worker 六个只读命令（支持直接执行与 shim 同进程 import）
│   ├── read-tools.mjs           # CLI 与 MCP 共用的只读分发
│   ├── server.mjs               # 纯标准库 JSON-RPC 2.0 Stdio MCP Server 薄入口门面（委托 mcp/server/，8 个固定顺序工具）
│   ├── server/                  # definitions / errors / dispatch / response-fit / jsonrpc / framing / stdio
│   ├── tool-output-guard.mjs    # 零依赖 Claude Code PostToolUse Bash 大输出外置裁剪脚本（fail-open，保头+报错行+尾+全文路径）
│   ├── tests/helpers.mjs        # MCP 测试共享辅助（非 .test. 文件）
│   └── *.test.mjs               # store / server / server.stdio / tool-output-guard / skills.vault / skills.governance / cli / shim 测试
├── src/
│   ├── protocol.ts              # Panel <-> Worker 请求类型契约（含 Groups 总控、上下文护栏与健康诊断、按 Bot/Group Token 归因）
│   ├── protocol-groups.ts       # v0.6.0 Groups 总控与按 Bot/Group Token 归因类型定义
│   ├── protocol-guard.ts        # v0.10.0 运行时上下文护栏与缓存/膨胀健康诊断类型定义
│   ├── hub-input.ts             # 面板/Worker 共用只读 ctx:// 句柄与搜索词校验规则
│   ├── plugin-paths.ts          # 全局单点插件根目录与运行时路径解析
│   ├── rpc-actions.ts           # 31 个 Panel <-> Worker RPC 线协议名称常量单一真源
│   ├── platform.ts              # 跨平台路径、Node 24+ sqlite/FTS5 能力探针、Electron 回退与 Windows .cmd 包装
│   ├── migration.ts             # Shim/指针同步与 bot-tools.json 原子迁移/回滚薄门面（委托 src/migration/）
│   ├── migration/               # shim-sync / bot-tools
│   ├── worker.ts                # trusted-worker 兼容薄门面（委托 src/worker/）
│   ├── worker/                  # orca-db / groups / group-apply / bot-metrics / context-guard / tool-guard-install / context-health / runtime / orca-cli / commands / hub-overview / usage / soul / compliance / skill-preview / skills / migration-actions / keep-warm / register
│   ├── panel.tsx                # 4 标签 Orca components 侧边栏面板薄入口门面（委托 src/panel/）
│   ├── panel/                   # state / format / *-actions / setup / Panel / tabs/* / components/*
│   ├── panel.check.ts           # orca plugin check 场景（loaded / empty / error）
│   └── tests/                   # helpers / panel-helpers 与 worker.*.test.ts / panel.*.test.tsx
├── scripts/
│   ├── check-structure.mjs      # 零依赖结构门禁（单文件 ≤ 800 行、0 循环依赖、严格单向分层）
│   ├── check-structure.test.mjs # 结构门禁负测与词法边界回归测试
│   ├── hub-backup.mjs           # 快照备份 / 保留清理 CLI（0600 + sha256 侧车，默认保留 7 份）
│   ├── hub-backup.test.mjs      # hub-backup 测试
│   ├── hub-doctor.mjs           # 只读 hub 巡检（7 项检查，JSON / exit 0/1/2，--deep）
│   └── hub-doctor.test.mjs      # hub-doctor 测试
├── skills/
│   └── bots-group-context-discipline/
│       └── SKILL.md             # L1 通用群聊协作模板（角色字数硬预算、发群四项硬闸门、SSOT 模板、证据落盘与 /compact 指引）
├── docs/
│   ├── bots-group-l1-l2-playbook.md  # L1+L2 治理手册
│   └── validation-summary.md         # 去敏实测数据与已知边界
├── LICENSE                      # MIT License
├── orca-plugin.json             # Orca 插件清单（v0.10.0，trusted-worker，capabilities: []，含 hub-status 状态栏与 agent.launch.before 护栏钩子）
└── tsconfig.json
```

---

## 核心能力

### 派工速查 · 父 Bot 写，子 Worker 只读

父 Bot 通过 `ctx_put` 发布证据，传递句柄、章节和验收标准。显式 `author_bot` 优先，省略时保留已有作者。记录无作者时可用可信进程环境 `BOTS_CONTEXT_HUB_DEFAULT_AUTHOR` 补全，仅作归因，不授予权限。仍缺作者会收到 `metadata_warnings: ["AUTHOR_BOT_MISSING"]`。首建 SSOT 用 `expected_version: 0` 并填写 `goal`，最终目标为空时回执含 `SSOT_GOAL_MISSING`。这两类提示均表示写入成功，无需重试。

无私有 MCP 时，在 Tab 3 点击「查看 Worker 命令（仅用于本机复制）」，只向同机子 Worker 提供该命令。**严禁无 MCP 的 Bot 或子 Worker 直接 `import ContextHubStore` 或直接打开 `hub.sqlite` 文件**，所有只读查询必须经由 `mcp/cli.mjs` 的 6 项只读子命令完成。加载审计时不会返回本机路径。若 Node 24+ 或对应的 `mcp/cli.mjs` 未通过校验，按面板提示修复后刷新。以下为 POSIX Shell 示例，PowerShell 使用 Tab 3 生成的 `& '…' '…'` 前缀。将示例 ID 换成搜索结果中的 `skill_id`。

```sh
'/abs/node' '/plugin/mcp/cli.mjs' index --scope release --limit 5 --offset 0
'/abs/node' '/plugin/mcp/cli.mjs' search '水印 验收' --scope release --offset 0
'/abs/node' '/plugin/mcp/cli.mjs' get 'ctx://release/report' --section 2 --offset 0 --max-chars 2000
'/abs/node' '/plugin/mcp/cli.mjs' ssot-get release --list-offset 0 --list-limit 20
'/abs/node' '/plugin/mcp/cli.mjs' skill-search 'review' --source vault --category pstack-workflow --limit 10 --offset 0
'/abs/node' '/plugin/mcp/cli.mjs' skill-get review --source vault --section 1
'/abs/node' '/plugin/mcp/cli.mjs' skill-get review --ref references/guide.md
```

用 `-h` 或 `--help` 查看参数。成功时查询结果为 JSON，失败时退出码非零并在 stderr 返回结构化错误（包含动作化诊断：候选句柄、章节目录与参数范围提示）。两个技能命令不打开 SQLite。父子进程如使用自定义库或 Vault，应使用相同的路径配置。

CLI、Tab 1 和 L3 的 SQLite 只读连接只打开私有临时快照（Windows 落于用户私有 `%TEMP%\.tmp-snapshots`；若 `BOTS_CONTEXT_HUB_HOME` 已存在则落于其 `.tmp-snapshots`；关闭连接即清理临时子目录并在空目录时回收 `.tmp-snapshots`）。主库与 WAL 文件合计上限为 256 MiB。WAL 与 5 种非 WAL 回滚日志模式均通过 Node 24+ 子进程内置 `node:sqlite` 执行 `VACUUM INTO` 完成跨平台隔离快照，不依赖 `/usr/bin/python3`。若运行时缺少 `node:sqlite` 返回 `SNAPSHOT_UNSUPPORTED`；临时目录不可写或磁盘 I/O 失败返回 `SNAPSHOT_IO_ERROR`。文件变化或锁冲突时最多尝试三次；`backupDatabase` 在并发写入期间对 `DB_UNSTABLE` / `SNAPSHOT_BUSY` 在 8s 预算内抖动重试。遇到 `ROLLBACK_JOURNAL_ACTIVE` 或 `SNAPSHOT_BUSY` 请等待写事务结束后重试。

### 1. MCP 工具（`mcp/server.mjs`）

默认数据库路径为 `~/.orca/context-hub/hub.sqlite`，可通过环境变量 `BOTS_CONTEXT_HUB_DB` 覆盖：

- `ctx_put`：按 Unicode 码点与 Schema 一致校验参数，写入/更新文档并返回稳定精简回执（含短句柄 `ctx://<scope>/<key>` 与字节预算裁剪后的章节目录），确保已提交写入永不事后超限。
- `ctx_index`：支持 `scope` / `limit` / `offset` 分页并按字节预算裁剪，直接复用已存储的 `sections_json` 统计章节数（不加载正文重解析），返回 `has_more` 与 `next_offset`。
- `ctx_get`：按 `ctx://<scope>/<key>`、1-based 整数章节号或字符串标题关键词（字符串始终按标题匹配）或字符偏移分页拉取；文档 `> 8192` 字符且未传 `section` / `offset` / `max_chars` 且 `full !== true` 时默认返回前 `4096` 字符智能预览 + 完整章节目录 TOC（`smart_toc_preview: true`），传 `full: true` 可放行单次上限；受 16 KiB UTF-8 字节上限约束，遇 `NOT_FOUND` / `SECTION_NOT_FOUND` 返回候选句柄与有效目录；UTF-16 代理对安全，预算不足返回结构化 `BUDGET_TOO_SMALL`。
- `ctx_search`：FTS5 + 多词 AND 字面混合检索，支持中文空格多词（如 `水印 验收`）、英文子串、精确 `ctx://scope/key` 句柄置顶及相关性优先排序（精确句柄 > 标题 > 摘要 > 正文），支持 `offset` 分页并返回 `total_count` / `has_more` / `next_offset` 及 ≤ 400 字符上下文片段。
- `ctx_ssot_get`：读取指定 scope 的真理单；未显式传入 `list_offset` 时在 18 KiB 预算内**优先保留最新条目**（tail 窗口，数组内仍保持时间正序，并公平保留 `open_questions` 与 `constraints`）；响应保留全部既有顶层字段并新增按列表分页元信息 `lists: { decisions, constraints, open_questions }`，任意截断或越界均准确反映 `truncated_by_budget`。
- `ctx_ssot_patch`：强制要求非负安全整数 `expected_version`（首次创建传 `0`）的乐观锁更新，冲突时返回结构化 `VERSION_CONFLICT`；兼容历史超 100 项旧 SSOT 允许单调缩减清理。
- `skill_search`（固定列于工具表末尾）：跨 Vault 与 Global 技能目录执行英文词项 + 中文/CJK 字面混合检索（支持 `*` 枚举），支持 `source`（`all`/`vault`/`global`）、`category`、`limit`（1..10）与 `offset` 分页，返回 `total` / `offset` / `has_more` / `next_offset` / `truncated`，仅返回紧凑元数据摘要，绝不泄露全文。
- `skill_get`（固定列于工具表末尾）：按 `skill_id` 从 Vault 或 Global 按需分段读取 `SKILL.md` 或受严格路径与物理 `realpathSync` 边界保护的 `references/<rel>.md`，复用 CommonMark 章节切分与 UTF-16 代理对安全截断（预算不足返回 `BUDGET_TOO_SMALL`）。

### 2. 侧边栏面板（`src/panel.tsx`）

- **权限与安全红线**：`orca-plugin.json`（v0.10.0）保持 `execution: "trusted-worker"` 与 `capabilities: []`、零 npm 运行时依赖，包含 `hub-status` Keep-Warm 状态栏与 `agent.launch.before`（`onError: "pass"`）运行时源头护栏钩子。严格数据隐私边界：只读本地 Orca SQLite 与用量元数据时，绝不读取对话/消息正文（含 `bot_group_sidebar.latest.text`）、`SOUL.md`、`MEMORY.md` 或凭据。针对 Orca 280px 默认右侧栏，面板采用紧凑 `Box` + 2×2 KPI 栅格 + 首屏零长文案与单行短徽标排版；四大标签精简为两字短词「群组（默认） / 用量 / 技能 / 知识」，旧持久化 `compliance` 标签自动兼容映射至 `groups`。
- **Tab 1 · 群组（默认首屏）**：只读聚合本地 `orchestration.db`（`bot_groups`、`bot_group_sidebar.sidebar_order`、`tasks`、`worker_dispatches`、`dispatch_contexts`）、`bot-items.sqlite`（严格按 `chat_id` 反查 Group Items 与 `item_links`）与 `agent-session-domain.db`（仅推断活跃时间戳与未完成轮次计数，显式标注 `inferred`）。支持跨群切换、成员状态与多群共用标牌、整组规则对齐 Dry-Run 预览与逐 Bot 原子确认（「单 Bot 原子，跨 Bot 逐项回报」，绝不修改 `SOUL.md` 或远端/未选中 Bot）；底部默认折叠「未归组与高级运维」，完整保留单 Bot 迁移/回滚/自动开关/Worker CLI/增量接入能力。
- **Tab 2 · 用量**：首屏呈现 2×2 KPI 栅格、紧凑「上下文护栏」档位与 Claude `PostToolUse` 钩子一键预览安装/卸载区（`balanced` / `aggressive` / `off`；对 200k 模型自动防误压，仅 1M/deepseek 窗口注入 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`），以及紧凑「群组用量」「Bot 用量」行；自动识别低缓存命中异常 Bot（`<80%`）、缓存坍塌日（Claude `dailyAggregates` 按日跨 project/model 行汇总：`turnCount >= 100` 且 `cacheReadRatio < 0.75` 或 `zeroCacheReadTurnCount / turnCount >= 0.15`）与高膨胀会话（`>250k` / `>500k`，按实际口径标注为单回合峰值或会话均值）并入 `口径与告警` 折叠提醒。通过 `agent-session-domain.db` 的 `providerHandleChain` 将 Claude / Codex / Pi（仅读 `message.usage` 元数据）精确归因至 Bot 与 Group，Antigravity 与缺失来源诚实标注盲区绝不虚报。
- **Tab 3 · 技能** 与 **Tab 4 · 知识**（顶部提供按当前选中群组匹配 Scope 快捷切换入口）：保持 2×2 KPI + 紧凑行 + 渐进披露布局与完整治理能力。
  - 默认别名追踪根对齐 Orca `1.4.311` 全部 11 个受管 provider 全局根及 OpenCode / Muse / Hermes / DSH / Qwen / Codex / Gemini / Droid / Pi / OMP / Qoder / Prime Agent / Copilot 等运行时根（严格排除 `~/.agents/skills` 与 workspace 根）。
  - 「同步纪律」一键刷新：当已安装插件携带的 `skills/bots-group-context-discipline/SKILL.md` 更新时，状态栏与 **Tab 3 · 技能** 的「同步纪律」提示预览差异（旧→新哈希与受影响 Bot），确认后通过两阶段 Vault 事务更新 Vault 并同步刷新所有受管活跃已投影 Bot（全程绝不修改 `SOUL.md`）。前提是已安装携带新版内置 SKILL.md 的插件（仅改仓库文件不改变运行态），否则预览仍显示已是最新；未登记的手工同名副本不会被自动覆盖。
  - 按分类与 ID 或名称前缀筛选，分组选取或取消，跨筛选保留选择并显示隐藏数量。对被活跃 Bot 投影或角色 Profile 引用的全局技能标注「受引用保护」并默认排除出批量一键勾选。即时估算剩余项和每轮元数据节省。核对实际可归档数、已核验别名与冲突后再确认。预览令牌五分钟内单次有效。勾选变化、刷新或生成新预览时，Worker 会作废旧令牌。
  - **可辨识目标选择与防误投**：下拉与 Dry-Run 预览均展示真实 Bot 名称、目录名与稳定注册表 ID（如 `Builder-Bot (builder · <bot-id>)`）；切换目标 Bot 时自动同步其已保存的 Profile，未分配时显式留空不再静默固定为 `builder`；预览前即展示各 Profile 的期望技能与缺失技能源（如 `plan` / `blast-radius` / `benchmark-checklist`）。
  - **三层治理模型**：Tier 0 全局核心（≤12 健康 / 13–30 提醒 / >30 超标）、Tier 1 Bot 角色受管实目录副本投影（`<botDir>/skills/<skill-id>/` + `.orca-skill-managed.json`，兼容 Windows Antigravity `agy`）、Tier 2 `~/.orca/skill-vault` 归档和预览后还原。还原核验文件相对路径、字节与完整目录树，包括空目录，并重建已登记且可核验的别名。权限、ACL、所有者和时间戳不在指纹范围内。
  - **Vault 来源准入**：还原和 Bot 投影都要求归档时保存的带版本整树指纹。缺少历史指纹的条目会在写入预览中显示阻塞。只有能用可信的独立全局对照包核验历史摘要和现有整树时，才可预览并确认迁移。
  - **恢复与旧记录**：面板可预览续做、清扫已提交操作的私有副本，或退出无法继续的事务。退出时只在原位空闲且归属和整树指纹均可核验时恢复原副本，并保留公开包、别名和待人工核对的记录。磁盘操作失败和进程中断可重试，断电耐久未承诺。
  - **角色 Profile 模板**：内置 `group-common`、`lead`、`researcher`、`builder`、`reviewer`、`verifier`（支持 `<vault>/profiles.json` 覆盖），遇到未托管同名手工技能自动拒绝覆盖并报告冲突。
  - **隔离环境变量**：支持 `BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR`、`BOTS_CONTEXT_HUB_ALIAS_DIRS`、`BOTS_CONTEXT_HUB_SKILL_VAULT`、`BOTS_CONTEXT_HUB_BOTS_DIR` 覆盖全部路径。

---

## 跨平台安装与挂载

### 1. 安装 L1 配套 Skill 与条款

1. 将 [skills/bots-group-context-discipline/SKILL.md](skills/bots-group-context-discipline/SKILL.md) 复制到 `~/.agents/skills/bots-group-context-discipline/SKILL.md`（或目标 Bot 的 `~/.orca/bots/<bot-name>/skills/bots-group-context-discipline/SKILL.md`）。
2. 参考 [L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md) 将标准条款追加到各 Bot 的 `~/.orca/bots/<bot-name>/SOUL.md`。

### 2. 原生安装与更新 Orca 侧边栏插件

本仓库已独立公开于 `https://github.com/lixeo/bots-context-hub`，直接支持 Orca 原生 Git 安装与更新（派生安装身份 `lixeo.bots-context-hub`，无需构建步骤）。

> Linux 外部终端请使用 `orca-ide`（避免误触发系统 `/usr/bin/orca` GNOME 屏幕阅读器；Orca 内置终端亦可用 `orca`）；macOS / Windows 使用 `orca`。

#### Linux

```bash
orca-ide plugin install lixeo/bots-context-hub
# 后续更新（挂载稳定 Shim 的 Bot 自动跟随，无需重挂）：
orca-ide plugin update lixeo.bots-context-hub
```

#### macOS / Windows

```sh
orca plugin install lixeo/bots-context-hub
# 后续更新：
orca plugin update lixeo.bots-context-hub
```

首次安装带 `trusted-worker` 的插件时，Orca 会返回审批指纹并提示附带 `--approve <fingerprint>` 重跑同一条安装命令。

> **从旧 `local.bots-context-hub` 迁移**：先安装 `lixeo/bots-context-hub` 并完成审批；打开侧边栏 **Tab 3 · 规范与接入**，勾选所有活跃 Bot 执行「一键迁移 / 接入至稳定 Shim」（验证全部 `attached_current (via=shim)`）后，再运行 `orca plugin uninstall local.bots-context-hub` 清理旧身份。Hub SQLite 与 Skill Vault 路径独立于插件 Key，迁移零数据丢失。

### 3. 为 Bot 挂载 Stdio MCP Server（推荐稳定 Shim）

批准启用插件后，Worker 会自动在 `~/.orca/context-hub/bin/` 写入零依赖稳定入口 `mcp-shim.mjs` 与 `cli-shim.mjs`。

- **推荐方式**：在侧边栏 **Tab 3 · 规范与接入** 勾选目标 Bot，点击「预览一键迁移 / 接入」核对 Diff 后确认执行（自动 `0600` 备份、支持一键撤销、新会话生效）。挂载到 `mcp-shim.mjs` 后，后续每次 `orca plugin update` 或回滚均自动跟随 Orca 原子维护的 `current` 指针，**永久无需手工重挂**。
- **命令行兜底**（可直接在 Tab 3 复制对应平台命令）：

```bash
# Linux（外部终端与 Orca 内置终端均可用）
orca-ide bot tools add "'<node24-absolute-path>' '$HOME/.orca/context-hub/bin/mcp-shim.mjs'" --name bots-context-hub --bot '<bot-id-or-name>' --environment local

# macOS
orca bot tools add "'<node24-absolute-path>' '$HOME/.orca/context-hub/bin/mcp-shim.mjs'" --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

```powershell
# Windows（PowerShell 5.1+）
orca bot tools add '''<node24-absolute-path>'' ''$HOME\.orca\context-hub\bin\mcp-shim.mjs''' --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

若本机无独立 Node 24+ 而回退到 Orca 内置 Electron，Tab 3 一键迁移会自动在 `bot-tools.json` 写入 `env: { ELECTRON_RUN_AS_NODE: "1" }`，兜底命令也会自动附带 `ELECTRON_RUN_AS_NODE=1` 前缀。

### 4. 多 Bot 群聊落地顺序建议

1. **安装并启用插件**：运行 `orca plugin install lixeo/bots-context-hub` 并审批，状态栏自动显示 `Hub` 健康状态，并自动落盘稳定 Shim。
2. **一键接入或迁移至稳定 Shim**：在 **Tab 3 · 规范与接入** 勾选参与群聊协作的活跃 Bot，预览并执行一键迁移/接入（新会话生效）；后续插件升级零手工重挂。
3. **投影 L1 技能与按需刷新**：在 **Tab 3 · 技能** 按角色模板投影受管副本（`l1Status === 'matched'` 即 L1 合规）；升级到携带新版内置纪律技能的插件后，在 **Tab 3 · 技能** 点击「同步纪律」（先预览差异 → 确认）同步更新 Vault 与受管活跃已投影 Bot（仅改仓库文件不会生效）。
4. **瘦身全局技能**：全局技能超标时，将低频非引用技能归档至 Vault 并通过 `skill_search` / `skill_get` 按需加载。

---

## 开发与门禁验证命令

在独立仓库根目录执行（Linux 外部终端将 `orca` 替换为 `orca-ide`）：

```sh
node scripts/check-structure.mjs --json
node --test --test-timeout=15000 mcp/*.test.mjs
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

其中 `node scripts/check-structure.mjs` 为零依赖结构门禁脚本（支持 `--json`），强制校验全仓单代码文件 `≤ 800` 行、相对导入 `0` 循环依赖、以及 `mcp/**` 与 `src/**` 严格单向分层边界（`src/**` 仅允许通过 `mcp/store.mjs`、`mcp/skills-store.mjs`、`mcp/shim-runtime.mjs` 顶层门面跨层导入）。

只读巡检：`node scripts/hub-doctor.mjs --json`（支持 `--deep` 在私有可写临时副本执行 FTS integrity-check；退出码 0=全 ok / 1=有 warn / 2=有 fail；不改 DB/备份/权限/schema）。

备份与保留清理：`node scripts/hub-backup.mjs --json`（默认备份目录 `backups/hub`，支持 `--db <path>`、`--backups-dir <path>`、`--retain <n>` 默认 7、`--no-prune`、`--help`；产物为 0600 单文件 + 0600 `.sha256` 侧车，退出码 0=成功 / 1=成功有告警 / 2=失败）。
