# Bots Context Hub 实测验证摘要（去敏版）

本文档记录 `bots-context-hub`（L1 + L2 + L3 套件）在工程门禁与跨运行时实战中的去敏实测结果及已知 P2 边界，便于公开复用与验收对照。

---

## 一、架构与实现基线

- **零第三方运行时依赖**：完全基于 **Node.js 24** 原生 `node:sqlite`（WAL 模式 + `busy_timeout` + FTS5 全文索引）与 `node:test` 实现，零 SQLite schema 迁移（保持 `PRAGMA user_version = 0`），无需 `npm install` 或原生 C++ 编译链。
- **共享存储层与稳定 Shim**：MCP Server（`mcp/server.mjs`，v0.10.0，8 个固定顺序工具，含 `ctx_get` >8 KiB 智能按段 TOC 预览）、零依赖 Claude `PostToolUse` 裁剪脚本（`mcp/tool-output-guard.mjs`）、只读 CLI（`mcp/cli.mjs`，6 项只读白名单，支持同进程 `import()`）与 Orca 侧边栏插件 Worker（`src/worker.ts` + `src/platform.ts` + `src/migration.ts`）共用纯 ESM 存储模块 `mcp/store.mjs`、`mcp/skills-store.mjs` 与 `mcp/shim-runtime.mjs`。稳定入口 `~/.orca/context-hub/bin/{mcp-shim.mjs,cli-shim.mjs}` 跨版本自动跟随 Orca `current` 指针。
- **最小权限模型**：`orca-plugin.json`（v0.10.0）保持 `execution: "trusted-worker"`、`capabilities: []`、`engines.orca: ">=1.4.248"`（支持 `hub-status` Keep-Warm 状态栏与 `agent.launch.before` fail-open 源头护栏钩子），常规审计与用量 DTO 零宿主私有绝对路径泄露，只读聚合群组与用量元数据时绝不读取消息正文、`SOUL.md`、`MEMORY.md` 或凭据。四大面板（`群组` / `用量` / `技能` / `知识`）针对 280px 默认窄侧栏采用紧凑 `Box` + 2×2 KPI 栅格 + 首屏零长文案 + `triggerKey` 边缘触发折叠架构。
- **去 Python 化全平台兼容**：非 WAL 回滚日志模式通过 Node 24+ 内置 `node:sqlite` 子进程 `VACUUM INTO` 完成只读隔离快照，不依赖 `/usr/bin/python3`，支持 Linux / macOS / Windows；无独立 Node 24+ 时经能力探针验证后可回退至 Orca 内置 Electron（`ELECTRON_RUN_AS_NODE=1`）。

---

## 二、自动化门禁实测结果

| 门禁命令 | 实测结果 | 覆盖要点 |
| --- | --- | --- |
| `node scripts/check-structure.mjs --json` | **exit 0（0 violations）** | 全仓代码文件 `≤ 800` 行、相对导入/导出 0 循环依赖、`mcp/**` 与 `src/**` 严格单向分层与顶层门面边界 |
| `node --test --test-timeout=15000 mcp/*.test.mjs scripts/*.test.mjs` | **全绿（0 fail, 0 skipped）** | `store.mjs` 全模式无 Python 回滚快照与 WAL 隔离、`skills-store.mjs` 多运行时别名根与 `mkdir` 锁、L1 纪律技能门禁、8 工具 MCP Stdio 端到端、`shim-runtime.mjs` 升级跟随及结构门禁词法边界 |
| `orca plugin validate . --json` | **exit 0，`valid: true`** | 清单 v2 校验（`version: 0.10.0`、`engines.orca: ">=1.4.248"`、`license: "MIT"`、`capabilities: []`、`statusBarItems`、`hooks: [agent.launch.before]`） |
| `orca plugin test . --json` | **全绿（0 fail, 0 skipped）** | `mcp/*.test.mjs`（含 `tool-output-guard.test.mjs`）+ `scripts/*.test.mjs` + `src/tests/worker.*.test.ts`（含 `worker.context-guard.test.ts`）+ `src/tests/panel.*.test.tsx`（含 `panel.v070.test.tsx`） |
| `orca plugin check . --json` | **`ok: true`，3/3，0 issues / 0 warnings** | 侧边栏面板 `loaded` / `empty` / `error` 三态场景渲染检查 |
| `orca plugin types .` + `tsc --noEmit` | **0 errors** | 严格 TypeScript 类型检查 |

