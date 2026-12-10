# 归档会话与模型切换：设计记录

> 记录时间：2026-11-22 · 状态：**P0–P3 已全部实现**（2026-11-24），下文保留最初的设计与验收口径
> 相关代码：`src/concierge-panel.ts`（面板）、`src/policy.ts`（模型配置）、`assets/concierge.html`（前端）、
> `src/app/runtime.ts`（`rotateGeneration`）、`src/executor/dsh.ts`（成员模型的快照）、`src/core/model.ts`

**实现与本文最初的设想有三处不同，读下文时按这里更正：**

1. **"给全部角色建新 Session"是过时需求。** 执行器早就按 `worker-${ticketId}` 一票一会话，角色只是聊天里的发言人标签，
   没有常驻 Session 可换。真正累积上下文、需要换代的只有 orchestrator，所以 `rotateGeneration` 只轮换它，并把旧 Session 的
   id 记进 `workspace.epochs[]` 供回看。见 `EpochRecord.masterSessionId`。
2. **`sessionMap` 没有实现，也不需要。** 上一条的原因相同：没有按角色划分的 Session 映射可维护。
3. **成员模型用快照而不是查表。** `Ticket.roleModel` 在建票时记下，worker 即使重启或角色事后被改/删，跑的仍是当初那个模型。

验收方式上，本文要求的三类证据都已落地为自动化测试：
`tests/archive.spec.ts`（换代、重启不回滚、失败零副作用、忙碌拒绝）、
`tests/role-model.spec.ts` 与 `tests/role-model-chain.spec.ts`（成员模型一路到 worker Session 的模型请求）、
以及 `tests/registry.spec.ts` 里"无 GitHub 账号也能渲染环境"的那组。


---

## 一、需求原话

> "还需要一个归档当前所有会话的功能，然后在 dsh 层面上新开会话，避免上下文太长注意力涣散导致的污染"

**用户澄清**：不是换 workspace（那会把目录、定时任务、订阅撕裂成两份），**只是新开一个 session**。

> "还需要一个模型切换的功能……能在这里换模型吗？"

---

## 二、当前系统长什么样

| 概念 | 存在哪 | 说明 |
|---|---|---|
| workspace | `state` 文件 | 绑一个本地目录，带 schedule / feed |
| channel | `state` 文件 | 聊天群，别名指到 workspace |
| ticket | `orchestrator.sqlite` + 工作目录 | 一次任务：stage / steps / summary / verify |
| message | drop 目录 + store | sent（人发的）/ replies（协调者回的） |
| 角色 | 配置 | 协调者 + 开发 / 运维 / 审计，**每个角色是一个独立 DSH Session** |

**痛点**：跑久了以后每个角色的 Session 上下文越来越长 → 注意力涣散、回答开始漂移；面板里翻旧消息也越来越吵。

---

## 三、核心设计（Gemini 意见 + 用户修正后）

### 3.1 归档 = 给数据打"代数（epoch）"，不搬家

不新建 workspace、不移动数据文件（移动会让"回看 / 搜索"必须写两套查询逻辑）。

- `message` / `ticket` 增加整数字段 `epoch`
- workspace 增加 `currentEpoch` 和 `epochs[]`：

```json
{
  "currentEpoch": 3,
  "epochs": [
    {
      "epoch": 2,
      "archivedAt": "2026-11-22T18:30:00Z",
      "note": "完成权限重构与接口联调",
      "carryOverSummary": "1. 鉴权已切 JWT…\n2. 待处理导出超时…",
      "sessionMap": { "coordinator": "dsh_a1", "dev": "dsh_b2", "ops": "dsh_c3" }
    }
  ]
}
```

- 存量数据读取时 `epoch` 默认为 1
- **接口默认只返回当前代**：`GET /messages?epoch=current&limit=60`；搜索支持 `scope=all` 带出所属代数
- **模型上下文侧硬隔离**：orchestrator 拼 prompt / 拉最近对话时强制 `epoch === currentEpoch`，旧代只给前端只读展示

### 3.2 新开 Session：按角色重建，旧的不删

**为什么不是只换协调者**：会造成"认知撕裂"——协调者记得旧约定，开发者已经失忆，来回纠偏比污染更快。

- 归档时给**全部角色**建新 Session，切换 `(workspaceId, epoch, role) → sessionId` 映射
- 旧 `sessionId` 留在 `EpochRecord.sessionMap`，只读可查，**不物理删除**（不再投递就没有 token 消耗，但保留排查入口）
- **新协调者只注入一条极短冷启动**：目录约束 + 当前 schedule/feed 清单 + 交接摘要；执行角色保持完全空白，不预热、不塞历史

