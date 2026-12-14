# Bots Context Hub

面向 Orca 多 Bot / 多运行时协作的 **L1 + L2 + L3 上下文与 Token 治理套件**：

- **L1（群聊表达纪律）**：≤ 400 字群内微格式、`SOUL.md` 标准条款与通用协作 Skill（[SKILL.md](skills/bots-group-context-discipline/SKILL.md)）。
- **L2（会话与缓存护航）**：Prompt Cache 护航、`host-idle-compaction`、里程碑 `/compact` 与全局 Skills 瘦身（[L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md)）。
- **L3（共享上下文中枢与三层 Skill 治理）**：零第三方依赖的 **Stdio MCP Server**（6 个 `ctx_*` + 2 个 `skill_*` 懒加载工具）+ **Orca `worker-panel` 侧边栏插件 v0.3.0**（默认只读、Dry-Run 预览确认后写入），基于 **Node.js 24** 原生 `node:sqlite`（WAL + FTS5）与 `node:test`。

> 实测数据与已知边界见 [实测验证摘要](docs/validation-summary.md)（单测 9/9、插件测试 14/14；跨 Antigravity / Codex / Claude 三运行时 69K 行 Rust 实战群发压缩率 97.1%，MCP 工具固定开销 1,082 tokens）。

---

## 环境要求

- **Node.js >= 24**（需支持内置 `node:sqlite` 与 `node:test`。Linux 若系统 `/usr/bin/node` 为旧版而 Node 24 由 nvm / fnm / mise / volta / asdf 管理，Tab 3 会自动跳过 Electron 宿主与 Node < 24 并定位 Node 24 绝对路径；也可通过环境变量 `BOTS_CONTEXT_HUB_NODE_PATH` 显式指定）
- **Orca >= 1.4.246**（用于加载侧边栏插件与运行 `orca plugin` 门禁命令）
- **Skill 治理写操作**使用支持硬链接与独占目录移动的文件系统。同一次目录发布或回收须在同一卷内完成。Windows 使用系统 PowerShell，Linux 使用 `/usr/bin/python3` 调用 `renameat2`，macOS 使用 `/usr/bin/ruby` 调用 `renamex_np`。原语不可用时停止该操作并保留可核验副本。只读盘点和 MCP 按需加载仍可使用。

---

## 目录结构

```text
bots-context-hub/
├── mcp/
│   ├── store.mjs                # 共享纯 ESM SQLite 存储层（WAL + busy_timeout + FTS5/字面混合检索 + SSOT 乐观锁 + CommonMark 章节切分）
│   ├── store.d.mts              # 供 src/worker.ts 复用的 ESM TypeScript 类型声明
│   ├── skills-store.mjs         # 三层 Skill 治理存储层（盘点分类、Vault 归档与无损回滚、角色 Profile 受管实副本投影、按需检索与分段读取）
│   ├── skills-store.d.mts       # skills-store.mjs 的 ESM TypeScript 类型声明
│   ├── skill-publish.mjs        # 跨平台同卷独占目录移动原语（Windows PowerShell / Linux renameat2 / macOS renamex_np）
│   ├── cli.mjs                  # 子 Worker 六个只读命令
│   ├── cli.test.mjs             # 洁净环境、活跃 WAL、只读连接与 Vault 验证
│   ├── read-tools.mjs           # CLI 与 MCP 共用的只读分发
│   ├── server.mjs               # 纯标准库 JSON-RPC 2.0 Stdio MCP Server（v0.3.0，8 个固定顺序工具，严格 64 KiB 整帧预算与单 drain 背压）
│   └── server.test.mjs          # store.mjs + skills-store.mjs + server.mjs 端到端全隔离测试
├── src/
│   ├── protocol.ts              # Panel <-> Worker 请求类型契约（含 Tab 4 Skill 治理 Dry-Run / Apply 协议）
│   ├── worker.ts                # trusted-worker（复用 mcp/store.mjs 与 mcp/skills-store.mjs，默认只读、确认后写入）
│   ├── panel.tsx                # 4 标签 Orca components 侧边栏面板（零构建步骤，含 Tab 4 Skill 治理与各 Tab 独立容错）
│   ├── panel.check.ts           # orca plugin check 场景（loaded / empty / error）
│   ├── worker.test.ts           # Worker 隔离目录单元测试（跨平台 bash/PowerShell 命令校验、Node 24 发现、本地午夜 7 天边界、重名遗留 Bot 识别与 Tab 4 去匿名化）
│   └── panel.test.tsx           # Panel 分页、消失 Scope 回退、失败清旧态与故障隔离测试
├── skills/
│   └── bots-group-context-discipline/
│       └── SKILL.md             # L1 通用群聊协作模板（400 字微格式、SSOT 模板、证据落盘与 /compact 指引）
├── docs/
│   ├── bots-group-l1-l2-playbook.md  # L1+L2 治理手册（SOUL.md 条款模板、Prompt Cache 护航、空闲压缩与全局 Skills 瘦身）
│   └── validation-summary.md         # 去敏实测数据与 3 项已知 P2 边界
├── orca-plugin.json             # Orca 插件清单（trusted-worker，capabilities: []）
└── tsconfig.json
```

