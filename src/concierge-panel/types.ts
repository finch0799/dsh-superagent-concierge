/** Shared data models and host facades for the Concierge panel modules. */
import type { ArchivePreview } from '../concierge-archive.ts'
import type { ConciergeConfig } from '../concierge.ts'
import type { Request as InboxRequest } from '../concierge-lines.ts'
import type { Probe, ProbeGuards, ProbeState } from '../concierge-probe.ts'
import type { Prompts } from '../app/prompts.ts'
import type { Sessions } from '../app/sessions.ts'
import type { Store as AppStore } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'

/** One unified diff hunk as returned by `@deepseek-ai/dsh-workspace-changes`. */
export interface UnifiedHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: readonly string[]
}

/** One live tool call step shown inside the streaming thinking/activity card. */
export interface LiveToolStep {
  id?: string
  name: string
  label: string
  detail?: string
  done?: boolean
}

/** Real-time activity state streamed over SSE `event: live` for the orchestrator or a worker session. */
export interface LivePulse {
  scope: 'master' | 'worker'
  ticketId?: string
  status: 'idle' | 'running'
  phase?: 'queued' | 'thinking' | 'tool' | 'answering' | 'idle'
  action: string
  snippet: string
  thinking?: string
  draft?: string
  tools?: LiveToolStep[]
  startedAt?: number
  updatedAt: number
}

/** Snapshot of the most recent completed orchestrator thinking turn, shown collapsed on the reply bubble. */
export interface CompletedLiveTrace {
  at: number
  elapsedMs: number
  thinking?: string
  tools?: LiveToolStep[]
}

export interface ConciergeHostConfig extends ConciergeConfig {
  conversation: string
}

/** One role a channel can dispatch to: a name, an avatar colour, and the instruction its tickets carry. */
export interface Role {
  id: string
  name: string
  color: string
  prompt: string
  /** Which model this member's tickets run on; absent means the deployment default. */
  model?: { provider: string; model: string; reasoningEffort?: string }
}

/** One directory a workspace works in. */
export interface Workspace {
  id: string
  name: string
  dir: string
  /** The generation new messages and tickets belong to; absent means the first. */
  currentEpoch?: number
  /** The generations archived before this one, newest last. */
  epochs?: EpochRecord[]
}

/**
 * One archived generation: when it was closed, which orchestrator Session ran it, and what it left for the next one. The
 * Session itself is frozen on disk — kept readable, never written to again.
 *
 * Only the orchestrator has a generation of its own. Executors already get one Session per ticket
 * (`worker-${ticketId}`), created for that ticket and never resumed, so an archived generation need not name them.
 */
export interface EpochRecord {
  epoch: number
  archivedAt: string
  masterSessionId?: string
  note?: string
  carryOverSummary?: string
  /**
   * What the Session had grown to when it was closed. Without it every archive throws the number away, and the question the
   * plan exists to answer — how large a generation actually gets before a person replaces it — could never be asked.
   */
  context?: { usedTokens?: number; contextWindow?: number; ratio?: number; compactions?: number; sizeBytes?: number; confidence?: string }
}

/** One conversation: a group of roles, or a direct message with one. */
export interface Channel {
  id: string
  workspaceId: string
  kind: 'group' | 'dm'
  name: string
  roleIds: string[]
}

/** Everything the page persists; one file beside the state directory's workspace list. */
export interface Store {
  workspaces: Workspace[]
  channels: Channel[]
  roles: Role[]
}

export interface Sent {
  id: string
  conversation: string
  thread: string
  from: string
  text: string
  at: string
  role?: string
  display?: string
  orphan?: boolean
  judging?: boolean
  /** The generation this message belongs to; absent means the first, which covers everything written before archiving. */
  epoch?: number
  /** 定时任务派出去的那条：值是任务名，页面靠它区分"我说的"和"它自己到点说的"。 */
  scheduled?: string
}

export interface Step {
  at: string
  kind: string
  text: string
  round: number
}

/** 一条 ignore 决策；`said` 那条理由就是协调者自己写下的、为什么这条不接。 */
export interface DecisionLike {
  kind: string
  threadKey: string
  at: string
  reason?: { code: string; values?: Record<string, string> }[]
}