### 3.3 触发时机：手动 + 阈值软提醒（不做空闲自动切）

- 单人或小团队里，只有人知道"这个阶段是否真的收尾"；自动切很容易在"方案刚谈妥、还没派单"的间隙把协调者的工作记忆清空
- 阈值提醒：协调者累计 **> 40 轮**或累计字符 **> 有效窗口 60%** 时，`归档并新开` 按钮右上角亮一个琥珀色小点，hover 显示原因

### 3.4 真正治本的是这条（与归档无关，但更该做）

> 让开发 / 运维 / 审计**跨 ticket 复用同一个 Session**，才是污染的头号根源——上个任务残留的报错日志和文件路径会持续干扰下个任务的判断。

| 措施 | 做法 |
|---|---|
| 执行角色 per-ticket Session | 一单一个 Session（`${workspaceId}:t${ticketId}:${role}`），结单即冻结，跨单绝不复用 |
| 三段式派单包 | `[工作区固定约束] + [本单目标与验收标准] + [≤5 条直接相关消息]`，不要把 60 条聊天记录灌进去 |
| 结单强压缩回传 | 执行者只回 `summary`（≤300 字：做了什么 / 改了哪些文件 / 遗留风险）；几十轮试错留在执行者自己的废弃 Session 里 |

**明确判定为过度设计、不做**：

1. 向量库 / RAG 自动召回旧代消息 —— 单文件架构维护成本极高，误召回过时决策反而加剧漂移
2. 滚动摘要的多级压缩（总结的总结）—— 迅速积累信息失真
3. 插件外自建 token 裁剪器 —— 改不了 DSH 宿主的历史窗口管理，投入产出比极低

---

## 四、UI 设计

顶栏两个控件，不新增独立页面：

- `归档并新开`
- `第 N 轮 ▾`（代数切换下拉；查看历史代时显示只读横幅"只读归档模式，不可派单"）

### 三步流程

1. **前置体检**（`POST /workspaces/:id/archive/preflight`）
   - 有 running / pending 的 ticket：拦截并列出标题，默认只允许"返回等待"，折叠区里提供勾选"确认终止这些任务"
   - 全部空闲：展示"将归档 X 条消息 / Y 个任务"，并用本代最近完成的 ticket summary 自动草拟一段**可编辑**的 `carryOverSummary`
2. **原子提交**（`POST /workspaces/:id/archive/commit`）
   - 加 workspace 写锁（期间拒绝新派单）
   - 先建好全部新 Session 并向新协调者注入摘要
   - **最后**才写 `currentEpoch += 1` 并落盘（临时文件 + rename 或单事务）
   - 释放锁 + SSE 广播
3. **重载**
   - 前端收到 SSE 后清空消息缓存、重置分页游标，顶部插入一条系统分割卡片："已开启第 4 轮 · 交接摘要已同步 · [回看第 3 轮]"

### 失败即"什么都没发生"

| 失败点 | 结果 |
|---|---|
| 建新 Session 任一步失败 / 超时 | `currentEpoch` 未变，旧数据与旧映射完好；零星建出的新 Session 不会收到流量，记日志即可 |
| 最终落盘失败 | 原子写保证文件不损坏；内存态回退到旧 `currentEpoch`，不会出现"消息切了但 Session 没切" |

---

## 五、三个必防事故

| 事故 | 真实症状 | 预防 |
|---|---|---|
| **幽灵回调串台** | 刚切到第 4 轮，第 3 轮某个慢 Session 迟到 2 秒的回复被按当前代落库，甚至触发协调者误派单 | 回调携带不可变 `(epoch, sessionId)`；`callback.epoch !== currentEpoch` 时只静默留档，**严禁唤醒协调者或自动派单** |
| **定时任务 / 订阅失联或灌水** | 内存里缓存了旧 `sessionId`，告警发进死会话；或换代导致去重游标重置，历史 50 条一次性灌进干净会话 | 游标（`lastSeenId` 等）绑 `workspaceId`，归档不清空；后台投递**禁止缓存 `sessionId`**，每次实时读当前代 |
| **前端分页游标跨代** | 归档后 SSE 刷新了顶部，但没重置 `beforeId`，往上滚把旧代的 60 条拼进新会话流 | 发现 `currentEpoch` 变更时强制清空本地消息数组、重置游标；所有拉取显式带 `&epoch=${viewingEpoch}` |

---

## 六、模型切换

### 6.1 现状：配置在，UI 没有

`src/policy.ts` 已经有两级模型配置：

