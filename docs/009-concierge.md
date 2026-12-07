# 008 对话式任务面板（Concierge）

上游 dsh-superagent 的入口是 **GitHub**（外加可选的飞书）：有人在 Issue / PR 里说要什么，它开一张票，在自己的 Session 和目录里干活，回到原来的会话里回话。这个分支把入口换成了**聊天**：一个像微信的页面，左边是工作组和成员，右边是消息流，说一句话就派活，干完回到群里以成员名义汇报。

它没有改动上游的领域模型：一张票仍然是 `Ticket`，仍然经过 `Trigger → Eval → Ticket → Assignment → Executor → Report → Channel`。变的只有"事件从哪来"和"人在哪看"。

## 新增的文件

| 文件 | 做什么 |
| --- | --- |
| `src/sources/chat.ts` | Chat Source：把 `inbox.jsonl` 里的消息变成 Trigger，把回复写回 `outbox.jsonl`。**绝不调用** `bindThread()`——群聊线程永远没有"关闭"事件，一旦 follow，票会永远停在 `person/review`（见 `src/core/tickets.ts` 的 `followsDone`） |
| `src/concierge.ts` | 桥接层：`dispatch_task` / `task_replies` 两个工具，写同一个 `inbox.jsonl`、读同一个 `outbox.jsonl` |
| `src/concierge-page.ts` | 页面壳：启动时从 `assets/concierge.html` 读一次 |
| `src/concierge-panel.ts` | 面板的 Host 半：`/concierge` 页面，`/concierge/{state,send,browse,mkdir,store,diff,stop,worktrees,prepare}` 路由，以及 worktree 的合并/丢弃/清理 |
| `assets/concierge.html` | 整个前端：一个自包含的 HTML（手写 CSS，跟随 `prefers-color-scheme`） |
| `src/client/concierge.tsx`、`src/client/concierge-full.tsx` | 同一份数据在 DSH 内置 UI 里的另一个入口（侧栏「对话」） |
| `tests/chat.spec.ts` | Chat Source 的用例：消息取用、游标、断行、不 follow 线程等 |

## 改动的上游文件

| 文件 | 为什么 |
| --- | --- |
| `src/deployment.ts` | 没有 GitHub 远端时允许启动（`repository: ''`） |
| `src/infra/environment.ts`、`src/infra/commands.ts` | 没有配置 GitHub 时不安装 `gh`、不校验凭据 |
| `src/sources/github.ts` | `facts()` 在 `deployment.github` 缺省时返回 `{}`，否则 `/settings` 500（`Cannot read properties of undefined (reading 'login')`） |
| `src/app/http.ts` | 同上，`resolved.github?.login ?? null` |
| `src/app/tools/executor.ts` | `pr_number` 的 `.describe()` 里提到 `github.login`，那是在模块加载期求值的 |
| `prompts/dispatch.md` | 明确：协调者判定"不接"一条**显式请求**时，要先 `orchestrator_reply purpose=answer` 问一句，再 ignore（否则在聊天里就是彻底沉默） |
| `prompts/work.md`、`prompts/worker.md`、`prompts/cli.md` | GitHub 相关的措辞改成"配了远端就…没配就…" |
| `cordis.patch.yml`、`tsdown.config.ts` | 注册 `chat-watch` / `concierge` / `concierge-panel` 三个插件入口并打包 |
| `docs/007-architecture.md` | 模块表、测试表补两行 |

## 在另一台机器上复现

前置：Node `^22.19.0 || >=24.0.0`、pnpm、已安装的 DeepSeek Harness（DSH）。

```bash
# 1. 装依赖并构建（lib/ 是 bundle 产物）
pnpm install
pnpm build

# 2. 建一个 profile（名字随意，下面用 superagent）
#    它的 cordis.patch.yml 只需要覆盖三样东西：stateDir、webserver 端口、以及这个 bundle 的配置
mkdir -p ~/.dsh/profiles/superagent
cp config/cordis.patch.superagent.example.yml ~/.dsh/profiles/superagent/cordis.patch.yml
$EDITOR ~/.dsh/profiles/superagent/cordis.patch.yml   # 改 stateDir / dropDir / 端口 / 模型 provider

# 3. 起服务
./scripts/dsh-superagent start
#    页面：http://127.0.0.1:3082/concierge
```