/** 最小回归里跑的一项检查，以及它真实的退出码和输出。 */
export interface VerifyStep {
  name: string
  cmd: string
  code: number
  ok: boolean
  ms: number
  output: string
}

/** 一张票的回归记录。`weak` 表示只有语法级检查能跑，没到"项目自己的类型检查/构建"那一层。 */
export interface VerifyRecord {
  ticket: string
  at: string
  directory: string
  ok: boolean
  weak: boolean
  note: string
  steps: VerifyStep[]
}

/** 盘点出来的一条依赖。`direct` 只看直接依赖：那是人能升级、也真会去升级的部分。 */
export interface PackageRef {
  ecosystem: 'npm' | 'Maven'
  name: string
  version: string
  project: string
  dev: boolean
}

/** 一条命中的漏洞。 */
export interface CveHit {
  package: string
  version: string
  project: string
  id: string
  osvId?: string
  severity: string
  summary: string
  /** CISA KEV 里有没有：有就等于"已经在野外被利用"。 */
  exploited: boolean
  url: string
  source: 'osv' | 'inject'
}

/** 一份依赖盘点结果。 */
export interface Inventory {
  at: string
  dir: string
  packages: PackageRef[]
  /** 认得但没版本号、没法硬匹配的组件（例如 nginx.conf）。 */
  unknown: { name: string; where: string }[]
  notes: string[]
}

/** 一次圆桌：同一件事，几个角色各说一轮，最后由主持人出一份"共识与分歧"。
 *  说话阶段**只读**——它产出的是意见，不是代码；要动手另开一张票。 */
export interface Roundtable {
  id: string
  channelId: string
  topic: string
  stage: 'discussing' | 'synthesizing' | 'done' | 'round2'
  /** 第二轮：只就分歧点再问一轮，最多两个座位、最多一轮。 */
  round2?: { at: string; seats: { roleId: string; roleName: string; thread: string }[]; statements?: { roleName: string; text: string }[] }
  createdAt: string
  seats: { roleId: string; roleName: string; requestId: string; thread: string; statement?: string }[]
  moderator?: { requestId: string; thread: string }
  verdict?: string
}

export interface Feed {
  id: string
  name: string
  /** rss：外部信息源；cve：依赖盘点 + 漏洞硬匹配；probe：确定性探针巡检。 */
  kind: 'rss' | 'cve' | 'probe'
  url: string
  /** probe 源要跑的探针，以及它的闸。 */
  probes?: Probe[]
  guards?: ProbeGuards
  probeState?: ProbeState
  /** probe 源最近一轮的真实结果，心跳灯上能看到。 */
  probeResults?: { id: string; ok: boolean; ms: number; detail: string }[]
  /** 五段 cron（分 时 日 月 周）：与 everySeconds 二选一；按上一次跑完起算。 */
  cron?: string
  /** cve 源要扫的目录。 */
  repoDir?: string
  channelId: string
  roleIds?: string[]
  /** 多久抓一次，默认 30 分钟，最短 5 分钟。 */
  everySeconds?: number
  /** 一期的条目最多往消息里塞几条，默认 30。 */
  maxItems?: number
  enabled: boolean
  /** 已经处理过的期号（item 的 link/guid）。 */
  seen: string[]
  /** 已经报过的条目链接，跨期去重。 */
  seenLinks: string[]
  lastAt?: string
  lastIssue?: string
  status?: 'fired' | 'waiting' | 'failed' | 'never'
  note?: string
}

/** 一条定时任务：到点就替人往会话里发一句话，于是它走的是和人工派活**完全一样**的那条链路
 *  （inbox → Chat Source → Trigger → Eval → Ticket → Executor）。没有第二套派活代码。 */
export interface Schedule {
  id: string
  name: string
  channelId: string
  text: string
  /** 派给谁；空就是交给协调者判断。 */
  roleIds?: string[]
  /** 每隔多少秒跑一次（与 dailyAt 二选一）。 */
  everySeconds?: number
  /** 每天几点几分跑，形如 "07:30"。 */
  dailyAt?: string
  /** 五段 cron（分 时 日 月 周），与 everySeconds/dailyAt 三选一。 */
  cron?: string
  enabled: boolean
  /** 建表/修改时间：作为从未跑过的 `dailyAt` 任务的起点，避免"今天已过点立刻补跑"或"永远加一天永不触发"。 */
  createdAt?: string
  lastAt?: string
  lastThread?: string
  status?: 'fired' | 'failed' | 'skipped' | 'never'
  note?: string
}

