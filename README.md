# Bots Context Hub

面向 Orca 多 Bot / 多运行时协作的 **L1 + L2 + L3 上下文与 Token 治理套件**：

- **L1（群聊表达纪律）**：≤ 400 字群内微格式、`SOUL.md` 标准条款与通用协作 Skill（[SKILL.md](skills/bots-group-context-discipline/SKILL.md)）。
- **L2（会话与缓存护航）**：Prompt Cache 护航、`host-idle-compaction`、里程碑 `/compact` 与全局 Skills 瘦身（[L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md)）。
- **L3（共享上下文中枢）**：零第三方依赖的 **Stdio MCP Server** + **Orca `worker-panel` 只读侧边栏插件**，基于 **Node.js 24** 原生 `node:sqlite`（WAL + FTS5）与 `node:test`。

> 实测数据与已知边界见 [实测验证摘要](docs/validation-summary.md)（单测 9/9、插件测试 14/14；跨 Antigravity / Codex / Claude 三运行时 69K 行 Rust 实战群发压缩率 97.1%，MCP 工具固定开销 1,082 tokens）。

---

## 环境要求

- **Node.js >= 24**（需支持内置 `node:sqlite` 与 `node:test`；如本机同时安装多个 Node 版本，挂载 MCP 时请显式使用 Node 24 的绝对路径）
- **Orca >= 1.4.246**（用于加载侧边栏插件与运行 `orca plugin` 门禁命令）

---

## 目录结构

```text
bots-context-hub/
├── mcp/
│   ├── store.mjs                # 共享纯 ESM SQLite 存储层（WAL + busy_timeout + FTS5/字面混合检索 + SSOT 乐观锁 + CommonMark 章节切分）
│   ├── store.d.mts              # 供 src/worker.ts 复用的 ESM TypeScript 类型声明
│   ├── server.mjs               # 纯标准库 JSON-RPC 2.0 Stdio MCP Server（支持 2025-06-18 / 2024-11-05，严格 64 KiB 整帧预算与单 drain 背压）
│   └── server.test.mjs          # store.mjs 单元测试 + server.mjs 端到端 stdio、线帧预算、背压与并发冷启动回归测试
├── src/
│   ├── protocol.ts              # Panel <-> Worker 请求类型契约
│   ├── worker.ts                # 只读 trusted-worker（复用 mcp/store.mjs，本地日历用量聚合与合规体检）
│   ├── panel.tsx                # 3 标签 Orca components 侧边栏面板（零构建步骤，分页浏览与各 Tab 独立容错）
│   ├── panel.check.ts           # orca plugin check 场景（loaded / empty / error）
│   ├── worker.test.ts           # Worker 隔离目录单元测试（含 PowerShell 5.1 真实 argv 验证与本地午夜 7 天边界）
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

### 1. MCP 工具（`mcp/server.mjs`）

默认数据库路径为 `~/.orca/context-hub/hub.sqlite`，可通过环境变量 `BOTS_CONTEXT_HUB_DB` 覆盖：

- `ctx_put`：按 Unicode 码点与 Schema 一致校验参数，写入/更新文档并返回稳定精简回执（含短句柄 `ctx://<scope>/<key>` 与字节预算裁剪后的章节目录），确保已提交写入永不事后超限。
- `ctx_index`：支持 `scope` / `limit` / `offset` 分页并按字节预算裁剪，返回 `has_more` 与 `next_offset`（不返回全文）。
- `ctx_get`：按 `ctx://<scope>/<key>`、1-based 整数章节号或字符串标题关键词（字符串始终按标题匹配）或字符偏移分页拉取；UTF-16 代理对安全，预算不足以容纳下一个完整 Unicode 码点时返回结构化 `BUDGET_TOO_SMALL`（含 `min_required_chars`）。
- `ctx_search`：FTS5 与完整 Han（含扩展区 `𠀀`）/符号字面子串混合检索（按文档去重并优先字面精确命中），原始 UTF-16 偏移定位章节，返回 ≤ 400 字符上下文片段。
- `ctx_ssot_get`：读取指定 scope 的真理单（支持 `list_offset` / `list_limit` 分页与字节预算裁剪）。
- `ctx_ssot_patch`：强制要求非负安全整数 `expected_version`（首次创建传 `0`）的乐观锁更新，冲突时返回结构化 `VERSION_CONFLICT`；兼容历史超 100 项旧 SSOT 允许单调缩减清理。

