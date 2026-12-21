/** Persistent work ledger and workspace/session cleanup routes. */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve, sep } from 'node:path'
import { conversationAliases } from '../concierge-epoch.ts'
import type { Ticket } from '../core/model.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import type { WorkLedgerEntry, Workspace } from './types.ts'

export function registerCleanup(panel: PanelContext) {
  const {
    ctx, dropDir, orchestrator, store, stateDir, memoryKb,
    bumpStateRev, writeJsonAtomic, readStore, normalizePathKey,
  } = panel
  const verifyDir = join(stateDir, 'concierge-verify')

  const ledgerFile = join(stateDir, 'concierge-work-ledger.json')
  const readWorkLedger = (): WorkLedgerEntry[] => {
    if (!existsSync(ledgerFile)) return []
    try {
      const raw = JSON.parse(readFileSync(ledgerFile, 'utf8')) as { entries?: WorkLedgerEntry[] }
      return Array.isArray(raw.entries) ? raw.entries.filter(x => x && typeof x.ticketId === 'string') : []
    } catch { return [] }
  }
  const syncWorkLedger = (): WorkLedgerEntry[] => {
    const existing = readWorkLedger()
    const byId = new Map(existing.map(e => [e.ticketId, e]))
    let tickets: Ticket[] = []
    try { tickets = store.tickets.list() } catch { tickets = [] }
    const st = readStore()
    const wsList = st.workspaces
    const wsById = new Map(wsList.map(w => [w.id, w]))
    const aliasToWs = new Map<string, Workspace>()
    const aliases = conversationAliases(st)
    for (const ch of st.channels) {
      const ws = wsById.get(ch.workspaceId)
      if (!ws) continue
      for (const name of aliases[ch.id] ?? [ch.id]) aliasToWs.set(name, ws)
    }
    let changed = false
    for (const t of tickets) {
      if (!t.ended) continue
      const lastReport = [...(t.assignments ?? [])].reverse().find(a => a.report?.summary)?.report
      const summary = String(lastReport?.summary ?? t.ended.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
      const conv = String(((t.channels?.[0]?.address ?? {}) as Record<string, string>).conversation ?? '')
      const dir = t.workspaceDir ?? t.execution?.directory ?? ''
      const wsHit = (conv ? aliasToWs.get(conv) : undefined)
        ?? wsList.find(w => {
          if (!dir || !w.dir) return false
          const d = normalizePathKey(dir)
          const r = normalizePathKey(w.dir)
          const pref = r.endsWith(sep) ? r : `${r}${sep}`
          return d === r || d.startsWith(pref)
        })
      const entry: WorkLedgerEntry = {
        ticketId: t.id,
        title: String(t.title ?? t.id).replace(/\s+/g, ' ').trim().slice(0, 140),
        workspace: wsHit?.name ?? (t.execution?.name ? t.execution.name.split('-')[0] ?? 'main' : 'main'),
        ...(wsHit ? { workspaceId: wsHit.id } : {}),
        outcome: String(t.ended.outcome ?? 'completed'),
        summary,
        createdAt: String(t.createdAt ?? ''),
        endedAt: String(t.ended.at ?? t.updatedAt ?? new Date().toISOString()),
      }
      const prev = byId.get(t.id)
      if (!prev || prev.summary !== entry.summary || prev.outcome !== entry.outcome || prev.title !== entry.title || prev.workspaceId !== entry.workspaceId) {
        byId.set(t.id, entry)
        changed = true
      }
    }
    const merged = [...byId.values()]
      .sort((a, b) => String(b.endedAt || b.createdAt).localeCompare(String(a.endedAt || a.createdAt)))
      .slice(0, 500)
    if (changed) {
      try { writeJsonAtomic(ledgerFile, { entries: merged }) } catch { /* ignore */ }
    }
    return merged
  }

  // ── DSH 工作区与历史清理（只清理已结束/冗余工单痕迹，绝不动运行中工单、主会话与用户真实工作区）──
  const workRoot = join(stateDir, 'work')
  const dirSizeBytes = (root: string): number => {
    let total = 0
    const walk = (p: string, depth: number): void => {
      if (depth > 4) return
      let entries: string[]
      try { entries = readdirSync(p) } catch { return }
      for (const name of entries) {
        if (name === 'node_modules' || name === '.git') continue
        const full = join(p, name)
        try {
          const st = lstatSync(full)
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) walk(full, depth + 1)
          else total += st.size
        } catch { /* skip unreadable */ }
      }
    }
    walk(root, 0)
    return total
  }
  const inspectCleanup = async () => {
    const tickets = (() => { try { return store.tickets.list() } catch { return [] as Ticket[] } })()
    const activeTicketDirs = new Set<string>()
    const activeSessionIds = new Set<string>()
    const endedTicketDirs = new Set<string>()
    const masterId = (orchestrator as unknown as { masterId?: string }).masterId
    if (masterId) activeSessionIds.add(masterId)
    for (const t of tickets) {
      const dir = t.execution?.directory ? normalizePathKey(t.execution.directory) : ''
      if (t.ended) {
        if (dir) endedTicketDirs.add(dir)
      } else {
        if (dir) activeTicketDirs.add(dir)
      }
    }
    const userDirs = new Set(readStore().workspaces.map(w => normalizePathKey(w.dir)))
    const workRootResolved = resolve(workRoot)
    const workRootKey = normalizePathKey(workRoot)
    const workRootPrefix = workRootKey.endsWith(sep) ? workRootKey : `${workRootKey}${sep}`
    const isUnderWorkRoot = (p: string): boolean => {
      const k = normalizePathKey(p)
      return k !== workRootKey && k.startsWith(workRootPrefix)
    }

    // 1. DSH WorkspaceRegistry entries pointing inside stateDir/work/ (excluding active tickets & user workspaces)
    const wsReg = (ctx as unknown as {
      get?: (k: string) => unknown
    }).get?.('workspaceRegistry') as {
      list?: () => { id: string; path: string; title?: string; sessionIds?: string[] }[]
      delete?: (id: string) => Promise<boolean>
      archivedSessionIds?: readonly string[]
      archiveSession?: (id: string, opts?: { stopActivity?: boolean }) => Promise<void>
    } | undefined
    const dshWorkspaces = (wsReg?.list?.() ?? []).filter(w =>
      w && typeof w.path === 'string' && isUnderWorkRoot(w.path)
      && !activeTicketDirs.has(normalizePathKey(w.path))
      && !userDirs.has(normalizePathKey(w.path)),
    )

    // 2. DSH sessions belonging to ended tickets (or inside stateDir/work/) not yet archived
    const archivedSet = new Set(wsReg?.archivedSessionIds ?? [])
    const sessPersist = (ctx as unknown as { get?: (k: string) => unknown }).get?.('sessionPersistence') as {
      list?: () => Promise<readonly { header: { id: string; cwd?: string } }[]>
    } | undefined
    const storedSessions = await sessPersist?.list?.().catch(() => []) ?? []
    const endedSessions = storedSessions
      .map(s => s.header)
      .filter(h => {
        if (!h?.id || archivedSet.has(h.id) || activeSessionIds.has(h.id)) return false
        const cwd = h.cwd ? normalizePathKey(h.cwd) : ''
        if (!cwd) return false
        if (activeTicketDirs.has(cwd)) return false
        return endedTicketDirs.has(cwd) || isUnderWorkRoot(cwd)
      })

    // 3. Stale directories in stateDir/work/ not belonging to any active ticket
    const workDirs: { name: string; path: string; bytes: number }[] = []
    if (existsSync(workRootResolved)) {
      for (const name of readdirSync(workRootResolved)) {
        const full = resolve(workRootResolved, name)
        const fullKey = normalizePathKey(full)
        if (activeTicketDirs.has(fullKey) || userDirs.has(fullKey)) continue
        try {
          if (!lstatSync(full).isDirectory()) continue
          workDirs.push({ name, path: full, bytes: dirSizeBytes(full) })
        } catch { /* skip */ }
      }
    }

    // 4. Stale verify cache files for ended or missing tickets
    const activeTicketIds = new Set(tickets.filter(t => !t.ended).map(t => t.id))
    const verifyFiles: { name: string; path: string; bytes: number }[] = []
    if (existsSync(verifyDir)) {
      for (const name of readdirSync(verifyDir)) {
        if (!name.endsWith('.json')) continue
        const tid = name.slice(0, -5)
        if (activeTicketIds.has(tid)) continue
        const full = join(verifyDir, name)
        try { verifyFiles.push({ name, path: full, bytes: lstatSync(full).size }) } catch { /* skip */ }
      }
    }

    return {
      wsReg,
      dshWorkspaces,
      endedSessions,
      workDirs,
      verifyFiles,
      summary: {
        dshWorkspaces: dshWorkspaces.length,
        endedSessions: endedSessions.length,
        workDirs: workDirs.length,
        workDirBytes: workDirs.reduce((a, b) => a + b.bytes, 0),
        verifyFiles: verifyFiles.length,
        verifyBytes: verifyFiles.reduce((a, b) => a + b.bytes, 0),
      },
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/cleanup',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        try {
          const info = await inspectCleanup()
          json(res, info.summary)
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { scope?: unknown }
        const scope = String(body.scope ?? 'all')
        // 清理前先把已结束工单永久快照进工作履历本，确保清理后仍可追溯历史做了什么。
        const ledgerCount = syncWorkLedger().length
        const info = await inspectCleanup()
        let removedWorkspaces = 0
        let archivedSessions = 0
        let removedWorkDirs = 0
        let skippedDirty = 0
        let removedVerify = 0
        let freedBytes = 0

        if (scope === 'all' || scope === 'ended-sessions') {
          for (const h of info.endedSessions) {
            try { await info.wsReg?.archiveSession?.(h.id); archivedSessions++ } catch { /* skip active/unknown */ }
          }
        }
        if (scope === 'all' || scope === 'dsh-workspaces') {
          for (const w of info.dshWorkspaces) {
            try { if (await info.wsReg?.delete?.(w.id)) removedWorkspaces++ } catch { /* skip */ }
          }
        }
        if (scope === 'all' || scope === 'work-dirs') {
          for (const d of info.workDirs) {
            // If this work dir contains a git worktree with uncommitted changes, skip it to protect user work.
            let dirty = false
            if (existsSync(join(d.path, '.git'))) {
              const st = spawnSync('git', ['-C', d.path, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
              if (st.status === 0 && (st.stdout || '').trim().length > 0) dirty = true
            }
            if (dirty) { skippedDirty++; continue }
            try {
              // Detach any nested git worktree cleanly before removing the folder
              for (const sub of readdirSync(d.path)) {
                const subPath = join(d.path, sub)
                if (existsSync(join(subPath, '.git'))) {
                  spawnSync('git', ['-C', subPath, 'worktree', 'remove', '--force', subPath], { timeout: 5000, windowsHide: true })
                }
              }
              rmSync(d.path, { recursive: true, force: true })
              removedWorkDirs++
              freedBytes += d.bytes
            } catch { /* skip locked dir */ }
          }
          // Prune stale worktree metadata on user workspaces
          for (const w of readStore().workspaces) {
            if (existsSync(join(w.dir, '.git'))) {
              spawnSync('git', ['-C', w.dir, 'worktree', 'prune'], { timeout: 5000, windowsHide: true })
            }
          }
        }
        if (scope === 'all' || scope === 'verify-cache') {
          for (const f of info.verifyFiles) {
            try { rmSync(f.path, { force: true }); removedVerify++; freedBytes += f.bytes } catch { /* skip */ }
          }
        }
        bumpStateRev()
        return { ok: true, removedWorkspaces, archivedSessions, removedWorkDirs, skippedDirty, removedVerify, freedBytes, ledgerCount }
      })
    },
  }), 'concierge: cleanup')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/ledger',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        json(res, { file: ledgerFile, entries: syncWorkLedger() })
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: ledger')

  return { readWorkLedger, syncWorkLedger, inspectCleanup }
}