```ts
// 每个角色可以单独指定
role.model     = RoleModelSchema.nullable().default(null)
// 全局 executor（worker 用哪个模型）
executor.model = RoleModelSchema.nullable().default(null)
```

```ts
RoleModelSchema = { provider: string, model: string, reasoningEffort?: ... }
```

`src/role-models.ts` 通过 `ctx.llm.resolveCallConfig({ provider, model })` 解析。**面板目前完全不显示、也不能改。**

### 6.2 三个方案与代价

| 方案 | 做法 | 代价 |
|---|---|---|
| **A. 只读展示** | 顶栏一个 pill「模型 · provider/model · 思考等级」，票详情里显示该票实际用的模型 | 半天内可完成，零风险；解决"不知道刚才跑的是哪个模型"的排障盲区 |
| **B. 全局换默认** | 菜单里选模型 → 写 profile 的 `agent-default-model` → 重启 | 要动部署配置，**重启会打断正在跑的票** |
| **C. 每角色 / 每票覆盖** | 成员编辑里加"模型"，走 `policy.role.model`；派单时可带 per-ticket 覆盖 | 最灵活；不动全局配置、不重启；但要确认 orchestrator 是否接受 per-ticket 覆盖 |

### 6.3 建议

先做 **A + C 的角色级**：

1. 顶栏只读显示当前默认模型（解决排障盲区）
2. 成员编辑里可选模型 → 写 `role.model`，只影响该角色之后新建的 Session
3. 全局默认**不在 UI 里改**（避免配置漂移：下次部署或重启会把 UI 改动覆盖）

如果确实要在面板里改全局默认，那就把"重启"也做成一键操作，并明确提示"正在跑 N 张票，会被打断"。

---

## 七、分阶段计划（带落点、验收与回滚）

每个阶段都必须先写出"怎么证明它成了"，再动手。**验收失败的阶段直接回滚，不带病进入下一阶段。**

### P0 · 执行角色 per-ticket 隔离（最低风险，收益最大）

| 项 | 内容 |
|---|---|
| **代码落点** | `src/concierge.ts:28 dispatchTo(dir, request)`（派单入口）；`Request { id, conversation, thread, from, text }` 需要扩字段；调用方在 `src/concierge-panel.ts:905 / 1318 / 1379 / 1434` |
| **改动** | ① `Request` 增加 `sessionKey`（`ws:e{epoch}:t{ticketId}:{role}`）与 `epoch` ② `text` 改为三段式包：`[工作区约束] + [本单目标与验收] + [≤5 条相关消息]` ③ 结单回传只用 `summary`，≤300 字 |
| **验收标准** | ① 同一角色先后 3 张票，派单落盘的 `sessionKey` **两两不同** ② 单次派单 `text` 长度 ≤ 1500 字符（现网可先量基线） ③ 结单 `summary` ≤ 300 字且包含"做了什么/改了哪些文件/遗留风险"三段 ④ 现有 1211 个测试全绿 |
| **怎么验** | 自动化：`tests/dispatch-envelope.spec.ts`（新建）——构造 3 个 ticket 调 `dispatchTo`，断言 sessionKey 唯一、text 结构、summary 截断。人工：面板发 3 个连续任务，开 `orchestrator.sqlite` 或 drop 目录看落盘内容 |
| **观测指标** | 派单平均字符数（改前/改后）、单票执行轮次（应无变化，证明没削弱能力） |
| **回滚判据** | 任一票因缺少上下文而**明显跑偏**（漏读仓库、答非所问），立即回滚到"最近 60 条"版本；回滚方式 = revert 单次 commit，无数据迁移 |

### P1 · epoch 分代 +「归档并新开」

| 项 | 内容 |
|---|---|
| **代码落点** | 存储：`src/concierge-panel.ts` 里 state 读写与 `store`；新端点 `POST /workspaces/:id/archive/preflight`、`POST /workspaces/:id/archive/commit`；前端 `assets/concierge.html` 顶栏与三步弹窗 |
| **改动** | `message`/`ticket` 加 `epoch`（缺省 1）、workspace 加 `currentEpoch`/`epochs[]`；所有读接口默认 `epoch=current` |
| **验收标准** | ① 归档后 `GET /concierge/state` 的 `replies`/`sent` 只剩新代消息，旧代用 `?epoch=2` 能原样取回（**逐条比对哈希一致**） ② 有 running 票时 preflight 必须拒绝，且在跑票状态不变 ③ commit 中途人为注入失败（mock 建 Session 抛错）→ `currentEpoch` 不变、旧数据完整 ④ 归档后 SSE 推送一次，前端消息区清空且分页游标归零 |
| **怎么验** | 自动化：`tests/archive.spec.ts`——用假 store 跑 preflight/commit 正常路径 + 两个失败路径（建 Session 失败、落盘失败）；数据完整性用"归档前后旧代消息的 JSON 深比较"。人工：面板点一次归档，刷新看是否只剩新代、下拉能否回看 |
| **观测指标** | 归档耗时（应 < 2s）、归档后首屏载荷（应回到 20–30 KB 量级）、旧代消息可检索率 100% |
| **回滚判据** | 出现"消息切了但 Session 没切"或旧代数据不可读 → 立即把 `currentEpoch` 改回并重启；因为新代数据独立，回退不丢数据 |