### 2. 侧边栏面板（`src/panel.tsx`）

- **权限说明**：`orca-plugin.json` 使用 `execution: "trusted-worker"`（Worker 进程以当前宿主用户权限只读访问本地 SQLite、用量 JSON 与 Bot 配置文件），未申请任何额外的 `capabilities`（`capabilities: []`）。
- **Tab 1 · 上下文与 SSOT**：支持 Scope 切换、消失 Scope 自动回退全库、条目列表分批翻页（单 Scope >200 条全部可浏览）、章节预览、历史偏移栈无漂移翻页、异步乱序防护，以及切换/失败时立即清空旧态防止复制错句柄。
- **Tab 2 · Token 体检**：按本机本地日历（与 Orca `usage-calendar-range.ts` 对齐）只读聚合近 7 天 Claude / Codex 用量与缓存指标，拒绝不存在日期（如 `2026-02-30`），Claude 1h 缓存写按子集不重复累加，并检测 `~/.agents/skills` 全局技能数（> 30 给出瘦身提示）。
- **Tab 3 · 规范与接入**：仅扫描含合法对象 `bot.json` 的真实 Bot 目录，结合只读 `orca bot list --json` 区分当前活跃可挂载 Bot 与磁盘遗留目录，校验 `SOUL.md` 非注释/非围栏 Markdown 纪律标题与可读常规 `SKILL.md`，展示接入命令（仅展示，不自动执行）。

---

## 跨平台安装与挂载

### 1. 安装 L1 配套 Skill 与条款

1. 将 [skills/bots-group-context-discipline/SKILL.md](skills/bots-group-context-discipline/SKILL.md) 复制到 `~/.agents/skills/bots-group-context-discipline/SKILL.md`（或目标 Bot 的 `~/.orca/bots/<bot-name>/skills/bots-group-context-discipline/SKILL.md`）。
2. 参考 [L1+L2 治理手册](docs/bots-group-l1-l2-playbook.md) 将标准条款追加到各 Bot 的 `~/.orca/bots/<bot-name>/SOUL.md`。

### 2. 安装 Orca 侧边栏插件

在 Orca 插件管理中添加本地插件目录 `<repo-path>/bots-context-hub`（或将其链接/复制到 Orca 本地插件目录），无需构建步骤。

### 3. 为 Bot 挂载 Stdio MCP Server

先查询当前活跃 Bot ID 或名称：

```sh
orca bot list --environment local --json
```

#### Windows（PowerShell 5.1+）

在 Windows PowerShell 5.1 下使用外层单引号（内部转义 ASCII 与 Unicode 单引号 `'`/`‘`/`’`/`‚`/`‛`）保护参数边界，将 `<node24-absolute-path>` 替换为本机 Node 24 绝对路径，`<repo-path>` 替换为仓库路径，`<bot-id-or-name>` 替换为实时 Bot ID 或名称：

```powershell
orca bot tools add '\"<node24-absolute-path>\" \"<repo-path>\bots-context-hub\mcp\server.mjs\"' --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

#### macOS / Linux（POSIX Shell：bash / zsh）

```bash
orca bot tools add '"<node24-absolute-path>" "<repo-path>/bots-context-hub/mcp/server.mjs"' --name bots-context-hub --bot '<bot-id-or-name>' --environment local
```

独立运行 MCP Server 验证：

```sh
node bots-context-hub/mcp/server.mjs
```

---

## 开发与门禁验证命令

在仓库根目录执行：

```sh
node --test --test-timeout=15000 bots-context-hub/mcp/server.test.mjs
orca plugin validate bots-context-hub --json
orca plugin test bots-context-hub --json
orca plugin check bots-context-hub --json
```