---

## 核心能力

### 派工速查 · 父 Bot 写，子 Worker 只读

父 Bot 通过 `ctx_put` 发布证据，传递句柄、章节和验收标准。显式 `author_bot` 优先，省略时保留已有作者。记录无作者时可用可信进程环境 `BOTS_CONTEXT_HUB_DEFAULT_AUTHOR` 补全，仅作归因，不授予权限。仍缺作者会收到 `metadata_warnings: ["AUTHOR_BOT_MISSING"]`。首建 SSOT 用 `expected_version: 0` 并填写 `goal`，最终目标为空时回执含 `SSOT_GOAL_MISSING`。这两类提示均表示写入成功，无需重试。

无私有 MCP 时，在 Tab 3 点击「查看 Worker 命令（仅用于本机复制）」，只向同机子 Worker 提供该命令。加载审计时不会返回本机路径。若 Node 24+ 或对应的 `mcp/cli.mjs` 未通过校验，按面板提示修复后刷新。以下为 POSIX Shell 示例，PowerShell 使用 Tab 3 生成的 `& '…' '…'` 前缀。将示例 ID 换成搜索结果中的 `skill_id`。

```sh
'/abs/node' '/plugin/mcp/cli.mjs' index --scope release --limit 5
'/abs/node' '/plugin/mcp/cli.mjs' search '验收' --scope release
'/abs/node' '/plugin/mcp/cli.mjs' get 'ctx://release/report' --section 2 --offset 0 --max-chars 2000
'/abs/node' '/plugin/mcp/cli.mjs' ssot-get release
'/abs/node' '/plugin/mcp/cli.mjs' skill-search 'review' --source vault --limit 3
'/abs/node' '/plugin/mcp/cli.mjs' skill-get review --section 1
'/abs/node' '/plugin/mcp/cli.mjs' skill-get review --ref references/guide.md
```

用 `-h` 或 `--help` 查看参数。成功时查询结果为 JSON，失败时退出码非零并在 stderr 返回结构化错误。两个技能命令不打开 SQLite。父子进程如使用自定义库或 Vault，应使用相同的路径配置。

CLI、Tab 1 和 L3 的 SQLite 只读连接只打开私有临时快照，关闭连接时删除快照。主库与 WAL 文件合计上限为 256 MiB。默认 WAL 库无需 Python。Linux 和 macOS 读取非 WAL 库时，由系统 `/usr/bin/python3` 在 SQLite 共享锁内复核日志模式、检查回滚日志并复制主库，复制完成即释放锁。缺少锁支持或在其他平台读取非 WAL 库时返回 `SNAPSHOT_UNSUPPORTED`。文件变化或锁冲突时最多尝试三次。遇到 `ROLLBACK_JOURNAL_ACTIVE` 或 `SNAPSHOT_BUSY` 时，请等待写事务结束后重试。

### 1. MCP 工具（`mcp/server.mjs`）

默认数据库路径为 `~/.orca/context-hub/hub.sqlite`，可通过环境变量 `BOTS_CONTEXT_HUB_DB` 覆盖：

- `ctx_put`：按 Unicode 码点与 Schema 一致校验参数，写入/更新文档并返回稳定精简回执（含短句柄 `ctx://<scope>/<key>` 与字节预算裁剪后的章节目录），确保已提交写入永不事后超限。
- `ctx_index`：支持 `scope` / `limit` / `offset` 分页并按字节预算裁剪，返回 `has_more` 与 `next_offset`（不返回全文）。
- `ctx_get`：按 `ctx://<scope>/<key>`、1-based 整数章节号或字符串标题关键词（字符串始终按标题匹配）或字符偏移分页拉取；UTF-16 代理对安全，预算不足以容纳下一个完整 Unicode 码点时返回结构化 `BUDGET_TOO_SMALL`（含 `min_required_chars`）。
- `ctx_search`：FTS5 与完整 Han（含扩展区 `𠀀`）/符号字面子串混合检索（按文档去重并优先字面精确命中），原始 UTF-16 偏移定位章节，返回 ≤ 400 字符上下文片段。
- `ctx_ssot_get`：读取指定 scope 的真理单（支持 `list_offset` / `list_limit` 分页与字节预算裁剪）。
- `ctx_ssot_patch`：强制要求非负安全整数 `expected_version`（首次创建传 `0`）的乐观锁更新，冲突时返回结构化 `VERSION_CONFLICT`；兼容历史超 100 项旧 SSOT 允许单调缩减清理。
- `skill_search`（v0.2.0 新增，固定列于工具表末尾）：跨 Vault 与 Global 技能目录执行英文词项 + 中文/CJK 字面混合检索，支持 `source`（`all`/`vault`/`global`）、`category` 与 `limit`（1..10），仅返回紧凑元数据摘要与章节/附件标识，绝不泄露全文。
- `skill_get`（v0.2.0 新增，固定列于工具表末尾）：按 `skill_id` 从 Vault 或 Global 按需分段读取 `SKILL.md` 或受严格路径与物理 `realpathSync` 边界保护的 `references/<rel>.md`，复用 CommonMark 章节切分与 UTF-16 代理对安全截断（预算不足返回 `BUDGET_TOO_SMALL`）。

