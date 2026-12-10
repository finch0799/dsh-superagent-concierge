/** Scheduled triggers, missed-history confirmation queue, and `/schedule` / `/history-pending` routes. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Request as InboxRequest } from '../concierge-lines.ts'
import type { Ticket } from '../core/model.ts'
import { cronNext } from '../infra/cron.ts'
import type { PanelContext } from './context.ts'
import { guard, json, readJsonBody, send } from './http.ts'
import { parseDailyAt, scheduleNextAt } from './pure.ts'
import type { PendingHistoryItem, Schedule, Store } from './types.ts'

export function registerSchedules(panel: PanelContext) {
  const {
    ctx, sender, orchestrator, store, stateDir, memoryKb,
    bumpStateRev, writeJsonAtomic, readStore,
    dispatchIn, queueDispatchFast, standingIntent,
  } = panel

  // ── 定时触发（M1：无人值守底座）──
  // 没有第二套派活代码：到点就往 inbox 写一条和人工消息同构的请求，后面全走既有链路。
  const scheduleFile = join(stateDir, 'concierge-schedule.json')
  const schedulerTicks = { at: 0, fired: 0 }
  const readSchedules = (): Schedule[] => {
    if (!existsSync(scheduleFile)) return []
    try {
      const raw = JSON.parse(readFileSync(scheduleFile, 'utf8')) as { schedules?: Schedule[] }
      return (raw.schedules ?? []).filter(item => item && typeof item.id === 'string')
    } catch { return [] }
  }
  const writeSchedules = (list: Schedule[]): void => {
    writeJsonAtomic(scheduleFile, { schedules: list })
  }
  /** 下一次该跑的时间戳。cron / dailyAt / everySeconds 统一走可单测的 `scheduleNextAt`。 */
  const nextAtOf = (schedule: Schedule): number => scheduleNextAt(schedule)
  /** 真的派出去：和 /concierge/send 同样的消息头、同样的角色规矩，只是署名是"定时任务"。 */
  const fireSchedule = (schedule: Schedule, value: Store): { id: string; thread: string }[] => {
    const channel = value.channels.find(item => item.id === schedule.channelId)
    if (!channel) throw new Error('定时任务指向的会话不存在')
    const workspace = value.workspaces.find(item => item.id === channel.workspaceId)
    const roles = (schedule.roleIds ?? [])
      .map(id => value.roles.find(role => role.id === id))
      .filter((role): role is NonNullable<typeof role> => Boolean(role))
    const repo = workspace ? existsSync(join(workspace.dir, '.git')) : false
    const header = [
      workspace ? `[工作区 ${workspace.name} · ${workspace.dir}]` : '',
      `[定时任务 ${schedule.name}]`,
    ].filter(Boolean).join('')
    const sandbox = repo && workspace
      ? `[工作目录] 你的工作目录是「${workspace.name}」仓库的一个 git worktree（独立分支 ticket/*），它就是 ${workspace.dir} 的替身。`
        + `\n下面提到的 ${workspace.dir} 一律指你的工作目录里的同名子路径；不要直接改 ${workspace.dir} 本体，也不要切分支。`
        + '\n提交身份已经配好：直接 git add / git commit 即可，不要去查或改 git config。'
      : ''
    const stamp = Date.now().toString(36)
    const results: { id: string; thread: string }[] = []
    const intent = standingIntent()
    let recalledBlock = ''
    try {
      recalledBlock = memoryKb.recallForPrompt(schedule.text, {
        workspaceId: workspace?.id, channelId: channel.id, maxChars: 800,
      }).block
    } catch { /* non-fatal */ }
    for (const [index, role] of (roles.length ? roles : [undefined]).entries()) {
      const id = `sched-${stamp}-${index}${Math.random().toString(36).slice(2, 6)}`
      const thread = `sched-${id.slice(-6)}`
      const rules = role?.prompt ? `\n[这个角色的规矩] ${role.prompt}` : ''
      const payload = `${header}${sandbox ? '\n' + sandbox : ''}${rules}${intent}${recalledBlock ? '\n' + recalledBlock : ''}\n${schedule.text}`
      // scheduled 会被 outbox 之外的地方读到：页面靠它把这条渲染成"定时任务"而不是"我说的"
      const request = { id, conversation: channel.id, thread, from: sender, text: payload,
        display: schedule.text, scheduled: schedule.name, at: new Date().toISOString(),
        ...role ? { role: role.id } : {} }
      queueDispatchFast(thread, () => dispatchIn(request))
      results.push({ id, thread })
    }
    return results
  }

  const historyFile = join(stateDir, 'concierge-history-pending.json')
  const readPendingHistory = (): PendingHistoryItem[] => {
    if (!existsSync(historyFile)) return []
    try {
      const raw = JSON.parse(readFileSync(historyFile, 'utf8')) as { items?: PendingHistoryItem[] }
      return Array.isArray(raw.items) ? raw.items.filter(item => item && typeof item.id === 'string') : []
    } catch { return [] }
  }
  const writePendingHistory = (items: PendingHistoryItem[]): void => {
    writeJsonAtomic(historyFile, { items: items.slice(0, 20) })
    bumpStateRev()
  }
  const enqueuePendingHistory = (incoming: PendingHistoryItem[]): number => {
    if (!incoming.length) return 0
    const cur = readPendingHistory()
    const known = new Set(cur.map(x => x.key))
    const added: PendingHistoryItem[] = []
    for (const item of incoming) {
      if (known.has(item.key)) continue
      known.add(item.key)
      added.push(item)
    }
    if (!added.length) return 0
    writePendingHistory([...added, ...cur].slice(0, 20))
    return added.length
  }
  const pendingHistorySummary = () => readPendingHistory().map(({ requests: _req, ...rest }) => rest)

  /** 每 15 秒看一轮：到期的就跑，跑完把 lastAt 落盘（失败也落盘，否则会每 15 秒重试刷屏）。 */
  const tickSchedules = (): void => {
    let list: Schedule[]
    try { list = readSchedules() } catch { return }
    schedulerTicks.at = Date.now()
    if (!list.length) return
    let value: Store
    try { value = readStore() } catch { return }
    let changed = false
    let tickets: Ticket[] = []
    try { tickets = store.tickets.list() } catch { tickets = [] }
    for (const schedule of list) {
      if (!schedule.enabled) continue
      const nextAt = nextAtOf(schedule)
      if (nextAt > Date.now()) continue
      const at = new Date().toISOString()
      const overdueMs = Date.now() - nextAt
      // 离线超过 2 小时错过的定时任务绝不自动补跑挤爆队列：转入历史待确认队列，由人决定是否补跑。
      if ((schedule.cron || schedule.dailyAt) && overdueMs > 2 * 3_600_000) {
        enqueuePendingHistory([{
          id: `hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          key: `sched:${schedule.id}:${new Date(nextAt).toISOString().slice(0, 13)}`,
          kind: 'schedule',
          sourceName: schedule.name,
          channelId: schedule.channelId,
          title: schedule.text.slice(0, 80),
          date: new Date(nextAt).toISOString(),
          ageHours: Math.max(2, Math.round(overdueMs / 3_600_000)),
          createdAt: at,
          scheduleId: schedule.id,
        }])
        schedule.status = 'skipped'
        schedule.note = '离线错过计划时间，已转入历史待确认'
        schedule.lastAt = at
        changed = true
        continue
      }
      // 上一轮还没跑完就别再开一张：否则一个 60 秒的定时任务会把票池刷爆。
      const previous = schedule.lastThread
        ? tickets.find(ticket => ((ticket.channels?.[0]?.address ?? {}) as Record<string, string>).thread === schedule.lastThread)
        : undefined
      if (previous && !previous.ended) {
        schedule.status = 'skipped'
        schedule.note = '上一轮还没跑完'
        schedule.lastAt = at
        changed = true
        continue
      }
      try {
        const results = fireSchedule(schedule, value)
        schedule.status = 'fired'
        schedule.lastThread = results.at(-1)?.thread
        schedule.note = ''
        schedulerTicks.fired++
      } catch (error) {
        schedule.status = 'failed'
        schedule.note = error instanceof Error ? error.message : String(error)
      }
      schedule.lastAt = at
      changed = true
    }
    if (changed) { try { writeSchedules(list) } catch { /* 写不进去就下一轮再试 */ } }
  }
  // 起一个自己的心跳：15 秒一轮，启动 3 秒后先跑一次（不然刚加的任务要等 15 秒）
  ctx.effect(() => {
    const timer = setInterval(tickSchedules, 15_000)
    const first = setTimeout(tickSchedules, 3_000)
    return () => { clearInterval(timer); clearTimeout(first) }
  }, 'concierge: scheduler')

  // ── 定时任务 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/schedule',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        json(res, { file: scheduleFile, schedules: readSchedules().map(schedule => ({
          ...schedule, nextAt: new Date(nextAtOf(schedule)).toISOString() })) })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, true)) return
      let body: Record<string, unknown> = {}
      try {
        const parsed = await readJsonBody(req)
        body = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
      } catch (error) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        return
      }
      const action = String(body.action ?? 'list')
      const text = (value: unknown, field: string): string => {
        if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} 不能为空`)
        return value.trim()
      }
      try {
        const list = readSchedules()
        if (action === 'add') {
          const every = body.everySeconds === undefined ? undefined : Number(body.everySeconds)
          const dailyAt = typeof body.dailyAt === 'string' && body.dailyAt.trim() ? body.dailyAt.trim() : undefined
          const cron = typeof body.cron === 'string' && body.cron.trim() ? body.cron.trim() : undefined
          if (every === undefined && !dailyAt && !cron) throw new Error('给一个 everySeconds（≥30）、dailyAt（"07:30"）或 cron（5 段）')
          if (dailyAt && !parseDailyAt(dailyAt)) throw new Error('dailyAt 要写成合法时间如 "07:30"（00:00–23:59）')
          if (every !== undefined && (!Number.isFinite(every) || every < 30)) throw new Error('everySeconds 至少 30 秒')
          if (cron) cronNext(cron)
          const schedule: Schedule = {
            id: `sch-${Date.now().toString(36)}`,
            name: text(body.name, '名字'),
            channelId: text(body.channelId, '会话'),
            text: text(body.text, '要它做什么'),
            ...Array.isArray(body.roleIds) ? { roleIds: body.roleIds.filter((id): id is string => typeof id === 'string') } : {},
            ...every !== undefined ? { everySeconds: every } : {},
            ...dailyAt ? { dailyAt } : {},
            ...cron ? { cron } : {},
            enabled: body.enabled !== false,
            createdAt: new Date().toISOString(),
            status: 'never',
          }
          list.push(schedule)
          writeSchedules(list)
          json(res, { added: schedule, nextAt: new Date(nextAtOf(schedule)).toISOString() })
          return
        }
        const id = String(body.id ?? '')
        // tick 不需要 id，得放在查 id 之前，否则会被当成"这个任务不存在"
        if (action === 'tick') { tickSchedules(); json(res, { ticked: true, at: schedulerTicks.at }); return }
        const at = list.findIndex(item => item.id === id)
        if (at < 0) throw new Error('没有这个定时任务')
        if (action === 'remove') {
          const [removed] = list.splice(at, 1)
          writeSchedules(list)
          json(res, { removed: removed?.id })
          return
        }
        if (action === 'toggle') {
          list[at]!.enabled = body.enabled !== false
          writeSchedules(list)
          json(res, { schedule: list[at] })
          return
        }
        if (action === 'update') {
          const target = list[at]!
          if (body.name !== undefined) target.name = text(body.name, '名字')
          if (body.text !== undefined) target.text = text(body.text, '要它做什么')
          // 三种节奏互斥：改一种就把另外两种清掉，免得两份配置打架。
          const timing = body.everySeconds !== undefined || body.dailyAt !== undefined || body.cron !== undefined
          if (timing) {
            const every = body.everySeconds === undefined || body.everySeconds === '' ? undefined : Number(body.everySeconds)
            const dailyAt = typeof body.dailyAt === 'string' && body.dailyAt.trim() ? body.dailyAt.trim() : undefined
            const cron = typeof body.cron === 'string' && body.cron.trim() ? body.cron.trim() : undefined
            if (every === undefined && !dailyAt && !cron) throw new Error('给一个 everySeconds（≥30）、dailyAt（"07:30"）或 cron（5 段）')
            if (dailyAt && !parseDailyAt(dailyAt)) throw new Error('dailyAt 要写成合法时间如 "07:30"（00:00–23:59）')
            if (every !== undefined && (!Number.isFinite(every) || every < 30)) throw new Error('everySeconds 至少 30 秒')
            if (cron) cronNext(cron) // 先算一次，写错的表达式当场报错
            delete target.everySeconds
            delete target.dailyAt
            delete target.cron
            if (every !== undefined) target.everySeconds = every
            if (dailyAt) { target.dailyAt = dailyAt; if (!target.lastAt) target.createdAt = new Date().toISOString() }
            if (cron) target.cron = cron
          }
          if (body.enabled !== undefined) target.enabled = body.enabled !== false
          writeSchedules(list)
          json(res, { schedule: target, nextAt: new Date(nextAtOf(target)).toISOString() })
          return
        }
        if (action === 'fire') {
          const results = fireSchedule(list[at]!, readStore())
          list[at]!.lastAt = new Date().toISOString()
          list[at]!.lastThread = results.at(-1)?.thread
          list[at]!.status = 'fired'
          writeSchedules(list)
          json(res, { fired: results })
          return
        }
        if (action === 'tick') { tickSchedules(); json(res, { ticked: true, at: schedulerTicks.at }); return }
        throw new Error(`不认识的动作 ${action}`)
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: schedule')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/history-pending',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        json(res, { items: pendingHistorySummary() })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { action?: unknown; id?: unknown }
        const action = String(body.action ?? '')
        const id = String(body.id ?? '')
        const list = readPendingHistory()
        if (action === 'dismiss-all') {
          writePendingHistory([])
          return { ok: true, dismissed: list.length, remaining: 0 }
        }
        if (action === 'dismiss') {
          const next = list.filter(x => x.id !== id)
          writePendingHistory(next)
          return { ok: true, remaining: next.length }
        }
        const dispatchItem = (item: PendingHistoryItem): number => {
          let count = 0
          if (item.kind === 'schedule' && item.scheduleId) {
            const sched = readSchedules().find(s => s.id === item.scheduleId)
            if (sched) {
              fireSchedule(sched, readStore())
              count++
            }
            return count
          }
          for (const request of item.requests ?? []) {
            const freshReq: InboxRequest = { ...request, at: new Date().toISOString() }
            queueDispatchFast(String(freshReq.thread ?? item.id), () => dispatchIn(freshReq))
            count++
          }
          return count
        }
        if (action === 'run') {
          const target = list.find(x => x.id === id)
          if (!target) throw new Error('这条历史任务已不存在')
          const dispatched = dispatchItem(target)
          const next = list.filter(x => x.id !== id)
          writePendingHistory(next)
          return { ok: true, dispatched, remaining: next.length }
        }
        if (action === 'run-all') {
          let dispatched = 0
          for (const item of list) dispatched += dispatchItem(item)
          writePendingHistory([])
          return { ok: true, dispatched, remaining: 0 }
        }
        throw new Error('未知操作：' + action)
      })
    },
  }), 'concierge: history-pending')

  return {
    readSchedules,
    writeSchedules,
    nextAtOf,
    fireSchedule,
    readPendingHistory,
    enqueuePendingHistory,
    pendingHistorySummary,
    tickSchedules,
    schedulerTicks,
  }
}
export type SchedulesApi = ReturnType<typeof registerSchedules>

