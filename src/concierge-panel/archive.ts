/** Store persistence, generation archiving with hand-off injection, preflight, and cross-generation search. */
import { rmSync } from 'node:fs'
import { ArchiveBusy } from '../app/runtime.ts'
import { handoffFor, inFlight } from '../concierge-archive.ts'
import { listContextFiles } from '../concierge-context.ts'
import { generationOf, readGenerations } from '../concierge-epoch.ts'
import { repliesOf } from '../concierge-lines.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { sentOf } from './pure.ts'
import type { EpochRecord, Store, WorkLedgerEntry } from './types.ts'

export function registerArchive(
  panel: PanelContext,
  deps: { syncWorkLedger: () => WorkLedgerEntry[]; memoryFile: (channelId: string) => string },
) {
  const {
    ctx, dropDir, orchestrator, store, memoryKb,
    bumpStateRev, withStoreLock, readStore, writeStore,
    previewOf, closingContext,
  } = panel
  const { syncWorkLedger, memoryFile } = deps

  // ── 工作区 / 频道 / 角色的读写 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/store',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, body => withStoreLock(() => {
        const next = body as Partial<Store> | undefined
        const current = readStore()
        const runtimeEpoch = typeof orchestrator.epoch === 'number' && Number.isInteger(orchestrator.epoch) && orchestrator.epoch > 0
          ? orchestrator.epoch
          : 1
        // A workspace the page sends back carries the generation fields it was given; newly created workspaces start at
        // the current global `runtime.epoch` so engine replies (tagged with global epoch) never vanish from the UI.
        const generations = new Map(current.workspaces.map(w => [w.id, w]))
        const workspaces = Array.isArray(next?.workspaces)
          ? next!.workspaces.map(w => {
            const before = generations.get(w.id)
            return before
              ? { ...w, currentEpoch: Math.max(before.currentEpoch ?? 1, runtimeEpoch), ...before.epochs ? { epochs: before.epochs } : {} }
              : { ...w, currentEpoch: Math.max(w.currentEpoch ?? runtimeEpoch, runtimeEpoch) }
          })
          : current.workspaces
        const value: Store = {
          workspaces,
          channels: Array.isArray(next?.channels) ? next!.channels : current.channels,
          roles: Array.isArray(next?.roles) && next!.roles.length ? next!.roles : current.roles,
        }
        writeStore(value)
        bumpStateRev()
        return { saved: true, workspaces: value.workspaces.length, channels: value.channels.length }
      }))
    },
  }), 'concierge: store')

  // ── 归档并新开 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/archive',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, body => withStoreLock(async () => {
        const ask = body as { workspaceId?: string; note?: string; carryOverSummary?: string } | undefined
        const workspaceId = String(ask?.workspaceId ?? '')
        const current = readStore()
        const workspace = current.workspaces.find(w => w.id === workspaceId)
        if (!workspace) throw new Error('要归档的工作区不存在')
        const epoch = workspace.currentEpoch ?? 1
        const busy = orchestrator.inFlight?.() ?? inFlight(store.tickets.list())
        if (busy.length) throw new Error(`还有 ${busy.length} 个任务在跑：${busy.slice(0, 3).map(t => t.title).join('、')}。先等它们结束，或先停掉`)
        if (orchestrator.mainSessionBusy?.()) throw new ArchiveBusy(1, 0)
        const typed = typeof ask?.carryOverSummary === 'string' ? ask.carryOverSummary : undefined
        const choice = handoffFor(typed, previewOf(workspaceId, epoch).draft)
        if ('refuse' in choice) throw new Error(choice.refuse)
        const handoff = choice.text
        const closing = await closingContext()
        const rotated = await orchestrator.rotateGeneration?.(handoff ? { text: handoff } : undefined)
        if (!rotated) throw new Error('这个版本不支持归档：运行时没有提供 rotateGeneration')
        const archivedAt = new Date().toISOString()
        const record: EpochRecord = { epoch, archivedAt, masterSessionId: rotated.previousMasterId,
          ...ask?.note ? { note: String(ask.note).slice(0, 200) } : {},
          ...handoff ? { carryOverSummary: handoff } : {},
          ...closing ? { context: closing } : {} }
        const latest = readStore()
        const next = {
          ...latest,
          workspaces: latest.workspaces.map(w => {
            if (w.id === workspaceId) {
              return { ...w, currentEpoch: rotated.epoch, epochs: [...(w.epochs ?? []).filter(e => e.epoch !== epoch), record].sort((a, b) => a.epoch - b.epoch) }
            }
            const prevEpoch = w.currentEpoch ?? 1
            if (prevEpoch >= rotated.epoch) return w
            const siblingRecord: EpochRecord = { epoch: prevEpoch, archivedAt, masterSessionId: rotated.previousMasterId }
            return {
              ...w,
              currentEpoch: rotated.epoch,
              epochs: [...(w.epochs ?? []).filter(e => e.epoch !== prevEpoch), siblingRecord].sort((a, b) => a.epoch - b.epoch),
            }
          }),
        }
        writeStore(next)
        // If the user explicitly asked for a clean start (`carryOverSummary === ""`), also clear stale channel `memory.md` files for this workspace.
        if (typed === '') {
          for (const ch of latest.channels.filter(c => c.workspaceId === workspaceId)) {
            try { rmSync(memoryFile(ch.id), { force: true }) } catch { /* ignore */ }
          }
        }
        bumpStateRev()
        return { archived: epoch, epoch: rotated.epoch, masterSessionId: rotated.masterId, previousMasterId: rotated.previousMasterId,
          handoff: Boolean(handoff) }
      }))
    },
  }), 'concierge: archive')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/archive/preflight', handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const workspaceId = url.searchParams.get('workspaceId') ?? ''
      const current = readStore()
      const workspace = current.workspaces.find(w => w.id === workspaceId)
      if (!workspace) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify({ error: '工作区不存在' })); return }
      const epoch = workspace.currentEpoch ?? 1
      const all = store.tickets.list()
      const busy = orchestrator.inFlight?.() ?? inFlight(all)
      const mainBusy = Boolean(orchestrator.mainSessionBusy?.())
      const blocked = [
        ...busy.slice(0, 5).map(t => ({ id: t.id, title: t.title })),
      ...(mainBusy ? [{ id: 'orchestrator-main', title: '助手正在处理当前消息' }] : []),
      ]
      const preview = previewOf(workspaceId, epoch)
      const load = orchestrator.load
      json(res, {
        workspaceId, epoch,
        messages: preview.messages, tickets: preview.tickets,
        blocked,
        canArchive: blocked.length === 0,
        load: load ? { running: load.running, queued: load.queued } : undefined,
        carryOverSummary: preview.draft,
        epochs: workspace.epochs ?? [],
      })
    },
  }), 'concierge: archive preflight')

  // ── 搜索：默认只搜当前代，scope=all 连已归档的代一起搜，每条结果带上它属于哪一代 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/search',
    handler: (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const q = (url.searchParams.get('q') ?? '').trim()
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'current'
      if (q.length < 1) { json(res, { q, scope, hits: [] }); return }
      const needle = q.toLowerCase()
      // 面板自己的 Store（频道、工作区）与工单存储不是同一个东西：前者是 JSON，后者在 SQLite 里。
      const panel = readStore()
      // 复用 state 那套解析：会话值可能是频道 id、频道名或工作区名，别名都要认，否则第 2 代起全按第 1 代算。
      const generations = readGenerations(panel)
      /** A hit's generation, and whether the caller may see it: current scope hides every closed generation. */
      const visible = (line: { conversation: string; epoch?: number; at?: string }): number | undefined => {
        const epoch = generationOf(line, generations)
        return scope === 'all' || epoch === (generations.current.get(line.conversation) ?? 1) ? epoch : undefined
      }
      const hits: { kind: 'message' | 'reply' | 'ticket' | 'memory' | 'kb' | 'ledger' | 'file'; id: string; conversation: string; thread: string; at: string
        epoch: number; text: string; title?: string; category?: string; tags?: string[]; workspaceId?: string }[] = []
      for (const entry of sentOf(dropDir)) {
        const epoch = visible({ conversation: entry.conversation, ...entry.epoch !== undefined ? { epoch: entry.epoch } : {}, at: entry.at })
        if (epoch === undefined) continue
        if (!`${entry.text} ${entry.display ?? ''}`.toLowerCase().includes(needle)) continue
        hits.push({ kind: 'message', id: entry.id, conversation: entry.conversation, thread: entry.thread, at: entry.at ?? '', epoch,
          text: (entry.display ?? entry.text).slice(0, 400) })
      }
      for (const reply of repliesOf(dropDir)) {
        const epoch = visible({ conversation: reply.conversation, ...reply.epoch !== undefined ? { epoch: reply.epoch } : {}, at: reply.at })
        if (epoch === undefined) continue
        if (!reply.text.toLowerCase().includes(needle)) continue
        hits.push({ kind: 'reply', id: reply.id, conversation: reply.conversation, thread: reply.thread, at: reply.at, epoch, text: reply.text.slice(0, 400) })
      }
      for (const ticket of store.tickets.list()) {
        // 一张票的 address 里有 conversation 和开票时那一代的 epoch；线程号本身不含会话前缀，不能拿它切。
        const address = (ticket.channels?.[0]?.address ?? {}) as Record<string, string>
        const thread = String(address.thread ?? '')
        const conversation = String(address.conversation ?? '')
        const opened = Number(address.epoch)
        const line = { conversation, ...Number.isInteger(opened) && opened >= 1 ? { epoch: opened } : {}, at: ticket.createdAt }
        const epoch = visible(line)
        if (epoch === undefined) continue
        const summary = ticket.assignments.map((a: { report?: { summary?: string } }) => a.report?.summary ?? '').join(' ')
        if (!`${ticket.title} ${summary}`.toLowerCase().includes(needle)) continue
        hits.push({ kind: 'ticket', id: ticket.id, conversation, thread, at: ticket.createdAt, epoch, title: ticket.title, text: summary.slice(0, 400) })
      }
      // 聚合检索：SQLite FTS5 长期记忆库 + 永久工作履历 + 工作区文件名
      try {
        const wsParam = url.searchParams.get('workspaceId') ?? ''
        const curEpoch = orchestrator.epoch ?? 1
        for (const m of memoryKb.search(q, { workspaceId: wsParam || undefined, limit: 12 })) {
          hits.push({
            kind: 'memory', id: m.id, conversation: m.channelId, thread: '', at: m.updatedAt,
            epoch: curEpoch, title: m.title, text: m.content.slice(0, 240), category: m.category, workspaceId: m.workspaceId,
          })
        }
        for (const k of memoryKb.listSavedItems({ query: q, workspaceId: wsParam || undefined, limit: 12 })) {
          hits.push({
            kind: 'kb', id: k.id, conversation: '', thread: '', at: k.updatedAt,
            epoch: curEpoch, title: k.title, text: (k.summary || k.content).slice(0, 240), tags: k.tags, workspaceId: k.workspaceId,
          })
        }
        if (scope === 'all') {
          for (const l of syncWorkLedger()) {
            if (!`${l.title} ${l.summary} ${l.workspace}`.toLowerCase().includes(needle)) continue
            hits.push({
              kind: 'ledger', id: l.ticketId, conversation: '', thread: '', at: l.endedAt || l.createdAt || '',
              epoch: curEpoch, title: l.title, text: `[${l.workspace}] ${(l.summary || l.outcome).slice(0, 240)}`,
            })
          }
        }
        const activeWs = panel.workspaces.find(w => w.id === wsParam) ?? panel.workspaces[0]
        if (activeWs?.dir) {
          for (const f of listContextFiles(activeWs.dir, q, 10)) {
            hits.push({
              kind: 'file', id: f.rel, conversation: '', thread: '', at: '',
              epoch: curEpoch, title: f.rel, text: `${activeWs.name} · ~${f.estimatedTokens} tokens`, workspaceId: activeWs.id,
            })
          }
        }
      } catch { /* non-fatal extra search */ }
      hits.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      json(res, { q, scope, hits: hits.slice(0, 100), total: hits.length })
    },
  }), 'concierge: search')
}