profile 里必须改的三处（其余可照抄示例）：

1. `dsh-superagent` 的 `stateDir`：**绝对路径**，插件没有它会拒绝启动。
2. `dsh-superagent-concierge-panel` 的 `dropDir`（放 `inbox.jsonl` / `outbox.jsonl` 的目录）和 `sender`（派活人的标识）。
3. 模型：示例用的是 `llm-pi-ai` + 一个 OpenAI 兼容网关。换成你自己的 provider 即可，注意 `settings.eval.model` / `settings.executor.model` 要的是**对象** `{ provider, model, reasoningEffort }`，不是字符串。

> 改完模型后必须**删掉主 Session**（`~/.dsh/sessions/*/orchestrator-*` 和 `~/.dsh/storages/session_projcache/sessions/orchestrator-*.json`），否则 `initializeRoleModel` 会因为 session 已有 `requestHeader` 而跳过，继续用旧模型。

### 可选：每张票一个 git worktree

默认每张票在自己的空目录里干活。如果工作区本身是一个 git 仓库，可以让每张票拿到**该仓库的一个 worktree（独立分支 `ticket/<id>`）**，互不干扰，做完再合并：

```bash
curl -s -X POST http://127.0.0.1:3082/concierge/prepare \
  -H 'content-type: application/json' -d '{"action":"enable"}'
```

它做三件事：把 `prepare.sh` 装进 `<stateDir>/concierge-bin/`、把 `executor.prepare` 设成 `sh <那个脚本>`、并且脚本会在每次派票前

- 给主仓库打一份整库 `git bundle`（`<stateDir>/backups/<仓库>-latest.bundle`）和一份未提交改动的 patch——**这些仓库多半没有远端，`.git` 被删就真没了**；
- `git worktree add -B ticket/<id>` 到这张票的目录；
- 把提交身份写进**这个 worktree 自己的** config（`extensions.worktreeConfig`），不动主仓库、不动全局。

关掉：同样的接口，`{"action":"disable"}`。

## 最小回归（合并前那道闸）

一张票报了 ready 之后、合并之前，面板会在**它自己的工作目录**里真跑一遍"这个项目能跑的最硬的检查"，把退出码和输出落盘（`<stateDir>/concierge-verify/<ticket>.json`）：

1. **语法级**（不需要依赖）：改动的 `.js/.mjs` 用 `node --check`、`.json` 用 `JSON.parse`、`.sh` 用 `sh -n`、`.py` 用 `py_compile`。
2. **项目级**（最硬）：`package.json` 有 `typecheck` 就 `npm/pnpm run typecheck`，否则有 `build` 就跑构建；`pom.xml` 有 `mvn` 就离线 `compile`。worktree 里没有 `node_modules` 时，会从主仓库临时借一条软链，跑完立刻拆掉。

判定有三档，**故意不把黄当绿**：

| 结果 | 含义 |
| --- | --- |
| 回归通过（绿） | 项目级检查真的跑过并且过了 |
| 仅语法检查（黄） | 项目没有可自动跑的检查（没装依赖 / 没有脚本），只证明了语法没坏 |
| 回归失败（红） | 有检查没过，抽屉里是真实退出码和输出 |

合并接口会拦住红色的票（`integrate` 里检查记录），要硬合必须显式传 `force: true`；网页上会再问一次。**没有回归记录的票在合并时会先跑一次**，所以"没跑过"不能当成绕过。

## 定时触发（无人值守底座）

到点就替人往会话里发一句话，于是它走的是和人工派活**完全一样**的那条链路——没有第二套派活代码：

