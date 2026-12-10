/** Operational control routes: stop/answer tickets, system health console, restart trigger, and executor toggles. */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { inFlight } from '../concierge-archive.ts'
import type { Request as InboxRequest } from '../concierge-lines.ts'
import { UserError } from '../core/errors.ts'
import type { Ticket } from '../core/model.ts'
import type { PanelContext } from './context.ts'
import type { EnvApi } from './env.ts'
import { guard, json, send } from './http.ts'
import { sentOf } from './pure.ts'
import type { FeedsApi } from './feeds.ts'
import type { SchedulesApi } from './schedules.ts'

export function registerSystem(
  panel: PanelContext,
  deps: { env: EnvApi; schedules: SchedulesApi; feeds: FeedsApi },
) {
  const {
    ctx, dropDir, conversation, sender, orchestrator, store, stateDir,
    bumpStateRev, writeTextAtomic, readStore, epochOf, dispatchIn,
  } = panel
  const { envFilePath, parseEnvMap } = deps.env
  const { readSchedules, readPendingHistory, pendingHistorySummary } = deps.schedules
  const { readFeeds } = deps.feeds

  // ── 停止一个任务 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/stop',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, body => {
        const { ticket } = (body ?? {}) as { ticket?: unknown }
        const id = String(ticket ?? '')
        const engine = (ctx.orchestrator as unknown as { engine?: { stopTicket?(id: string): void } }).engine
        if (!engine?.stopTicket) throw new Error('当前版本不支持停止任务')
        engine.stopTicket(id)
        return { stopped: true, ticket: id }
      })
    },
  }), 'concierge: stop')

  // ── 点选项回答 ──
  // 一张卡上的候选答案，点一下就答复。它写的是和打字一样的那条路（inbox.jsonl → Chat Source → Trigger），
  // 所以回答会落回这张票自己的线程、被 Intake 认成该票的输入，而不是开一张新票。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/answer',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, body => {
        const { ticket: rawTicket, attentionId: rawAttention, label: rawLabel, channelId, epoch: wantedEpoch } = (body ?? {}) as
          { ticket?: unknown; attentionId?: unknown; label?: unknown; channelId?: unknown; epoch?: unknown }
        const ticketId = String(rawTicket ?? '')
        const attentionId = String(rawAttention ?? '')
        const label = String(rawLabel ?? '').trim()
        if (!ticketId || !attentionId || !label) throw new Error('缺少要回答的任务或选项')
        const ticket = store.tickets.list().find(item => item.id === ticketId) as Ticket | undefined
        // 卡片可能已经过期：票做完了，或者问题已经被换掉。两种都不能写进去——写进去要么唤醒一张已结束的票
        // （Intake 对"人发来的消息"会 resume），要么答的是一个已经不成立的问题。
        if (!ticket || ticket.ended) throw new UserError('unknownTicket', { ticket: ticketId })
        const attention = ticket.attention
        if (!attention || attention.id !== attentionId) throw new UserError('notAttention')
        const option = attention.options?.find(item => item.label === label)
        if (!option) throw new UserError('optionsShape')
        // 幂等：同一次提问只答一次。同一个 id 让重复点击（或刷新后重发）落成同一条消息，而不是两条输入。
        const id = `ans-${attention.id}`
        if (sentOf(dropDir).some(line => line.id === id)) return { answered: true, reused: true, ticket: ticketId }
        // 回答必须落回这张票自己的会话与线程，才能命中同一个 threadKey；只有票未记录会话时才回落到 channelId。
        const thread = String(ticket.channels?.[0]?.address?.thread ?? '')
        const fallbackChannel = typeof channelId === 'string' && channelId.trim() ? channelId.trim() : ''
        const conversation = String(ticket.channels?.[0]?.address?.conversation ?? '') || fallbackChannel
        if (!conversation || !thread) throw new Error('这张票没有可以回答的会话')
        if ((orchestrator as { archiving?: boolean }).archiving) throw new UserError('archiving')
        if (wantedEpoch !== undefined && wantedEpoch !== null) {
          const currentEpoch = epochOf(conversation)
          if (typeof wantedEpoch !== 'number' || !Number.isInteger(wantedEpoch) || wantedEpoch < 1) {
            throw new UserError('generationInvalid', { value: String(wantedEpoch) })
          }
          if (wantedEpoch !== currentEpoch) {
            throw new UserError('generationArchived', { epoch: String(wantedEpoch), current: String(currentEpoch) })
          }
        }
        // 写给 worker 的话带上问题本身，它才知道这是在答哪一问；卡片上只显示选了什么。
        // 署名必须用部署配置的 sender，不能硬编码 'operator'，否则非 operator 部署会被 allowedSender 拒收。
        dispatchIn({ id, conversation, thread, from: sender,
          text: `【回答】关于「${attention.question}」，我选择：${label}${option.detail ? `（${option.detail}）` : ''}`,
          display: `已选择：${label}`, at: new Date().toISOString() } as InboxRequest)
        return { answered: true, reused: false, ticket: ticketId, label }
      })
    },
  }), 'concierge: answer')

  // ── 一体化系统控制台：聚合后端健康、执行器负载、Worktree 隔离与代际/上下文状态 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/system',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const settings = orchestrator.store.settings?.()
        const value = readStore()
        const prepareFile = join(stateDir, 'concierge-bin', process.platform === 'win32' ? 'prepare.mjs' : 'prepare.sh')
        const context = (await orchestrator.contextUsage?.().catch(() => undefined)) ?? orchestrator.contextUsageSync?.() ?? null
        json(res, {
          health: orchestrator.health ?? {},
          setupProblem: orchestrator.setupProblem ?? null,
          feishuProblem: orchestrator.feishuProblem ?? null,
          executor: {
            paused: Boolean(settings?.paused),
            running: orchestrator.load?.running ?? 0,
            queued: orchestrator.load?.queued ?? 0,
            maxWorkers: settings?.executor?.maxWorkers ?? 3,
            prepareEnabled: typeof settings?.executor?.prepare === 'string' && settings.executor.prepare.trim().length > 0,
            prepareCustom: typeof settings?.executor?.prepare === 'string' && settings.executor.prepare.trim().length > 0
              && !/concierge-bin[\\/]prepare\.(?:mjs|sh)/i.test(settings.executor.prepare),
            prepareInstalled: existsSync(prepareFile),
            prepareFile,
            sandbox: ((settings?.executor as { sandbox?: string } | undefined)?.sandbox === 'workspace-write'
              ? 'workspace-write'
              : 'danger-full-access'),
            persistentPwshSupported: process.platform === 'win32' && !process.env.DSH_SUPERAGENT_BASH,
            persistentPwshActive: process.platform === 'win32' && !process.env.DSH_SUPERAGENT_BASH && process.env.DSH_SUPERAGENT_PERSISTENT_PWSH === '1',
            persistentPwshEnabled: parseEnvMap(envFilePath()).get('DSH_SUPERAGENT_PERSISTENT_PWSH') === '1',
          },
          epoch: orchestrator.epoch ?? 1,
          context,
          counts: {
            workspaces: value.workspaces.length,
            channels: value.channels.length,
            roles: value.roles.length,
            schedules: readSchedules().length,
            feeds: readFeeds().length,
            pendingHistory: readPendingHistory().length,
          },
          pendingHistory: pendingHistorySummary(),
          stateDir,
          dropDir,
        })
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: system')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/system/restart',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { force?: unknown }
        const dataDir = process.env.DSH_SUPERAGENT_DATA_DIR?.trim()
        if (process.env.DSH_SUPERAGENT_DESKTOP !== '1' || !dataDir) {
          return { ok: false, restarting: false, message: '当前为命令行模式，请在终端运行 ./scripts/dsh-superagent restart 重启服务。' }
        }
        const busy = orchestrator.inFlight?.() ?? []
        if ((busy.length > 0 || orchestrator.archiving) && body.force !== true) {
          return {
            ok: false, restarting: false, busy: true,
            inFlightCount: busy.length,
            message: orchestrator.archiving
              ? '当前正在归档会话，请等待归档完成后再重启。'
              : `当前有 ${busy.length} 个后台任务正在执行（${busy.slice(0, 2).map(t => t.title).join('、')}），强行重启会中断它们。确认强制重启请再点一次。`,
          }
        }
        mkdirSync(dataDir, { recursive: true })
        writeTextAtomic(join(dataDir, 'restart.flag'), new Date().toISOString() + '\n')
        return { ok: true, restarting: true, message: '正在重启后台引擎并同步最新配置，页面稍后自动重连…' }
      })
    },
  }), 'concierge: system restart')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/executor/pause',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { paused?: unknown }
        if (typeof body.paused !== 'boolean') throw new Error('paused 必须是布尔值')
        if (!orchestrator.settings?.pause) throw new Error('当前运行时不支持暂停切换')
        const out = await orchestrator.settings.pause(body.paused, 'panel')
        bumpStateRev()
        return { ok: true, paused: out.paused }
      })
    },
  }), 'concierge: executor pause')

  // ── 执行安全档位切换（danger-full-access / workspace-write，含 Windows ACL 写白名单隔离）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/executor/sandbox',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { sandbox?: unknown }
        const sandbox = body.sandbox === 'workspace-write' ? 'workspace-write'
          : body.sandbox === 'danger-full-access' ? 'danger-full-access' : null
        if (!sandbox) throw new Error('sandbox 仅支持 danger-full-access 或 workspace-write')
        const settingsApi = (ctx.orchestrator as unknown as {
          settings?: {
            block?: (name: string) => { revision: number; value: Record<string, unknown> }
            save?: (block: string, value: unknown, revision: number, origin: string) => Promise<unknown>
          }
        }).settings
        if (!settingsApi?.block || !settingsApi.save) throw new Error('当前运行时不支持执行安全档位切换')
        const block = settingsApi.block('executor')
        const nextValue = { ...block.value, sandbox }
        const saved = await settingsApi.save('executor', nextValue, block.revision, 'panel')
        bumpStateRev()
        return { ok: true, sandbox, saved }
      })
    },
  }), 'concierge: executor sandbox')

  // ── 可选持久 PowerShell 会话开关（写入 studio.env 的 DSH_SUPERAGENT_PERSISTENT_PWSH=1，重启引擎后生效）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/executor/persistent-pwsh',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { enabled?: unknown }
        if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
        const file = envFilePath()
        const envMap = parseEnvMap(file)
        if (body.enabled) envMap.set('DSH_SUPERAGENT_PERSISTENT_PWSH', '1')
        else envMap.delete('DSH_SUPERAGENT_PERSISTENT_PWSH')
        const lines = ['# Managed by Superagent Studio onboarding']
        for (const [k, v] of envMap.entries()) {
          const safeVal = /[\s#"\\']/.test(v) ? JSON.stringify(v) : v
          lines.push(`${k}=${safeVal}`)
        }
        writeTextAtomic(file, lines.join('\n') + '\n', 0o600)
        const active = process.platform === 'win32' && !process.env.DSH_SUPERAGENT_BASH && process.env.DSH_SUPERAGENT_PERSISTENT_PWSH === '1'
        bumpStateRev()
        return {
          ok: true,
          enabled: body.enabled,
          active,
          supported: process.platform === 'win32' && !process.env.DSH_SUPERAGENT_BASH,
          restartRequired: active !== body.enabled,
        }
      })
    },
  }), 'concierge: executor persistent-pwsh')
}

