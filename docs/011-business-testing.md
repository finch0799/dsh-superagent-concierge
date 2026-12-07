# 011 业务测试与升级对照流程

单测（`pnpm check`）用内存仓储和 mock 宿主守住领域规则与构建预算，但升级 DeepSeek Harness（DSH）或重构桌面运行时，仍有一类**单测全绿、运行期静默崩溃**的风险：例如宿主移除 `ctx.subagents` 旧方法、`WebServer` 默认鉴权改为 401/503、角色模型覆写回落、`.credentials.yaml` 优先级反转、动态工具被白名单误杀或便携包缺依赖。

本页定义一套**分层、沙盒隔离、可定量对照（Before/After Baseline Diff）**的业务回归体系，使每次升级都能清楚回答“影响了哪些业务、有没有隐性漂移”。背景架构见 [007 Architecture](007-architecture.md)、[009 Concierge](009-concierge.md) 与 [010 Windows](010-windows.md)。

## 四层测试模型

| 层级 | 名称 | 执行内容 | 确定性 | 时机 |
| --- | --- | --- | --- | --- |
| **L0** | 静态与单测门禁 | `pnpm check`（typecheck + vitest + build） | 100% | 每次提交 |
| **L1** | 真实宿主契约与启停探针 | 真实 DSH + `boot.mjs`（独立沙盒、无模型调用） | 100% | 升级依赖 / 改路由 / 改启动器 |
| **L2** | 核心业务闭环 E2E（主力对照层） | 真实 DSH + 真实 SQLite + 真实 Git Worktree + **本地 Fake OpenAI Wiretap** | 100% | **每次升级前后必跑并做基线 Diff** |
| **L3** | 真实模型与 UI 金丝雀（可选） | 固定真实模型（5 条评分卡任务）+ 浏览器人工/自动冒烟 | 统计可控 | 重大发版 / 改 Prompt / 换主力模型 |

## 可控对照原理（三固定）

1. **固定隔离沙盒**（`scripts/biz-test/sandbox.mjs`）：每次执行创建全新临时目录（独立 `DSH_HOME`、`stateDir`、`dropDir`、动态端口、从固定模板初始化的 Fixture Git 仓库），绝不污染 `~/.dsh/` 或真实项目仓库。
2. **固定模型剧本 + 请求审计 Wiretap**（`scripts/biz-test/fake-openai.mjs`）：本地 OpenAI 兼容服务端按 `[BIZ:...]` 标签确定性驱动主会话（`orchestrator_route` / `orchestrator_reply`）与执行器（`write` / `orchestrator_report` / 子代理 / 429 故障注入），并**真实抓包记录**：
   - 主/从 Session 实际请求的 `model`（直接抓出角色模型静默回退）；
   - 实际暴露给模型的 `tools` 清单（直接抓出 `web_search` 丢失或 `apply_patch` 意外混入）；
   - System Prompt 最大字符数与请求耗时。
3. **固定基线快照与自动 Diff**（`scripts/biz-test/baseline.mjs`）：每次运行产出 `report.json`；升级前后使用 `--save-baseline` 与 `--compare` 自动输出 `diff-report.md`：
   - **🔴 阻断级回归（Regressions）**：用例 `PASS → FAIL`、核心路由状态码变更、工具面丢失、角色模型未命中基线；返回非 0 退出码。
   - **🟡 契约与性能漂移（Warnings）**：Prompt 字符数变动 `> ±10%`、工具面新增未声明工具、冷/热启动耗时增加 `> 30%` 且 `> 1500ms`。
   - **🟢 无影响业务域**：明确列出与基线 100% 一致的业务域。

## 业务场景矩阵（L1 + L2，域 A–G）