```
面板里的 ticker（15 秒一跳） → 到期就往 inbox.jsonl 追加一条同构请求
  → Chat Source 取用 → Trigger → Eval → Ticket → Executor → Report → 回到会话
```

存储是 `<stateDir>/concierge-schedule.json`：

```json
{ "schedules": [
  { "id": "sch-xxx", "name": "早报", "channelId": "ch-main", "text": "…",
    "dailyAt": "07:30", "everySeconds": 86400, "roleIds": ["dev"],
    "enabled": true, "lastAt": "…", "lastThread": "sched-xxx", "status": "fired" }
]}
```

`everySeconds`（最短 30 秒）和 `dailyAt`（`"07:30"`，按本机时区）二选一。接口是 `/concierge/schedule`：

| 调用 | 作用 |
| --- | --- |
| `GET` | 列出任务，带 `nextAt` |
| `POST {action:"add", …}` | 新建；`name / channelId / text` 必填 |
| `POST {action:"toggle", id, enabled}` | 暂停/恢复 |
| `POST {action:"fire", id}` | 立刻跑一次 |
| `POST {action:"remove", id}` | 删除 |
| `POST {action:"tick"}` | 手动催一次 ticker（调试用） |

**心跳灯**：定时任务没事不说话，所以页面顶栏有一个胶囊显示「2/2 定时 · 上次 01:35」，悬停列出每个任务的下次时间与上次失败原因；有任务失败或该跑没跑超过 2 分钟就变红。数据来自 `/concierge/state` 的 `schedules` 与 `scheduler`。

**两道防呆**：

- 上一轮还没跑完就 `skip`（`status: "skipped"`），不会叠票；
- 失败也写 `lastAt`，否则会每 15 秒重试一次、把日志刷爆。

> 已知边界（Gemini 点过）：这个调度器**永远是"开一张票给 AI"**。对"每天一次"没问题；对巡检这种"绝大多数时候没事"的场景是烧钱又吵，将来要给巡检加一层"先跑确定性探针，只有异常才投递事件"的前置闸——那一层属于 Source，不属于调度器。

## 订阅源（外部信息源）

外部信息源和定时任务走同一条派活链路：抓到新内容就往 `inbox.jsonl` 写一条消息，后面一样是 Trigger → Eval → Ticket → Executor → 回到会话。

存储是 `<stateDir>/concierge-feeds.json`，字段：`id / name / kind:"rss" / url / channelId / roleIds? / everySeconds(默认 1800，最短 300) / maxItems(默认 30) / enabled / seen[] / seenLinks[] / lastAt / lastIssue / status / note`。
接口 `/concierge/feed`：`GET`、`POST` 的 `add / update / toggle / remove / poll / fetch / reset`。

**为什么没做成领域里的 Source**：本系统的 Source 若把事件标成 `human:false`（主动候选），要先过 policy 规则和 admission 才可能被接受，否则静默 ignore；而"每天一份早报"是确定要接受的。所以这里把它当成"会自己产生事件的订阅源"，确定性的活做在本地，语义判断交给执行器。（CVE 不同——它噪音大、天然需要静默丢弃，那部分将来仍应回到 Source 层。）

**RSS 的一个省事之处**：`daily.juya.uk` 的 `content:encoded` 里就是整期 HTML，所以不必再抓期号页——解码实体后按 `<p>/<li>` 切块，只保留文本以 `#N` 结尾的条目（"视频版：YouTube｜哔哩哔哩"这类导航自然被排除）。实测一期 23~29 条，每条正好一个外链。

**两层去重**：

1. 期号级（`seen`）：第一次抓只发最新一期并记录所有历史期号，之后只发新出现的期号；
2. 链接级（`seenLinks`）：跨期复用，同一个页面换个分享参数也不会重报——比对前先做归一化（去掉 `utm_*`、`fbclid`、`gclid`、`spm`、`ref`、`share_*` 等跟踪参数和锚点）。

