/** State projection, SSE live activity streaming, backfill helpers, and ticket/message query routes. */
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { conversationAliases, generationOf, inGeneration, readGenerations } from '../concierge-epoch.ts'
import { repliesOf } from '../concierge-lines.ts'
import type { Ticket } from '../core/model.ts'
import { ticketStage } from '../core/stage.ts'
import type { PanelContext } from './context.ts'
import type { FeedsApi } from './feeds.ts'
import { guard, json } from './http.ts'
import { LIVE_THINKING_MAX, applyAssistantStreamFrame, feedNextAt, latestLineSnippet, sentOf, stepsOf, tailClamp, toolDetailFromArgs } from './pure.ts'
import type { SchedulesApi } from './schedules.ts'
import type { Channel, CompletedLiveTrace, LivePulse, Role, Sent, Store, Workspace } from './types.ts'
import type { VerifyApi } from './verify.ts'

export function registerLive(
  panel: PanelContext,
  deps: {
    readOnboardingSummary: () => { configured: boolean; provider: string; api: string; baseUrl: string; model: string; reasoningEffort: string; apiKey: string; apiKeyMasked: string; savedKeyMasks?: Record<string, string>; envFile: string; httpProxy: string; noProxy: string }
    verify: VerifyApi
    schedules: SchedulesApi
    feeds: FeedsApi
  },
) {
  const {
    ctx, dropDir, conversation, sender, orchestrator, store,
    getStateRev, setStateRev, bumpStateRev, getLastStateSig, setLastStateSig, setOnDispatchedInbox,
    readStore, readUiPrefs, hasGit, appendReply, contextReading,
  } = panel
  const { readOnboardingSummary, verify, schedules, feeds } = deps
  const { extractToolSteps, liveSteps, warmLiveSteps, readTicketSessionEvents, readTicketStats, readVerify, autoVerify } = verify
  const { readSchedules, nextAtOf, pendingHistorySummary, schedulerTicks } = schedules
  const { readFeeds, feedTicks } = feeds

  /** 将底层模型/网络原始报错转为小白易懂的中文原因提示（保留原始摘要方便进一步排查）。 */
  const humanizeFailure = (rawReason: string): string => {
    const clean = rawReason.replace(/\s+/g, ' ').trim().slice(0, 300)
    if (!clean) return '执行遇到未知错误，请稍后重试或检查模型配置。'
    if (/\b401\b|invalid[_ ]api[_ ]key|unauthorized|incorrect api key|authentication/i.test(clean)) {
      return `模型 API Key 无效或已过期（401），请前往「设置 → 模型设置」重新核对并保存密钥。（原始信息：${clean}）`
    }
    if (/\b402\b|insufficient[_ ]balance|insufficient[_ ]quota|billing|payment required/i.test(clean)) {
      return `模型账户余额不足（402），请到服务商官网充值后再试。（原始信息：${clean}）`
    }
    if (/\b403\b|forbidden|permission denied|region|country/i.test(clean)) {
      return `当前 API Key 无权限访问或所在地区受限（403），请检查密钥权限或网络代理。（原始信息：${clean}）`
    }
    if (/\b429\b|rate[_ ]limit|too many requests/i.test(clean)) {
      return `模型接口请求过于频繁或触发限流（429），请稍等十几秒后再试。（原始信息：${clean}）`
    }
    if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network|socket hang up|timed out/i.test(clean)) {
      return `连接模型服务商失败或网络超时，请检查网络连接及「高级设置」中的代理配置。（原始信息：${clean}）`
    }
    return `这个任务没跑起来：${clean}`
  }

  /** 票在跑起来之前就失败了（prepare 失败之类），引擎不会产出报告，
   *  于是聊天里连一张卡都没有——失败成了隐形的。这里替它补一条回复。 */
  const backfillFailures = (allTickets?: Ticket[], allSent?: Sent[], allReplies?: ReturnType<typeof repliesOf>): number => {
    const replies = allReplies ?? repliesOf(dropDir)
    const known = new Set<string>()
    for (const reply of replies) {
      if (reply.kind === 'reply' && reply.ticket) known.add(reply.ticket)
    }
    let sent: Sent[] = []
    try { sent = allSent ?? sentOf(dropDir) } catch { return 0 }
    const byThread = new Map<string, string>()
    for (const entry of sent) if (entry.thread && entry.conversation) byThread.set(entry.thread, entry.conversation)
    // 一批补写只读一次代数表：每条都要问"这个会话现在是第几代"。
    let generations: Map<string, number> | undefined
    let written = 0
    for (const raw of allTickets ?? store.tickets.list()) {
      const stage = ticketStage(raw)
      // Only backfill terminal/delivery failures on the LATEST assignment — never a `person` attention question
      // (which the orchestrator answers via Outbox) and never a stale historical assignment from an earlier retry.
      const isFailureStage = stage.stage === 'ended'
        || (stage.stage === 'person' && (stage.action === 'failed' || stage.action === 'delivery'))
      if (!isFailureStage) continue
      const latestReport = raw.assignments.at(-1)?.report
      const reason = String(raw.delivery?.error ?? (latestReport && (latestReport.state === 'failed' || latestReport.state === 'blocked') ? latestReport.summary : '') ?? '')
      if (!reason) continue
      if (known.has(raw.id)) continue
      const origin = (raw.channels?.[0]?.address ?? {}) as Record<string, string>
      const thread = String(origin.thread ?? '')
      const conversation = String(origin.conversation ?? '') || byThread.get(thread) || ''
      if (!conversation || !thread) continue
      try {
        generations ??= readGenerations(readStore()).current
        const originEpoch = Number(origin.epoch)
        const ticketEpoch = Number.isInteger(originEpoch) && originEpoch >= 1 ? originEpoch : undefined
        appendReply({
          id: `failed-${raw.id}`, conversation, thread, kind: 'reply',
          ticket: raw.id,
          ...(ticketEpoch ? { epoch: ticketEpoch } : {}),
          text: humanizeFailure(reason),
          at: new Date().toISOString(),
        }, conversation, generations)
        known.add(raw.id)
        written++
      } catch { /* 写不进去下次再补 */ }
    }
    return written
  }
  // 长期运行防护：超过 5 分钟仍无 ignore 决策的旧未响应消息不再每次 state 轮询都重复打 N+1 SQLite 查询。
  const MAX_IGNORED_CHECKED = 2000
  const ignoredChecked = new Set<string>()
  const markIgnoredChecked = (id: string): void => {
    if (ignoredChecked.size >= MAX_IGNORED_CHECKED) {
      const oldest = ignoredChecked.values().next().value
      if (oldest) ignoredChecked.delete(oldest)
    }
    ignoredChecked.add(id)
  }
  const backfillIgnored = (allTickets?: Ticket[], allSent?: Sent[], allReplies?: ReturnType<typeof repliesOf>, currentStore?: Store): number => {
    const repo = store.decisions
    if (!repo?.byThread) return 0
    const replies = allReplies ?? repliesOf(dropDir)
    const known = new Set(replies.map(reply => reply.id))
    const answered = new Set(replies.map(reply => reply.thread))
    const ticketThreads = new Set((allTickets ?? store.tickets.list())
      .map(ticket => ((ticket.channels?.[0]?.address ?? {}) as Record<string, string>).thread).filter(Boolean))
    let generations: ReturnType<typeof readGenerations> | undefined
    const now = Date.now()
    let written = 0
    for (const entry of allSent ?? sentOf(dropDir)) {
      // 不等超时：决策一落地就回，人少等一分钟就是少骂一次街。每条消息有独立 thread，
      // 所以"这条已经被 ignore"和"后续又来一条被 accept"不会互相打脸。
      if (ticketThreads.has(entry.thread) || answered.has(entry.thread)) continue
      if (ignoredChecked.has(entry.id)) continue
      const key = `chat:${entry.conversation}:${entry.thread}`
      const decision = repo.byThread(key).filter(item => item.kind === 'ignore').at(-1)
      const said = decision?.reason?.find(reason => reason.code === 'said')?.values?.text
      if (!said || !decision) {
        const ts = Date.parse(entry.at)
        if (!Number.isNaN(ts) && now - ts > 300_000) markIgnoredChecked(entry.id)
        continue
      }
      const id = `ignored-${entry.id}`
      if (known.has(id)) {
        markIgnoredChecked(entry.id)
        continue
      }
      // 这条回复属于它所回的那条消息的那一代，不是"现在这一代"：补写迟到时，消息可能已经随归档冻结了。
      generations ??= readGenerations(currentStore ?? readStore())
      const entryEpoch = generationOf({ conversation: entry.conversation, ...entry.epoch !== undefined ? { epoch: entry.epoch } : {}, at: entry.at }, generations)
      appendReply({ id, conversation: entry.conversation, epoch: entryEpoch,
        thread: entry.thread, kind: 'reply', ticket: null, ignored: true, text: said, at: new Date().toISOString() },
      entry.conversation)
      known.add(id)
      markIgnoredChecked(entry.id)
      written++
    }
    return written
  }

  /** The background tickets, in the page's shape. Only read live zstd logs when `includeLive` is requested (drawer detail). */
  const tickets = (includeLive = false, preloaded?: Ticket[]): unknown[] => (preloaded ?? store.tickets.list())
    .slice()
    .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
    .slice(0, 120)
    .map(ticket => {
      const stage = ticketStage(ticket)
      const latest = ticket.assignments.at(-1)?.report
      const failed = ticket.assignments.map(a => a.report).filter(r => r && (r.state === 'failed' || r.state === 'blocked')).at(-1)
      // 这张票来自哪条消息：thread 能把票对回 sent 里的那一行，页面就还原出它是派给哪个成员的。
      const origin = (ticket.channels?.[0]?.address ?? {}) as Record<string, string>
      return {
        id: ticket.id, title: ticket.title,
        stage: stage.stage === 'person' ? `person/${stage.action}`
          : stage.stage === 'working' ? (stage.action ? 'working/queued' : 'working') : stage.stage,
        ...origin.thread ? { thread: origin.thread } : {},
        // The question stays a string so every reader of this view keeps working; the choices and the question's identity ride
        // beside it, because a click has to name the question it answers or a stale card could answer a replaced one.
        ...ticket.attention ? { attention: ticket.attention.question, attentionId: ticket.attention.id,
          ...ticket.attention.options?.length ? { attentionOptions: ticket.attention.options } : {} } : {},
        ...ticket.ended ? { outcome: ticket.ended.outcome, endedAt: ticket.ended.at } : {},
        ...ticket.ended?.reason ? { endReason: ticket.ended.reason } : {},
        ...latest ? { summary: latest.summary } : {},
        ...failed ? { failure: failed.summary } : {},
        ...ticket.delivery ? { deliveryError: ticket.delivery.error } : {},
        ...ticket.execution?.name ? { name: ticket.execution.name } : {},
        ...ticket.execution?.directory ? { directory: ticket.execution.directory } : {},
        createdAt: ticket.createdAt, updatedAt: ticket.ended?.at ?? ticket.updatedAt,
        rounds: ticket.assignments.length, steps: stepsOf(ticket),
        // 回归结果（如果跑过）：卡片上一个灯，抽屉里是它真实的输出
        ...(() => { const record = readVerify(ticket.id); return record ? { verify: record } : {} })(),
        ...(includeLive && stage.stage === 'working' ? { live: liveSteps(ticket.id) } : {}),
      }
    })

  /**
   * 主轮询只带摘要：一张票的 steps / live / summary 全文是 407 KB 里最大的一块（单张能到 3 KB），
   * 而列表页只需要"它现在在哪一步"。详情等抽屉打开时再拉 /concierge/ticket。
   */
  const summarizeTicket = (ticket: Record<string, unknown>): Record<string, unknown> => {
    const steps = (ticket.steps as Array<Record<string, unknown>> | undefined) ?? []
    const live = (ticket.live as unknown[] | undefined) ?? []
    const { steps: _steps, live: _live, ...rest } = ticket
    const summary = typeof rest.summary === 'string' ? rest.summary.slice(0, 400) : rest.summary
    return { ...rest, summary, stepCount: steps.length, liveCount: live.length,
      badSteps: steps.filter(s => ['failed', 'blocked', 'delivery'].includes(String(s.kind))).length }
  }
  /** 消息流只带最近这些条；更早的走 /concierge/messages?before= */
  const MESSAGE_WINDOW = 60

  // ── 状态 ──
  // 版本协商：状态没变就回 204。这个接口每次都返回 400 KB，一秒一次等于 1.4 GB/小时，
  // 而且前端拿到新对象就会重绘——"闪"的一半是它造成的。
  const sseClosers = new Set<() => void>()
  const sseBroadcasters = new Set<(chunk: string) => void>()
  const TOOL_ZH: Record<string, string> = {
    read: '正在读取文件',
    read_image: '正在查看图片',
    write: '正在写入文件',
    edit: '正在修改文件',
    str_replace_editor: '正在修改文件',
    glob: '正在查找文件',
    grep: '正在检索内容',
    bash: '正在执行命令',
    pwsh: '正在执行命令',
    web_search: '正在搜索资料',
    web_fetch: '正在抓取网页',
    skill: '正在调用技能',
    todo_write: '正在整理计划',
    subagent: '正在调用子助手',
    job_output: '正在读取任务输出',
    job_list: '正在查看后台任务',
    job_kill: '正在停止后台任务',
    office_render: '正在渲染文档预览',
    office_convert: '正在转换文档格式',
    office_recalculate: '正在重算表格公式',
    orchestrator_route: '正在分析任务',
    orchestrator_reply: '正在回复消息',
    orchestrator_read: '正在查询状态',
    orchestrator_dispatch: '正在安排处理',
    orchestrator_answer: '正在组织回复',
    orchestrator_report: '正在整理结果',
  }
  const livePulses = new Map<string, LivePulse>()
  let lastMasterTrace: CompletedLiveTrace | null = null
  let liveBroadcastTimer: ReturnType<typeof setTimeout> | null = null
  const currentLiveSnapshot = (): { master: LivePulse | null; workers: LivePulse[]; lastMaster: CompletedLiveTrace | null; serverNow: number } => {
    const nowMs = Date.now()
    let master: LivePulse | null = null
    const workers: LivePulse[] = []
    for (const [k, p] of livePulses) {
      if (p.status === 'idle' && nowMs - p.updatedAt > 15_000) { livePulses.delete(k); continue }
      if (p.scope === 'master') master = p
      else workers.push(p)
    }
    if (lastMasterTrace && nowMs - lastMasterTrace.at > 5 * 60_000) lastMasterTrace = null
    return { master, workers, lastMaster: lastMasterTrace, serverNow: nowMs }
  }
  const scheduleLiveBroadcast = (): void => {
    if (!sseBroadcasters.size || liveBroadcastTimer) return
    liveBroadcastTimer = setTimeout(() => {
      liveBroadcastTimer = null
      if (!sseBroadcasters.size) return
      const payload = `event: live\ndata: ${JSON.stringify(currentLiveSnapshot())}\n\n`
      for (const emit of [...sseBroadcasters]) emit(payload)
    }, 120)
    liveBroadcastTimer.unref?.()
  }
  setOnDispatchedInbox(() => {
    const prevMaster = livePulses.get('master')
    if (!prevMaster || prevMaster.status !== 'running') {
      const nowMs = Date.now()
      livePulses.set('master', {
        scope: 'master',
        status: 'running',
        phase: 'queued',
        action: '消息已送达，助手正在接手…',
        snippet: '',
        thinking: '',
        draft: '',
        tools: [],
        startedAt: nowMs,
        updatedAt: nowMs,
      })
      scheduleLiveBroadcast()
    }
  })
  const describeSessionTarget = (sessionId: string): { scope: 'master' | 'worker'; ticketId?: string } | null => {
    const id = String(sessionId || '')
    if (!id) return null
    const workerMatch = /^worker-(.+)$/.exec(id)
    if (workerMatch) return { scope: 'worker', ticketId: workerMatch[1] }
    if (id.includes('master') || id === (orchestrator as { masterId?: string }).masterId) return { scope: 'master' }
    return null
  }
  const extractPulseFromEvent = (event: Record<string, unknown>): { action?: string; snippet?: string; thinking?: string; phase?: LivePulse['phase']; toolDone?: string } | null => {
    const type = String(event?.type ?? '')
    const data = (event?.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
    if (type === 'assistant/message') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown>
      const content = Array.isArray(msg.content) ? msg.content : []
      let action = ''
      let snippet = ''
      let thinking = ''
      let phase: LivePulse['phase'] | undefined
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const part = block as Record<string, unknown>
        if (part.type === 'tool_use' || part.type === 'toolCall' || part.type === 'tool-call' || typeof part.name === 'string') {
          const name = String(part.name ?? '')
          const label = TOOL_ZH[name] || (name ? `正在调用 ${name}` : '')
          if (label) {
            const detail = toolDetailFromArgs(part.input ?? part.arguments)
            action = detail ? `${label}：${detail}` : label
            phase = 'tool'
          }
        } else if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          snippet = part.text.trim().replace(/\s+/g, ' ').slice(0, 140)
          if (!phase) phase = 'answering'
        } else if ((part.type === 'thinking' || part.type === 'reasoning') && (typeof part.thinking === 'string' || typeof part.text === 'string')) {
          const t = String(part.thinking ?? part.text ?? '').trim()
          if (t) {
            thinking = tailClamp(t, LIVE_THINKING_MAX)
            if (!action) action = '正在深度思考…'
            if (!snippet) snippet = latestLineSnippet(t, 140)
            if (!phase) phase = 'thinking'
          }
        }
      }
      if (action || snippet || thinking) return { action: action || '正在组织回复…', snippet, ...(thinking ? { thinking } : {}), ...(phase ? { phase } : {}) }
    }
    if (type === 'tool/call' || type === 'tool/start') {
      const name = String(data.name ?? data.tool ?? '')
      if (name) return { action: TOOL_ZH[name] || `正在调用 ${name}`, phase: 'tool' }
    }
    if (type === 'tool/result') {
      const name = String(data.name ?? data.tool ?? '')
      return { action: name ? `${(TOOL_ZH[name] || name).replace(/^正在/, '已完成')}，继续分析中…` : '工具返回结果，继续分析中…', phase: 'thinking', ...(name ? { toolDone: name } : {}) }
    }
    return null
  }
  // Watch outbox/inbox file growth & agent status events so SSE pushes live updates immediately instead of waiting 30s.
  let lastOutboxStamp = ''
  const checkLiveFilesForSse = (): void => {
    if (!sseClosers.size) return
    try {
      const ob = join(dropDir, 'outbox.jsonl')
      const ib = join(dropDir, 'inbox.jsonl')
      const os = existsSync(ob) ? statSync(ob) : null
      const is = existsSync(ib) ? statSync(ib) : null
      const stamp = `${os?.size ?? 0}:${os?.mtimeMs ?? 0}|${is?.size ?? 0}:${is?.mtimeMs ?? 0}|${orchestrator.load?.running ?? 0}:${orchestrator.load?.queued ?? 0}`
      if (lastOutboxStamp && stamp !== lastOutboxStamp) {
        bumpStateRev()
      }
      lastOutboxStamp = stamp
    } catch { /* ignore */ }
  }
  ctx.effect(() => {
    const onEvent = (ctx as unknown as { on?: (event: string, listener: (...args: unknown[]) => void) => () => void }).on
    const offStatus = typeof onEvent === 'function'
      ? onEvent.call(ctx, 'agent/status', (payload: unknown) => {
        bumpStateRev()
        const p = (payload && typeof payload === 'object' ? payload : {}) as { agent?: { id?: string; session?: { id?: string } }; status?: string }
        const target = describeSessionTarget(String(p.agent?.session?.id ?? p.agent?.id ?? ''))
        if (!target) return
        const key = target.ticketId ? `worker:${target.ticketId}` : 'master'
        const status = p.status === 'running' ? 'running' : 'idle'
        const prev = livePulses.get(key)
        const nowMs = Date.now()
        if (target.scope === 'master' && status === 'idle' && prev?.status === 'running') {
          if ((prev.thinking && prev.thinking.trim()) || (prev.tools && prev.tools.length)) {
            lastMasterTrace = {
              at: nowMs,
              elapsedMs: Math.max(0, nowMs - (prev.startedAt ?? prev.updatedAt)),
              ...(prev.thinking?.trim() ? { thinking: prev.thinking.trim() } : {}),
              ...(prev.tools?.length ? { tools: prev.tools.map(t => ({ ...t, done: true })) } : {}),
            }
          }
        }
        livePulses.set(key, {
          scope: target.scope,
          ...(target.ticketId ? { ticketId: target.ticketId } : {}),
          status,
          phase: status === 'running' ? (prev?.status === 'running' && prev.phase && prev.phase !== 'queued' ? prev.phase : 'thinking') : 'idle',
          action: status === 'running' ? (prev?.status === 'running' && prev.phase !== 'queued' && prev.action ? prev.action : (target.scope === 'master' ? '助手正在思考…' : '执行中…')) : '',
          snippet: status === 'running' ? (prev?.snippet ?? '') : '',
          thinking: status === 'running' ? (prev?.thinking ?? '') : '',
          draft: status === 'running' ? (prev?.draft ?? '') : '',
          tools: status === 'running' ? (prev?.tools ?? []) : [],
          startedAt: status === 'running' ? (prev?.status === 'running' && prev.startedAt ? prev.startedAt : nowMs) : undefined,
          updatedAt: nowMs,
        })
        scheduleLiveBroadcast()
      })
      : () => {}
    const offStream = typeof onEvent === 'function'
      ? onEvent.call(ctx, 'agent/assistant-stream', (payload: unknown) => {
        const p = (payload && typeof payload === 'object' ? payload : {}) as {
          agent?: { id?: string; session?: { id?: string } }
          frame?: Record<string, unknown>
        }
        const frame = p.frame
        if (!frame || typeof frame !== 'object') return
        let sid = String(p.agent?.session?.id ?? p.agent?.id ?? '')
        if (!sid && typeof frame.attemptId === 'string') {
          const sepIdx = frame.attemptId.lastIndexOf(':')
          if (sepIdx > 0) sid = frame.attemptId.slice(0, sepIdx)
        }
        const target = describeSessionTarget(sid)
        if (!target) return
        const key = target.ticketId ? `worker:${target.ticketId}` : 'master'
        const updated = applyAssistantStreamFrame(livePulses.get(key), target, frame, TOOL_ZH)
        if (!updated) return
        livePulses.set(key, updated)
        scheduleLiveBroadcast()
      })
      : () => {}
    const offSession = typeof onEvent === 'function'
      ? onEvent.call(ctx, 'session/event', (session: unknown, event: unknown) => {
        const sid = session && typeof session === 'object' ? String((session as { id?: unknown }).id ?? '') : ''
        const target = describeSessionTarget(sid)
        if (!target || !event || typeof event !== 'object') return
        const parsed = extractPulseFromEvent(event as Record<string, unknown>)
        if (!parsed) return
        const key = target.ticketId ? `worker:${target.ticketId}` : 'master'
        const prev = livePulses.get(key)
        const nowMs = Date.now()
        const tools = prev?.tools ? prev.tools.map(t => ({ ...t })) : []
        if (parsed.toolDone) {
          for (const t of tools) if (t.name === parsed.toolDone) t.done = true
        }
        livePulses.set(key, {
          scope: target.scope,
          ...(target.ticketId ? { ticketId: target.ticketId } : {}),
          status: 'running',
          phase: parsed.phase ?? prev?.phase ?? 'thinking',
          action: parsed.action || prev?.action || '处理中…',
          snippet: parsed.snippet ?? prev?.snippet ?? '',
          thinking: parsed.thinking ? (prev?.thinking && prev.thinking.includes(parsed.thinking.slice(0, 40)) ? prev.thinking : parsed.thinking) : (prev?.thinking ?? ''),
          draft: prev?.draft ?? '',
          tools,
          startedAt: prev?.startedAt ?? nowMs,
          updatedAt: nowMs,
        })
        scheduleLiveBroadcast()
      })
      : () => {}
    return () => {
      offStatus()
      offStream()
      offSession()
      if (liveBroadcastTimer) { clearTimeout(liveBroadcastTimer); liveBroadcastTimer = null }
      for (const close of [...sseClosers]) close()
      sseClosers.clear()
      sseBroadcasters.clear()
    }
  }, 'concierge: sse lifecycle')
  const stateSig = (body: Record<string, unknown>): string => {
    const tickets = (body.tickets as Array<Record<string, unknown>> | undefined) ?? []
    const schedules = (body.schedules as Array<Record<string, unknown>> | undefined) ?? []
    const workspaces = (body.workspaces as Array<Workspace> | undefined) ?? []
    const channels = (body.channels as Array<Channel> | undefined) ?? []
    const roles = (body.roles as Array<Role> | undefined) ?? []
    const sent = (body.sent as Array<Sent> | undefined) ?? []
    const replies = (body.replies as Array<Record<string, unknown>> | undefined) ?? []
    const context = body.context as { ratio?: number; usedTokens?: number; compactions?: number; contextWindow?: number } | undefined
    const ready = body.ready as { apiConfigured?: boolean; healthErrCount?: number; autoFailedCount?: number; setupProblem?: unknown } | undefined
    const pendingHistory = (body.pendingHistory as unknown[] | undefined) ?? []
    return JSON.stringify([
      tickets.map(t => [t.id, t.stage, t.updatedAt, t.stepCount ?? 0, t.liveCount ?? 0, t.attentionId ?? '',
        (t.verify as { ok?: boolean } | undefined)?.ok ?? null]),
      schedules.map(s => [s.id, s.enabled, s.status, s.lastAt, s.nextAt]),
      workspaces.map(w => [w.id, w.name, w.dir, w.currentEpoch ?? 1, (w.epochs ?? []).length]),
      channels.map(c => [c.id, c.workspaceId, c.kind, c.name, c.roleIds]),
      roles.map(r => [r.id, r.name, r.color, r.prompt, r.model?.provider ?? '', r.model?.model ?? '', r.model?.reasoningEffort ?? '']),
      [sent.length, sent.at(-1)?.id ?? '', sent.filter(s => s.orphan).length, sent.filter(s => s.judging).length],
      [replies.length, replies.at(-1)?.id ?? ''],
      (body.feeds as Array<Record<string, unknown>> | undefined)?.map(f => [f.id, f.enabled, f.status, f.lastAt, f.note]) ?? [],
      context ? [context.contextWindow !== undefined ? Math.floor((context.ratio ?? 0) * 20) : -1,
        context.compactions ?? 0] : null,
      ready ? [ready.apiConfigured, ready.healthErrCount, ready.autoFailedCount, Boolean(ready.setupProblem)] : null,
      pendingHistory.length,
      body.prefs ?? null,
    ])
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/state',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const value = readStore()
      // 老数据把频道名、频道 id 去掉前缀、甚至工作区名当作 conversation 用；
      // 给每个频道补上它能认的全部别名，前端才能把老消息归位。
      const aliases = conversationAliases(value)
      // 一次 state 请求只读一次 SQLite 工单表与增量缓存的 inbox/outbox，供 backfill 与视图共享。
      const allTickets = store.tickets.list()
      const allSent = sentOf(dropDir)
      let allReplies = repliesOf(dropDir)
      // 一条消息出去之后没人接：既没有开出票，也没有任何回复。先把协调者自己的 ignore 理由补发回来，
      // 再给剩下的（比如判定超时的）标 orphan，页面就能提示补一句。
      let backfilled = 0
      try { backfilled += backfillIgnored(allTickets, allSent, allReplies, value) } catch {}
      try { backfilled += backfillFailures(allTickets, allSent, allReplies) } catch {}
      if (backfilled > 0) allReplies = repliesOf(dropDir)
      // 只读回看某一代：默认是当前代。旧代的消息一概不改动，归档时也没有重写历史文件，所以这里只是按代数过滤。
      // 当前代也要过滤：每个会话各按自己工作区的 currentEpoch，消息的 conversation 走别名落到那个会话上。
      const viewedEpoch = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('epoch') ?? '')
      const viewingPast = Number.isInteger(viewedEpoch) && viewedEpoch >= 1
      const generations = readGenerations(value)
      const inEpoch = (entry: { conversation: string; epoch?: number }): boolean =>
        inGeneration(entry, viewingPast ? viewedEpoch : null, generations)
      const replies = allReplies.filter(inEpoch)
      const ticketThreads = new Set(allTickets
        .map(ticket => ((ticket.channels?.[0]?.address ?? {}) as Record<string, string>).thread)
        .filter(Boolean))
      const replyThreads = new Set(replies.map(reply => reply.thread))
      const now = Date.now()
      const sent = allSent.filter(inEpoch).map(entry => {
        const age = now - Date.parse(entry.at)
        const untaken = !ticketThreads.has(entry.thread) && !replyThreads.has(entry.thread)
        if (!untaken) return entry
        // 判定要模型跑几十秒，这段时间人看到的是"什么都没发生"——那是最难受的一段。先说是"评估中"，
        // 真的超时才降级成 orphan（判定丢了）。
        return age > 120_000 ? { ...entry, orphan: true } : { ...entry, judging: true }
      })
      const body = { conversation, sender, defaultConversation: conversation, ...value, aliases,
        // 代数：当前代、已归档的几代、以及这一份数据是替哪一代取的。前端据此画下拉和只读横幅。
        generations: value.workspaces.map(w => ({ workspaceId: w.id, currentEpoch: w.currentEpoch ?? 1,
          epochs: (w.epochs ?? []).map(e => ({ epoch: e.epoch, archivedAt: e.archivedAt, ...e.note ? { note: e.note } : {},
            ...e.carryOverSummary ? { carryOverSummary: e.carryOverSummary } : {},
            // 每一代关掉时的读数。没有它，"一代到底跑到多大才被换掉"这个问题永远没有答案——
            // 归档后旧会话就冻结了，这是唯一能留下这个数字的时刻。
            ...e.context ? { context: e.context } : {} })) })),
        viewingEpoch: viewingPast ? viewedEpoch : null,
        // 「当前这一代还有多少上下文」：每秒轮询，所以只用内存读数，不碰磁盘（`stat` 留给归档预览和管理接口）。
        context: contextReading(),
        tickets: tickets(false, allTickets).map(ticket => summarizeTicket(ticket as Record<string, unknown>)),
        replies: replies.slice(-MESSAGE_WINDOW),
        sent: sent.slice(-MESSAGE_WINDOW),
        hasMore: { replies: replies.length > MESSAGE_WINDOW, sent: sent.length > MESSAGE_WINDOW },
        // 定时任务 + 它自己的心跳：面板顶部那个灯靠这两样证明"它还活着"
        pendingHistory: pendingHistorySummary(),
        schedules: readSchedules().map(schedule => ({
          ...schedule,
          nextAt: new Date(nextAtOf(schedule)).toISOString(),
          due: schedule.enabled && nextAtOf(schedule) <= Date.now(),
          overdueMs: schedule.enabled ? Math.max(0, Date.now() - nextAtOf(schedule)) : 0,
        })),
        scheduler: { at: schedulerTicks.at ? new Date(schedulerTicks.at).toISOString() : null, fired: schedulerTicks.fired },
        // 订阅源：同样要有"它还在跑"的证据，否则等于没有
        feeds: readFeeds().map(feed => {
          const every = Math.max(300, feed.everySeconds ?? 1800) * 1000
          const last = feed.lastAt ? Date.parse(feed.lastAt) : NaN
          const next = feedNextAt(feed)
          // 「假绿」：一条源停了/过期了，它上一次写的"都正常"会一直挂在那儿，
          // 而那个"正常"是几小时前的。所以新鲜度必须是一等字段，不能靠 note 里的自然语言。
          const ageMs = isNaN(last) ? null : Date.now() - last
          const fresh: { state: 'fresh' | 'stale' | 'never' | 'disabled' | 'failed'; stale: boolean } =
            !feed.enabled ? { state: 'disabled', stale: true }
              : ageMs === null ? { state: 'never', stale: true }
                : ageMs > every * 2 ? { state: 'stale', stale: true }
                  : feed.status === 'failed' ? { state: 'failed', stale: true }
                    : { state: 'fresh', stale: false }
          // 过期/暂停时把 note 改写掉：不允许再拿旧数据说"正常"
          const note = fresh.stale && feed.note
            ? `${feed.note} · 但这是${fresh.state === 'disabled' ? '暂停前' : ` ${Math.round((ageMs ?? 0) / 60000)} 分钟前`}的数据，不能当成正常`
            : feed.note
          return { ...feed, note, nextAt: new Date(next).toISOString(),
            freshness: { ...fresh, ageMs }, overdueMs: feed.enabled ? Math.max(0, Date.now() - next) : 0 }
        }),
        feedTicks: { at: feedTicks.at ? new Date(feedTicks.at).toISOString() : null, fired: feedTicks.fired },
        ready: (() => {
          const ob = readOnboardingSummary()
          const healthVals = Object.values((orchestrator.health ?? {}) as Record<string, { state?: string }>)
          const healthErrCount = healthVals.filter(v => v?.state === 'error').length + (orchestrator.setupProblem ? 1 : 0)
          const scheds = readSchedules()
          const fds = readFeeds()
          const autoFailedCount = scheds.filter(s => s.enabled && s.status === 'failed').length
            + fds.filter(f => f.enabled && f.status === 'failed').length
          return {
            apiConfigured: ob.configured,
            provider: ob.provider,
            desktopMode: process.env.DSH_SUPERAGENT_DESKTOP === '1',
            hasGit: hasGit(),
            setupProblem: orchestrator.setupProblem ?? null,
            healthErrCount,
            autoFailedCount,
          }
        })(),
        prefs: readUiPrefs(),
        liveActivity: currentLiveSnapshot(),
        serverNow: Date.now(),
      } as Record<string, unknown>
      // 只读回看旧代不碰全局 lastStateSig / stateRev，避免双标签看不同代互相触发 SSE 刷新风暴。
      if (viewingPast) {
        json(res, { rev: getStateRev(), ...body })
        return
      }
      const sig = stateSig(body)
      // 只有"状态没变"且"客户端手里就是这一版"才回 204；否则新开的标签页会永远拿不到数据。
      const clientRev = Number(new URL(req.url ?? '/concierge/state', 'http://localhost').searchParams.get('rev') ?? '')
      if (sig === getLastStateSig() && getStateRev() > 0 && clientRev === getStateRev()) {
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (sig !== getLastStateSig()) { setLastStateSig(sig); setStateRev(getStateRev() + 1) }
      else if (getStateRev() === 0) setStateRev(1)
      json(res, { rev: getStateRev(), ...body })
      // 等人工验收的票，自动跑一次最小回归（不阻塞这次响应）：这次改动到底有没有把东西弄坏，
      // 不该等人点开抽屉才发现。
      autoVerify(allTickets)
    },
  }), 'concierge: state')

  /**
   * 变化通知（SSE）：只推"版本号变了"，不推数据。页面收到就按 ?rev= 拉一次，
   * 拉回来是 204 就什么都不做。这样静止期没有轮询，也不需要 WebSocket 那套连接治理。
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/events',
    handler: (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      let closed = false
      const safeWrite = (chunk: string): boolean => {
        if (closed || res.writableEnded || res.destroyed) { stop(); return false }
        try { res.write(chunk); return true } catch { stop(); return false }
      }
      let hard: ReturnType<typeof setTimeout> | undefined
      const stop = (): void => {
        if (closed) return
        closed = true
        sseClosers.delete(stop)
        sseBroadcasters.delete(emit)
        clearInterval(tick)
        if (hard) clearTimeout(hard)
        try { res.end() } catch { /* already closed */ }
      }
      const emit = (chunk: string): void => {
        if (safeWrite(chunk)) lastPing = Date.now()
      }
      sseClosers.add(stop)
      sseBroadcasters.add(emit)
      let seen = -1
      let lastPing = Date.now()
      const tick = setInterval(() => {
        checkLiveFilesForSse()
        const curRev = getStateRev()
        if (curRev !== seen) { seen = curRev; if (safeWrite('data: ' + curRev + '\n\n')) lastPing = Date.now() }
        else if (Date.now() - lastPing > 25_000) { if (safeWrite(': ping\n\n')) lastPing = Date.now() }
      }, 500)
      tick.unref?.()
      safeWrite(': connected\n\n')
      const initSnap = currentLiveSnapshot()
      if (initSnap.master?.status === 'running' || initSnap.workers.some(w => w.status === 'running')) {
        safeWrite(`event: live\ndata: ${JSON.stringify(initSnap)}\n\n`)
      }
      req.on('close', stop)
      hard = setTimeout(stop, 10 * 60_000)
      hard.unref?.()
    },
  }), 'concierge: events')

  /** 一张票的完整详情（步骤、实时动作、完整摘要、会话统计）：主轮询不带它，抽屉打开时才要。 */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/ticket',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const id = new URL(req.url ?? '/concierge/ticket', 'http://localhost').searchParams.get('id') ?? ''
      await warmLiveSteps(id)
      // 用和 /concierge/state 同一套视图（含 steps / live / verify / stats），而不是原始存储对象。
      const ticket = (tickets(true) as Array<Record<string, unknown>>).find(item => item.id === id)
      if (!ticket) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); res.end('{"error":"no such ticket"}'); return }
      const stats = await readTicketStats(id)
      json(res, { ticket: stats ? { ...ticket, stats } : ticket })
    },
  }), 'concierge: ticket')

  /** 导出单张工单的完整会话轨迹（Markdown 复盘报告或 JSON 排障日志）。 */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/ticket/export',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/concierge/ticket/export', 'http://localhost')
      const id = (url.searchParams.get('id') ?? '').trim()
      const format = (url.searchParams.get('format') ?? 'md').toLowerCase()
      const ticket = (tickets(true) as Array<Record<string, unknown>>).find(item => item.id === id)
      if (!ticket) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); res.end('{"error":"no such ticket"}'); return }
      const events = await readTicketSessionEvents(id, 4096)
      const stats = await readTicketStats(id)
      const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'ticket'
      if (format === 'json') {
        const body = JSON.stringify({ exportedAt: new Date().toISOString(), ticket, stats, eventCount: events.length, events }, null, 2)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="ticket-${safeId}.json"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(body)
        return
      }
      const toolCalls = extractToolSteps(events, 200)
      const lines = [
        `# 工单复盘报告：${String(ticket.title ?? id)}`,
        '',
        `- **工单 ID**：\`${id}\``,
        `- **状态**：\`${String(ticket.stage ?? 'unknown')}\`${ticket.outcome ? `（结果：\`${String(ticket.outcome)}\`）` : ''}`,
        `- **创建时间**：${String(ticket.createdAt ?? '')}`,
        `- **工作目录**：\`${String(ticket.directory ?? '')}\``,
        ...(stats ? [`- **会话统计**：${stats.turns} 轮 / ${stats.steps} 步 · 模型 ${stats.llmMs}ms · 工具 ${stats.toolMs}ms · 输出 ${stats.decodeTokens} tokens`] : []),
        '',
        '## 摘要',
        '',
        String(ticket.summary ?? '（无摘要）'),
        '',
        `## 工具调用轨迹（共 ${toolCalls.length} 条）`,
        '',
        ...(toolCalls.length
          ? toolCalls.map((s, idx) => `${idx + 1}. \`${s.at}\` **${s.tool}**${s.detail ? ` — ${s.detail}` : ''}`)
          : ['（无工具调用记录）']),
        '',
      ]
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="ticket-${safeId}.md"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(lines.join('\n'))
    },
  }), 'concierge: ticket export')

  /** 更早的消息：滚到顶部要，别塞进每秒的轮询。同样按代数过滤：回看旧代时只看那一代，当前视图只看当前代。 */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/messages',
    handler: (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/concierge/messages', 'http://localhost')
      const before = url.searchParams.get('before') ?? ''
      const beforeSent = url.searchParams.get('beforeSent') ?? ''
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 60)))
      const viewed = Number(url.searchParams.get('epoch') ?? '')
      const viewing = Number.isInteger(viewed) && viewed >= 1 ? viewed : null
      const generations = readGenerations(readStore())
      const replies = repliesOf(dropDir).filter(reply => inGeneration(reply, viewing, generations))
      const at = before ? replies.findIndex(reply => 'id' in reply && String(reply.id) === before) : replies.length
      const end = at < 0 ? replies.length : at
      const sentAll = sentOf(dropDir).filter(entry => inGeneration(entry, viewing, generations))
      const sentAt = beforeSent ? sentAll.findIndex(entry => String(entry.id) === beforeSent) : sentAll.length
      const sentEnd = sentAt < 0 ? sentAll.length : sentAt
      json(res, {
        replies: replies.slice(Math.max(0, end - limit), end),
        sent: sentAll.slice(Math.max(0, sentEnd - limit), sentEnd),
        hasMore: end - limit > 0,
        hasMoreSent: sentEnd - limit > 0,
      })
    },
  }), 'concierge: messages')
}