### P2 · 代数切换与跨代搜索

| 项 | 内容 |
|---|---|
| **代码落点** | 前端顶栏 `第 N 轮 ▾` + 只读横幅；后端 `/concierge/messages?epoch=`、搜索 `scope=all` |
| **验收标准** | ① 切到旧代时所有写操作按钮 disabled 且 banner 可见 ② 跨代搜索结果带 `epoch` 标注，点击能跳到该代并定位 ③ 切代时不会把两代消息混在一起（列表长度严格等于该代条数） |
| **怎么验** | 自动化：`tests/epochs.spec.ts` 断言切代后返回的集合与存储一致；人工：三代数据下逐代点数 |
| **回滚判据** | 混代（出现不属于当前代的消息）→ 关掉下拉入口，保留 P1 的只读回看 |

### P3 · 模型只读展示 + 角色级选择

| 项 | 内容 |
|---|---|
| **代码落点** | `src/policy.ts:70 RoleModelSchema` / `L86 role.model` / `L92 executor.model`；`src/role-models.ts` 的 `resolveCallConfig`；面板顶栏 pill 与成员编辑弹窗 |
| **验收标准** | ① 顶栏显示的 `provider/model` 与 `policy` 实际值一致（读改后刷新立即变） ② 改某角色模型后，**该角色下一次新建的 Session** 用新模型（在 DSH 侧日志可查到 resolveCallConfig 入参） ③ 正在跑的票不受影响（其 session 仍用旧模型） ④ 非法 model 被 schema 拒绝并给出可读错误 |
| **怎么验** | 自动化：`tests/role-model.spec.ts` 断言写读往返 + 非法值拒绝；人工：改开发角色模型 → 派一单 → 在 orchestrator 日志确认命中的模型名 |
| **回滚判据** | 出现"改完不生效"或"改完所有角色都被改了"→ 回滚 UI 写入口，保留只读展示 |

---

## 八、这份文档现在还缺什么（离"可执行"差在哪）

诚实清单，按重要性排序：

1. **没有一个自动化验收的骨架**——上面写了"新建 `tests/*.spec.ts`"，但**没写测试用例的具体断言代码**。真执行时应先写测试再改代码（红→绿）
2. **没有量基线**——"单次派单 ≤1500 字符""单票轮次不变"需要先跑一次现状采集，否则验收没有对照
3. **DSH 侧能力未核实**——"新建 Session""冻结 Session"到底调哪个 API，我只知道 `ctx.llm.resolveCallConfig` 和 orchestrator 的 store，**没有确认过 Session 生命周期接口**
4. **存储迁移没写**——`epoch` 缺省 1 是"读取时兜底"还是"启动时一次性回填"，两者对回滚影响不同
5. **回滚步骤只有一句话**——真正执行要写成可照做的命令序列（revert 哪个 commit、要不要清 KV、要不要重启 VM）

**结论：它现在是一份"设计清楚、验收标准明确"的计划，但还不是一份"照着做就能交付"的规格。** 差的是测试骨架、基线数字和 DSH Session API 的确认——这三样都能在 P0 开工前 1–2 小时内补齐。

---

## 九、待确认的问题

1. **"新开 session"的粒度**：每个角色各自新开，还是只有协调者换、执行角色本来就 per-ticket？→ 建议协调者按代数换、执行角色按 ticket 换
2. **旧 Session 要不要"结束"**：只停止投递，还是显式调 DSH 的结束接口？（影响能否从 DSH 侧回看工具调用轨迹）
3. **交接摘要谁来写**：自动从最近 ticket summary 拼，还是每次手写？→ 建议自动草拟 + 可编辑
4. **归档后定时任务 / 订阅**：保持原样（游标不清空），但**第一次触发时要不要先向新协调者发一条"这是第 N 轮"的提示**？
5. **模型切换的生效边界**：角色级模型改动，只影响新 Session，还是也要求重启正在跑的角色？