**给执行器的话**：列出全部条目（上限 `maxItems`），写明取舍标准（正在做的项目、关心什么、明确不关心什么，例如融资/股价/财报/资本支出/人事/只有名字的小模型）和输出格式（≤12 行、每条一行：一句话核心 ＋ 为什么跟我有关 ＋ 原链、不要前言、不要内部说明）。实测 26 条挑 3 条，财经/人事一条没进。

**已知缺口**：只按链接去重，抓不到"同一事件被不同媒体转述"。这是增强项，等真实流量出现明显重复再排期（建议做在入库前的一层轻量相似度过滤，而不是让执行器硬判）。

## 依赖漏洞（CVE）

订阅源支持第二种 `kind: "cve"`：不是抓 RSS，而是**盘点一个目录里的依赖，再按包+版本去问 OSV**。

**为什么按包+版本，而不是搜关键词**：实测 NVD 按 `virtualMatchString=cpe:2.3:a:nginx:nginx:1.20.1` 查返回 0 条，关键词搜 `nginx` 返回 2009 年的 CVE——那条路等于没有。OSV 的 `querybatch` 是"这个包的这个版本有没有受影响"，才是真正的硬匹配。

盘点规则：

- 只看**直接依赖**（package.json / pom.xml 里写着的，人能升级的那部分）；版本取自 `package-lock.json` / `pnpm-lock.yaml`，Maven 解析 `<dependency>` 和 `${properties}`
- 跳过 `node_modules` / `tmp` / `dist` / `build` / `target` / `.git`
- 认不出版本号的（`*`、`latest`、`${...}`）记进 `unknown`，在消息里如实列出来，不参与匹配

匹配规则：

- `POST api.osv.dev/v1/querybatch`（每批 100 个）拿漏洞 ID，先按 `seenLinks` 剔掉**已经报过的**，剩下的再拉详情
- 详情**6 路并发 + 本地缓存**（`<stateDir>/concierge-osv-cache.json`，只留最近 3000 条）；冷启动慢一次，之后增量只查新出现的 ID
- 只留 **HIGH / CRITICAL**，或 CISA KEV（已知在野外被利用，本地缓存一天）里点名的
- 命中就派**一张**票，列出「包 版本 → CVE [严重度] ⚠是否已被利用 + 一句摘要 + 原链」，并要求执行器只判断"哪些真影响本项目、升到哪个版本、先做哪个"，**不许改代码、不许动 lockfile**；没命中就什么都不发

**测试钩子**：`<stateDir>/concierge-cve-inject.json` 可以塞假条目，但它**必须过硬匹配**——不在盘点清单里的产品一律丢弃（只有 `always: true` 能绕过，用于 nginx 这类认不出精确版本的组件）。这正是"无关的静默消失"能被验证的原因。

**实测**：真实 WMS 仓库（8 个项目、51 个直接依赖）→ 冷启动 4 秒过 68 个新漏洞、报 **12 条 HIGH**；走缓存 1 秒。隔离仓库（单个 `lodash@4.17.15`）+ 注入 nginx 与 php → 只报 lodash 与 nginx，php 一条没进；重复拉取 0 张新票。

**已知缺口**：

- **传递依赖没扫**（只扫直接依赖）。真实风险常在传递层，将来应读整份 lockfile 全量查询，但传递依赖只留 CRITICAL 或 KEV，并在票里标出直接/传递。
- **非包管理器组件**（nginx、JDK）目前只能人工/注入；不做 vendor 页面爬虫（脆弱且只覆盖单个组件），将来直接挂 Trivy 扫镜像与宿主机二进制更划算。
- `requirements.txt` 还没解析。

## 巡检探针

第三种 `kind: "probe"`：**探针自己判定好坏，只有坏的时候才让模型出场**。三种探针——`http`（查状态码）、`tcp`（查端口）、`command`（`sh -c`，退出码 0 算正常）。