### 2. 侧边栏面板（`src/panel.tsx`）

- **权限与安全红线**：`orca-plugin.json`（v0.3.0）保持 `execution: "trusted-worker"` 与 `capabilities: []`、零 npm 运行时依赖；打开或刷新面板**默认只读**，所有归档/还原/投影写操作必须先通过 Dry-Run 预览并由用户点击确认按钮后才执行；绝不修改 `<botDir>/bot.json`、`<botDir>/.agents/skills`、`<botDir>/.claude/skills` 或未托管的手工技能目录；文件读取与打包严格校验常规文件且 `nlink === 1`，阻止符号链接与同卷硬链接越界。
- **Tab 1 · 上下文与 SSOT**提示缺 `goal` 的 Scope 和当前筛选内缺 `author_bot` 的文档数。支持 Scope 切换、消失 Scope 自动回退全库、条目列表分批翻页（单 Scope >200 条全部可浏览）、章节预览（章节失效时自动或一键回退全文）、历史偏移栈无漂移翻页、异步乱序防护，以及切换/失败时立即清空旧态防止复制错句柄。
- **Tab 2 · Token 体检**按本地日历聚合近七天 Claude / Codex 快照。优先看扫描完成时间，缺失时注明文件修改时间。超过 24 小时警示，超过 48 小时突出提示。保留旧记录与缺日，区分扫描关闭、失败、时间异常和近期无活动。刷新仅重读快照，请从 Orca 原生用量入口触发采集。
  - L3 独立按 UTC 日历日统计现存条目的首次创建和最近变更（含新建，同一键多次更新只保留最后一次）。总字符和指针净省按 JS UTF-16 计算，每篇扣除句柄、摘要和 32 字符，最低计零。另列作者分布、未标注数及 SSOT 状态。统计上限为 20,000 篇、200 位作者和 200 份 SSOT，超出时间或数量预算会提示，避免把部分结果当成总计。
- **Tab 3 · 规范与接入**按本机注册表 ID 读取 `bot tools`，重叠审计共享 3 个探测槽位，单个 Bot 最多等待 8 秒，每轮探测总预算 20 秒，缓存 15 秒，刷新时重新核验。无唯一磁盘目录时仍显示 MCP 结果，L1 与 SOUL 显示未知。Node 24+ 和 `mcp/server.mjs` 均通过校验后才可勾选缺 MCP 的活跃 Bot。点击「查看接入命令（仅用于本机复制）」后，插件复核所选 ID 和挂载状态，每个 Bot 生成一行命令。其他来源、异常配置和未知状态应人工检查。私有配置文件仅作提示。L1 单独显示受管匹配、手动安装、缺失、漂移或未知。缺失时可带目标跳到 Tab 4 预览，SOUL 标题仅作提醒。
- **Tab 4 · Skill 治理**
  - 按分类与 ID 或名称前缀筛选，分组选取或取消，跨筛选保留选择并显示隐藏数量。即时估算剩余项和每轮元数据节省。核对实际可归档数、已核验别名与冲突后再确认。预览令牌五分钟内单次有效。勾选变化、刷新或生成新预览时，Worker 会作废旧令牌。
  - **可辨识目标选择**：下拉与 Dry-Run 预览均展示真实 Bot 名称、目录名与稳定注册表 ID（如 `Builder-Bot (builder · <bot-id>)`），避免多 Bot 场景下误选目标。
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

### 2. 安装与更新 Orca 侧边栏插件（Monorepo 本地路径）

本插件位于 `plugings` monorepo 的子目录 `bots-context-hub/` 中。Orca 当前不支持直接安装 GitHub 子目录 URL（例如把 `/tree/main/bots-context-hub` 传入 `plugin install` 会将子目录路径误解析为分支名而失败）。请克隆仓库后按本地子目录安装与更新（无需构建步骤）。