| 域 | 用例 ID | 级别 | 验证内容 |
| --- | --- | --- | --- |
| **A 启动与安全** | `A1` | P0 | 冷/热启动、过期 `state.lock` 自愈、`/concierge` 与 `/orchestrator/api/state` 200 |
| | `A2` | P0 | 核心路由可达矩阵 + 缺 `x-orchestrator-request` / 跨站 POST 拦截（403） |
| | `A3` | P0 | `.credentials.yaml` 过期 Key 清理、不覆盖 `studio.env`、`/concierge/models` 可发现 |
| | `A4` | 全量 | 便携运行时剥离全局 `PATH` 的自包含启动冒烟 |
| | `A5` | 全量 | 执行安全档位切换（`workspace-write`）与统一网络代理（`studio.env`）持久化及非法值校验 |
| | `A6` | 全量 | 安全本地打开白名单（`/concierge/open`）：放行已登记工作区，拦截系统目录越界 |
| | `A7` | 全量 | 原生文件夹选择器能力探测与 `dryRun` 校验（`/concierge/directory-picker` 对接 `ctx.directoryPicker`） |
| **B 对话与核心引擎** | `B1` | P0 | `/concierge/send` 显式派活全闭环 + SSE `/concierge/events` + `outbox.jsonl` 回执 |
| | `B2` | 全量 | 协调者拒单显式请求必须先 `orchestrator_reply(answer)` 再 `ignore`（不静默） |
| | `B3` | 全量 | Worker `blocked` 提问 + 选项 `/concierge/answer` 唤醒完单 + 过期 `attentionId` 防重放 |
| | `B4` | 全量 | `@` 4 名成员并发派票（超 `maxWorkers=3`）排队完单不丢票 |
| | `B5` | P0 | `/concierge/stop` 中止持有子代理的运行中任务，校验无 `subagents` API 崩溃 |
| **C Worktree 与回归闸** | `C1` | 全量 | 开启 `/concierge/prepare`、独立分支改代码、`/concierge/diff` 与 `git bundle` 备份 |
| | `C2` | P0 | 最小回归闸：绿灯合并进 `main`；红灯（语法错）未跑 verify 自动补跑并拦截普通合并 |
| | `C3` | 全量 | `/concierge/worktrees` 丢弃清理后 `git worktree list` 无残留 |
| | `C4` | 全量 | 非 Git 目录逐轮文件 Diff（`dsh-workspace-changes`）与安全一键撤回（`/concierge/rollback` 预览、还原/清理与防重复撤回闭环） |
| | `C5` | 全量 | 可选持久 PowerShell（`dsh-tool-pwsh-persistent`）：开关写入 `studio.env` → 重启激活 → 跨两次命令保留 `$env:` 与 `Set-Location` 目录 → 关闭还原 |
| **D 模型、工具与换代** | `D1` | P0 | 配置独立 `eval.model` 与 `executor.model`，Wiretap 验证两者各自命中互不污染 |
| | `D2` | P0 | 主/从 Session 工具面清单与 Prompt 字符数契约基线采样 |
| | `D3` | 全量 | `/concierge/archive/preflight` + `/concierge/archive` 换代、旧代只读拒绝、JSONL 只追加 |
| | `D4` | 全量 | Fake LLM 注入 HTTP 429 瞬断，验证自动退避重试并成功完单 |
| | `D5` | 全量 | 工单会话统计（`dsh-session-stats`）与复盘日志导出（`/concierge/ticket/export` MD / JSON） |
| | `D6` | 全量 | Office 工具按需条件激活：默认隐藏（零预算开销），加载 `office-docx` 技能后自动解锁 `office_render`/`office_convert`/`office_recalculate` |
| | `D7` | 全量 | 思考强度配置（`/concierge/onboarding` 与 `/concierge/model-overrides` 往返校验）与实时流式心跳/服务端时钟（`/concierge/state` `serverNow`/`liveActivity`） |
| **E 知识库与工作台** | `E1` | 全量 | 个人 KB CRUD + 多标签检索 + JSON 导出/导入往返 + `kbItemIds` 对话引用 |
| | `E2` | 全量 | SQLite FTS5 长时记忆写入、召回与跨宿主重启持久化 |
| | `E3` | 全量 | Repomix 上下文文件列表、预算统计与打包输出 |
| | `E4` | 全量 | MCP 外部工具服务器注册、持久化、挂载到 `ctx.mcpManager` 与干净卸载 |
| | `E5` | 全量 | 真实 stdio MCP 服务器端到端测试：`/concierge/mcp` 挂载 → Worker 自动放行 `mcp__bizstdio__ping` → 真调用返回 `PONG` → 干净卸载 |
| **F 无人值守自动化** | `F1` | 全量 | 定时任务（`/concierge/schedule`）新建、手动触发派活与删除 |
| | `F2` | 全量 | RSS 订阅源（本地 Mock RSS）：首轮只发最新期 + `utm_*` 归一化链接去重 |
| | `F3` | 全量 | CVE 依赖盘点（Fixture `lodash@4.17.15`）+ 注入硬匹配过滤无关包 |
| | `F4` | 全量 | 巡检探针（本地可控服务）：UP 零票 → DOWN 1 票 → 持续抑制 → 恢复原线程补回执 |
| **G 版本化与迁移** | `G1` | 全量 | 提示词版本化保存、乐观锁 `baseRevision` 冲突拒绝与恢复默认 |
| | `G2` | P0 | 克隆既有持久化 SQLite `stateDir` 并在新实例启动，校验历史工单与迁移无报错 |

## 常用命令

```bash
# 1. 升级前：保存当前稳定版本的完整业务基线（产物存于 tests/biz-baselines/<name>.json）
pnpm test:biz -- --save-baseline v0.2.2-rc.5

# 2. 升级后：跑完整业务回归并与基线自动对照（输出 diff-report.md，有红灯回归返回非 0）
pnpm test:biz -- --compare v0.2.2-rc.5

# 3. 快速 8 条 P0 黄金用例（约 30~60 秒）
pnpm test:biz:p0

# 4. 只跑指定业务域或用例（自动先跑 A1 启动宿主）
pnpm test:biz -- --only A,C2,D1

# 5. 对打包后的便携版产物做业务回归
pnpm test:biz -- --portable --compare v0.2.2-rc.5
```

> 若开发机全局为 Node 22，运行器会自动优先复用 `desktop/dist/Superagent-Studio-win-x64/runtime/` 中内置的 Node 24 与 DSH 宿主；也可通过环境变量 `BIZ_TEST_NODE` 与 `DSH_BIN` 显式指定。

## 标准升级对照 SOP

1. **升级前封基线**：在当前主干跑 `pnpm check` 与 `pnpm test:biz -- --save-baseline before-<tag>`。
2. **执行升级与适配**：更新依赖/代码，先用 `pnpm typecheck` 与受影响单测快速迭代。
3. **升级后跑对照**：执行 `pnpm check` 与 `pnpm test:biz -- --compare before-<tag>`，逐项核查 `tests/biz-baselines/latest/diff-report.md` 中的回归与漂移项。
4. **便携包与跨平台验证**：Windows 跑 `pnpm desktop:portable` 后加 `--portable` 验证零环境启动；Linux 上跑全量 `pnpm check` 覆盖 POSIX/tmux 用例。
5. **归档新基线**：全部确认无误后，将本次快照保存为新版本基线，供下一次升级对照。