export interface LiveStep {
  at: string
  tool: string
  detail: string
}

export interface SessionEventLike {
  type?: string
  seq?: number
  time?: number
  data?: unknown
}

export interface TicketSessionStats {
  turns: number
  steps: number
  llmMs: number
  toolMs: number
  ttftMs: number
  ttftSteps: number
  decodeMs: number
  decodeTokens: number
  source: 'projection' | 'events'
}

export interface RollbackRecord {
  ticket: string
  at: string
  git: boolean
  restored: string[]
  deleted: string[]
  skipped?: { path: string; reason: string }[]
}

export interface PendingHistoryItem {
  id: string
  key: string
  kind: 'rss' | 'schedule'
  sourceName: string
  channelId: string
  title: string
  date?: string
  itemCount?: number
  ageHours: number
  createdAt: string
  scheduleId?: string
  requests?: InboxRequest[]
}

export interface WorkLedgerEntry {
  ticketId: string
  title: string
  workspace: string
  workspaceId?: string
  outcome: string
  summary: string
  createdAt: string
  endedAt: string
}

export interface ManagedMcpRecord {
  name: string
  transport: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled: boolean
}

export interface OrchestratorFacade {
  ready?: Promise<void>
  store: {
    tickets: { list(): Ticket[] }
    decisions?: { byThread?: (threadKey: string) => DecisionLike[] }
    settings?(): { paused?: boolean; executor?: { maxWorkers?: number; prepare?: string } }
    atomic?: AppStore['atomic']
  }
  prompts?: Prompts
  sessions?: Pick<Sessions, 'notify' | 'delivery' | 'status'>
  settings?: {
    pause?(paused: boolean, origin: 'panel' | 'tool'): Promise<{ paused: boolean }>
    block?(name: string): { revision: number; value: unknown }
    save?(block: string, value: unknown, revision: number, origin: 'panel' | 'tool'): Promise<unknown>
  }
  readonly health?: Readonly<Record<string, { state?: string; detail?: string; at?: string }>>
  readonly setupProblem?: { code?: string; detail?: string }
  readonly feishuProblem?: { code?: string; detail?: string }
  machine?: { stateDir?: string; promptMaxChars?: { get(): number } }
  /** The configured model catalog: the deployment default and every route a provider offers. */
  models?(): unknown
  /** The generation new messages belong to; the panel shows it and archives it. */
  readonly epoch?: number
  /**
   * Closes the current generation and opens the next, or refuses while tickets are in flight. The panel calls it only after
   * its preflight checks pass, and records the closed generation itself because it owns the store file.
   */
  rotateGeneration?(handoff?: { text: string; requestId?: string }): Promise<{ previousMasterId: string; masterId: string; epoch: number }>
  /**
   * How much work would be stranded by a rotation: the tickets actually running and the launches still queued. A person's
   * ticket waiting for review is neither, so it must not block an archive.
   */
  readonly load?: { running: number; queued: number }
  /** How large the main Session's context is; read from memory, so a per-second route may call it. */
  contextUsageSync?(): unknown
  /** The same reading, with the stored log's size; touches the disk, so only an archive or a diagnosis may call it. */
  contextUsage?(): Promise<unknown>
  /** The tickets a rotation would refuse over, by the executor's own rule: the ones whose worker holds a slot. */
  inFlight?(): Ticket[]
  /** Whether the current main Session is mid-turn (which also blocks archiving). */
  mainSessionBusy?(): boolean
  /** Whether a generation rotation is currently running. */
  readonly archiving?: boolean
}

export type HttpRes = {
  writeHead(s: number, h?: Record<string, string>): void
  end(b?: string | Buffer): void
}

export type HttpReq = {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  on(e: string, f: (c?: Buffer | Error) => void): void
}

export type { ArchivePreview }