> Linux 外部终端请使用 `orca-ide`（避免误触发系统 `/usr/bin/orca` GNOME 屏幕阅读器；Orca 内置终端亦可用 `orca`）；macOS / Windows 使用 `orca`。

#### Linux

```bash
git clone https://github.com/lixeo/plugings.git <local-plugings-dir>
orca-ide plugin install <local-plugings-dir>/bots-context-hub
# 后续更新：
git -C <local-plugings-dir> pull
orca-ide plugin install <local-plugings-dir>/bots-context-hub
```

#### macOS / Windows

```sh
git clone https://github.com/lixeo/plugings.git <local-plugings-dir>
orca plugin install <local-plugings-dir>/bots-context-hub
# 后续更新：
git -C <local-plugings-dir> pull
orca plugin install <local-plugings-dir>/bots-context-hub
```

首次安装带 `trusted-worker` 的插件时，Orca 会返回审批指纹并提示附带 `--approve <fingerprint>` 重跑同一条安装命令。

### 3. 为 Bot 挂载 Stdio MCP Server

先查询当前活跃 Bot ID 或名称（也可直接在侧边栏 **Tab 3 · 规范与接入** 勾选确认缺 MCP 的 Bot 并复制增量接入命令）：

```bash
# Linux（外部终端与 Orca 内置终端均可用）
orca-ide bot list --environment local --json

# macOS / Windows
orca bot list --environment local --json
```

#### Linux（POSIX Shell：bash / zsh）

Linux 下若通过 nvm / fnm / mise / volta 管理 Node 24，切勿使用系统自带的旧版 `/usr/bin/node`（如 v18/v20）或 Electron 宿主路径，应使用 Node 24 的绝对路径（如 `~/.nvm/versions/node/v24.x.y/bin/node`）。Tab 3 在 Linux 上默认生成 `orca-ide` 命令（避免在 Ubuntu/Debian 外部终端误触发 `/usr/bin/orca` GNOME 屏幕阅读器；Orca 内置终端同样支持 `orca-ide` 或 `orca`）：

```bash
orca-ide bot tools add "'<node24-absolute-path>' '<local-plugings-dir>/bots-context-hub/mcp/server.mjs'" --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

#### macOS（POSIX Shell：bash / zsh）

```bash
orca bot tools add "'<node24-absolute-path>' '<local-plugings-dir>/bots-context-hub/mcp/server.mjs'" --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

#### Windows（PowerShell 5.1+）

在 Windows PowerShell 5.1 下使用外层单引号（内部转义 ASCII 与 Unicode 单引号 `'`/`‘`/`’`/`‚`/`‛` 及路径引号/尾部反斜杠）保护参数边界，将 `<node24-absolute-path>` 替换为本机 Node 24 绝对路径，`<local-plugings-dir>` 替换为仓库路径，`<bot-id-or-name>` 替换为实时 Bot ID 或名称：

```powershell
orca bot tools add '''<node24-absolute-path>'' ''<local-plugings-dir>\bots-context-hub\mcp\server.mjs''' --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

独立运行 MCP Server 验证：

```sh
"<node24-absolute-path>" "<local-plugings-dir>/bots-context-hub/mcp/server.mjs"
```

### 4. 多 Bot 群聊落地顺序建议

1. **安装插件并自检**：安装本地目录后打开侧边栏 **Tab 3 · 规范与接入**，确认已识别本机 Node 24 运行时及实时活跃 Bot 列表。
2. **挂载 L3 MCP**：复制 Tab 3 生成的单 Bot 或批量 `orca bot tools add` 命令，按需为参与群聊协作的活跃 Bot 挂载 `bots-context-hub`。
3. **投影 L1 技能并瘦身全局技能**：在 **Tab 4 · Skill 治理** 中核对真实 Bot 名称、目录与 ID，先预览 Dry-Run Diff，再按 `group-common` / `lead` / `researcher` / `builder` / `reviewer` / `verifier` 投影受管副本；如全局技能超标，可将低频技能归档至 Vault 并通过 `skill_search` / `skill_get` 按需加载。
4. **补齐 `SOUL.md` 纪律条款**：参考 [L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md) 为目标 Bot 追加 `## 群聊上下文与 Token 纪律` 标题条款，在 Tab 3 刷新确认全部目标 Bot 达到合规。

---

## 开发与门禁验证命令

在仓库根目录执行（Linux 外部终端将 `orca` 替换为 `orca-ide`）：

```sh
node --test --test-timeout=15000 bots-context-hub/mcp/server.test.mjs bots-context-hub/mcp/cli.test.mjs
orca plugin validate bots-context-hub --json
orca plugin test bots-context-hub --json
orca plugin check bots-context-hub --json
```