---

## 三、跨三运行时实战数据（69K 行 Rust 工作区）

在跨 **Antigravity / Codex / Claude** 三种运行时协作分析一个约 **69K 行 Rust 代码** 的真实工作区任务中，启用 L1 群聊 400 字微格式 + L3 `bots-context-hub` 共享中枢后的实测统计：

| 指标 | 实测值 | 说明 |
| --- | --- | --- |
| 实战代码库规模 | ~69,000 行 Rust | 多模块跨文件分析与协作评审 |
| 入库报告数量 | 7 份完整报告 | 通过 `ctx_put` 写入共享 SQLite 中枢 |
| 入库总字符量 | **50,680 字** | 完整证据、代码定位与详细推理留存在 L3 |
| 群内同步总字符量 | **1,460 字** | 遵循 L1 微格式，仅广播结论、影响、阻塞与 `ctx://` 句柄 |
| 群聊文本压缩率 | **97.1%** | $(50680 - 1460) / 50680 \approx 97.12\%$，显著降低多 Bot 广播上下文膨胀 |
| MCP 工具清单 | **8 工具固定顺序** | 6 个 `ctx_*`（`ctx_put` / `ctx_index` / `ctx_get` / `ctx_search` / `ctx_ssot_get` / `ctx_ssot_patch`）+ 2 个 `skill_*`（`skill_search` / `skill_get`）；v0.1 阶段 6 工具基线固定 Schema 开销实测 1,082 tokens |

> 结论：在多份长报告协作场景下，8 工具 MCP Schema 的一次性固定成本远低于将数万字长文反复广播到多 Bot 群聊历史中的累积输入开销。

---

## 四、已知 3 项 P2 合成边界

以下 3 项已在测试中明确边界与降级行为，属于 P2 级已知限制（不影响日常生产使用，接入或二次开发时需知悉）：

1. **单帧 64 KiB 线协议预算与极小 `max_chars` 边界**
   - `mcp/server.mjs` 对单条 JSON-RPC 响应严格执行 64 KiB 整帧预算；当文档章节目录或请求片段极大时会自动裁剪元数据并提示分页。
   - 调用 `ctx_get` 若传入的 `max_chars` 不足以容纳下一个完整 Unicode 码点（例如 UTF-16 代理对 / 扩展区汉字），服务端不会截断损坏字符，而是返回结构化 `BUDGET_TOO_SMALL`（含 `min_required_chars`），由调用方增大预算后重试。
2. **FTS5 英文分词与 CJK / 符号字面混合检索边界**
   - SQLite FTS5 默认分词器对连续 CJK 字符串、扩展区汉字（如 `𠀀`）及代码符号的切分粒度有限；`mcp/store.mjs` 通过“FTS5 + 字面子串混合检索（按文档去重并优先字面精确命中）”兜底，但在超大规模语料下字面回退扫描的延迟会高于纯 FTS5 索引路径。
3. **多进程并发写入与 SSOT 乐观锁冲突边界**
   - 数据库启用了 SQLite WAL 与 `busy_timeout` 以应对跨运行时并发访问，且 `ctx_ssot_patch` 强制校验非负安全整数 `expected_version`（冲突时返回结构化 `VERSION_CONFLICT`）。
   - 在多个 Agent 同时高频修补同一 Scope 的 SSOT 时，客户端需遵循“捕获 `VERSION_CONFLICT` → `ctx_ssot_get` 重读最新版本 → 合并后重试”的幂等模式；对于历史遗留超过 100 项的旧 SSOT，当前仅允许单调缩减清理而不允许继续追加。