```json
{ "kind": "probe", "name": "仓储服务巡检", "channelId": "ch-main",
  "probes": [
    { "id": "web",  "type": "http", "url": "http://127.0.0.1:18080/", "expectStatus": 200 },
    { "id": "port", "type": "tcp",  "host": "127.0.0.1", "port": 18080 },
    { "id": "curl", "type": "command", "command": "curl -sf -m 3 -o /dev/null http://127.0.0.1:18080/" }
  ],
  "guards": { "fuseAfter": 3, "cooldownSeconds": 600, "dailyQuota": 3 } }
```

探针的执行与状态机在 `src/concierge-probe.ts`，**与面板解耦**——将来要拆成独立 daemon 时不用动 UI 代码。三道闸各有各的理由：

| 闸 | 防什么 |
| --- | --- |
| open 集合抑制 | 一个坏服务每轮开一张票（报过、未恢复的不再报） |
| 指数退避（1→2→4…最多 30 分钟） | 死掉的服务被反复捶打；同时保证恢复了还能被发现 |
| 日配额 | 一个配错的探针把一整天的注意力花光 |

**恢复时的处理**：不在群里发"它好了"，但会在**当初那张故障票的线程里**补一条回执——已经被惊动过一次的人，不该再手动去确认。

**实测（用可启停的服务验的）**：UP → 零票；停掉 → 1 张票并点名三个探针；仍 DOWN → 不再开票；连续 3 轮 → 退避 1/2/4 分钟；配额满 → "今天已经开过 N 张"且不开票；拉起来 → 原线程收到一条 `✅ … 已恢复`、零新票。

**已知缺口**：真实 WMS 的 backend 健康检查、管理端、数据库地址**必须由人给静态配置**。不要自动发现——临时调试端口会被当成生产服务狂报、扫 systemd/docker 需要过高权限、而且会漏掉没有监听端口的后台 worker。

## 在面板里怎么用

- **工作区 = 一个目录**。想用 worktree 隔离，就选一个 git 仓库。
- 左侧「工作组」下建组、选成员；「成员」下是单聊。
- 说一句话 → 协调者判断接不接 → 接了开票并回一句"我会…" → 完成后以该角色名义回报。
- `@成员` 直接点名：一条消息 @ 几个人就开几张票（**按槽位排队，不是同时全开**，`maxWorkers` 默认 3）。
- 卡片上的 ⏱ 是耗时，执行中会跳；排队中只写"排队中（前面 N 个任务）"。
- 抽屉里「这张票改了什么」是**相对基线分支的 diff**，合并/丢弃/清理三个按钮在下面。
- 协调者判定不接时，它写在决策里的理由会被补发回聊天（否则在聊天里就是没人理你）。

## 踩过的坑（都是真踩的）

- **测试要用 `LANG=C LC_ALL=C npx vitest run`**：zh_CN 环境下有一个环境变量用例和一个飞书用例会挂，跟改动无关。
- **sessions 目录是 `<DSH_HOME>/sessions`**，不是 `stateDir/../sessions`。
- **角色提示词要拼进 payload**：上游只用 `role` 字段传标识，执行器看不到规矩。这里在消息头后面加 `[这个角色的规矩] …` 才有用。
- **没有 GitHub 远端时**，`deployment.repository` 为空会让 `facts()` 里 `deployment.github.login` 抛错，`/settings` 直接 500。
- **worktree 要求仓库本身是 git 仓库**；`/work`、`/repo` 这种"装仓库的目录"不会触发隔离，票还是在自己的空目录里干活。
- **面板进程没有执行器的 `GIT_AUTHOR_*` 环境变量**，直接 `git merge` 会报"提交者身份未知"；合并提交要显式署名。

## 已知限制

- 隔离是"提示词级 + worktree 级"，**不是权限沙盒**：执行器仍以同一个用户跑、仍有免密 sudo，能碰到主仓库和仓库外的文件。真要硬隔离得用容器 / bubblewrap / 独立用户。
- "当前工作区"是靠一个文件传给 prepare 的；两个不同工作区在几秒内同时派票，可能串。
- 合并要求主仓库当前检出在 `master` / `main` / `trunk`。
- 单聊还没有"这个成员的历史战绩"视图。
