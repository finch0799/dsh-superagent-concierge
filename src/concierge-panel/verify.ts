/** Ticket session inspection, non-git workspace rollback, automated verification, and `/verify` / `/diff` routes. */
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { Ticket } from '../core/model.ts'
import { ticketStage } from '../core/stage.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { parsePorcelainStatus, reverseApplyUnifiedHunks } from './pure.ts'
import type { LiveStep, RollbackRecord, SessionEventLike, TicketSessionStats, UnifiedHunk, VerifyRecord, VerifyStep } from './types.ts'

export function registerVerify(panel: PanelContext) {
  const {
    ctx, dropDir, store, stateDir, bumpStateRev,
    writeJsonAtomic, writeTextAtomic, candidateDirs, normalizePathKey,
    gitIn, isRepo, baseOf, changedFiles, commandExists,
  } = panel

  const extractToolSteps = (
    events: readonly { type?: string; time?: number; data?: unknown }[],
    limit: number,
  ): LiveStep[] => {
    const steps: LiveStep[] = []
    for (const event of events) {
      if (event?.type !== 'tool/call') continue
      const data = (event.data && typeof event.data === 'object' ? event.data : {}) as {
        name?: unknown; arguments?: unknown
      }
      const name = String(data.name ?? '')
      let detail = ''
      try {
        const args = (typeof data.arguments === 'string'
          ? JSON.parse(data.arguments)
          : data.arguments) as Record<string, unknown> | null | undefined
        if (args && typeof args === 'object') {
          detail = String(args.description ?? args.command ?? args.file_path ?? args.summary ?? '')
            .replace(/\s+/g, ' ').slice(0, 120)
        }
      } catch { /* not JSON */ }
      steps.push({ at: new Date(typeof event.time === 'number' ? event.time : Date.now()).toISOString(), tool: name, detail })
    }
    return steps.slice(-limit)
  }

  const persistedLiveCache = new Map<string, { at: number; steps: LiveStep[] }>()
  const warmLiveSteps = async (ticketId: string, limit = 8): Promise<void> => {
    if (!ticketId) return
    const sessionId = `worker-${ticketId}`
    const ctxAny = ctx as unknown as {
      get?: (k: string) => unknown
    }
    const agentsSvc = ctxAny.get?.('agents') as {
      get?: (id: string) => { session?: { snapshotEvents?: () => readonly { type?: string; time?: number; data?: unknown }[] } } | undefined
    } | undefined
    if (agentsSvc?.get?.(sessionId)?.session?.snapshotEvents) return
    const cached = persistedLiveCache.get(ticketId)
    if (cached && Date.now() - cached.at < 2500) return
    const persistSvc = ctxAny.get?.('sessionPersistence') as {
      open?: (id: string, mode: 'read') => Promise<
        AsyncDisposable & { read: (offset?: number, length?: number) => Promise<{ events: readonly { type?: string; time?: number; data?: unknown }[] }> }
      >
    } | undefined
    if (!persistSvc?.open) return
    try {
      const collected: { type?: string; time?: number; data?: unknown }[] = []
      await using handle = await persistSvc.open(sessionId, 'read')
      for (let offset = 0; offset < 4096;) {
        const page = await handle.read(offset, 512)
        if (!page.events.length) break
        collected.push(...page.events)
        offset += page.events.length
      }
      if (persistedLiveCache.size > 64) {
        const oldest = persistedLiveCache.keys().next().value
        if (oldest) persistedLiveCache.delete(oldest)
      }
      persistedLiveCache.set(ticketId, { at: Date.now(), steps: extractToolSteps(collected, limit) })
    } catch { /* session may not be persisted yet */ }
  }

  /** The live steps of a running ticket: prefers live `ctx.agents` memory snapshot, then `ctx.sessionPersistence`
   *  (storage-backend agnostic for JSONL & SQLite), falling back to legacy zstd scan only when DSH services are absent. */
  const liveSteps = (ticketId: string, limit = 8): LiveStep[] => {
    const sessionId = `worker-${ticketId}`
    const ctxAny = ctx as unknown as { get?: (k: string) => unknown }
    const agentsSvc = ctxAny.get?.('agents') as {
      get?: (id: string) => { session?: { snapshotEvents?: () => readonly { type?: string; time?: number; data?: unknown }[] } } | undefined
    } | undefined
    const snap = agentsSvc?.get?.(sessionId)?.session?.snapshotEvents?.()
    if (Array.isArray(snap)) return extractToolSteps(snap, limit)

    const cached = persistedLiveCache.get(ticketId)
    if (cached && Date.now() - cached.at < 10_000) return cached.steps.slice(-limit)

    const persistSvc = ctxAny.get?.('sessionPersistence') as { open?: unknown } | undefined
    if (persistSvc?.open) {
      void warmLiveSteps(ticketId, limit)
      return cached ? cached.steps.slice(-limit) : []
    }

    // Legacy fallback when running outside a full DSH host (e.g., isolated unit mocks).
    const roots = [
      join(stateDir, '..', '..', 'sessions'),
      join(stateDir, '..', 'sessions'),
      join(dropDir, '..', '..', 'sessions'),
    ]
    let found: string | undefined
    for (const root of roots) {
      if (found || !existsSync(root)) continue
      try {
        for (const scope of readdirSync(root, { withFileTypes: true })) {
          if (!scope.isDirectory()) continue
          const candidate = join(root, scope.name, sessionId, 'session.v4.jsonl.zstd')
          if (existsSync(candidate)) { found = candidate; break }
        }
      } catch { /* try the next root */ }
    }
    if (!found) return []
    let text = ''
    try {
      const raw = readFileSync(found)
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      let cursor = 0
      const starts: number[] = []
      while (true) {
        const at = raw.indexOf(magic, cursor)
        if (at < 0) break
        starts.push(at); cursor = at + 4
      }
      for (const [index, start] of starts.entries()) {
        const end = index + 1 < starts.length ? starts[index + 1]! : raw.length
        try { text += zstdDecompressSync(raw.subarray(start, end)).toString('utf8') } catch { /* partial frame */ }
      }
    } catch { return [] }
    const parsed: { type?: string; time?: number; data?: unknown }[] = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try { parsed.push(JSON.parse(line) as { type?: string; time?: number; data?: unknown }) } catch { /* ignore */ }
    }
    return extractToolSteps(parsed, limit)
  }

  const readTicketSessionEvents = async (ticketId: string, maxEvents = 4096): Promise<readonly SessionEventLike[]> => {
    const sessionId = `worker-${ticketId}`
    const ctxAny = ctx as unknown as { get?: (k: string) => unknown }
    const agentsSvc = ctxAny.get?.('agents') as {
      get?: (id: string) => { session?: { snapshotEvents?: () => readonly SessionEventLike[] } } | undefined
    } | undefined
    const live = agentsSvc?.get?.(sessionId)?.session?.snapshotEvents?.()
    if (Array.isArray(live) && live.length > 0) return live.slice(-maxEvents)
    const persistSvc = ctxAny.get?.('sessionPersistence') as {
      open?: (id: string, mode: 'read') => Promise<
        AsyncDisposable & { read: (offset?: number, length?: number) => Promise<{ events: readonly SessionEventLike[] }> }
      >
    } | undefined
    if (!persistSvc?.open) return []
    try {
      const collected: SessionEventLike[] = []
      await using handle = await persistSvc.open(sessionId, 'read')
      for (let offset = 0; offset < maxEvents;) {
        const page = await handle.read(offset, 512)
        if (!page.events.length) break
        collected.push(...page.events)
        offset += page.events.length
      }
      return collected
    } catch {
      return []
    }
  }

  const readTicketStats = async (ticketId: string): Promise<TicketSessionStats | null> => {
    const sessionId = `worker-${ticketId}`
    const ctxAny = ctx as unknown as { get?: (k: string) => unknown }
    const agentsSvc = ctxAny.get?.('agents') as {
      get?: (id: string) => { session?: unknown } | undefined
    } | undefined
    const liveSession = agentsSvc?.get?.(sessionId)?.session
    const projections = ctxAny.get?.('sessionProjections') as {
      stateOf?: (session: unknown, key: string) => unknown
    } | undefined
    if (liveSession && typeof projections?.stateOf === 'function') {
      try {
        const st = projections.stateOf(liveSession, 'sessionStats') as Omit<TicketSessionStats, 'source'> | undefined
        if (st && typeof st === 'object' && typeof st.turns === 'number') {
          return { ...st, source: 'projection' }
        }
      } catch { /* fall through to event fold */ }
    }
    const events = await readTicketSessionEvents(ticketId)
    if (!events.length) return null
    let turns = 0, steps = 0, llmMs = 0, toolMs = 0, decodeTokens = 0
    const turnStarts = new Set<number>()
    const callTimes = new Map<string, number>()
    let stepStart = 0
    for (const ev of events) {
      const t = typeof ev.time === 'number' ? ev.time : 0
      const d = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>
      if (ev.type === 'step/start') {
        stepStart = t
        if (typeof d.turn === 'number') turnStarts.add(d.turn)
      } else if (ev.type === 'step/end') {
        steps += 1
        if (stepStart > 0 && t >= stepStart) llmMs += (t - stepStart)
        stepStart = 0
      } else if (ev.type === 'assistant/message') {
        const usage = (d.usage && typeof d.usage === 'object' ? d.usage : {}) as Record<string, unknown>
        if (typeof usage.outputTokens === 'number') decodeTokens += usage.outputTokens
        else if (typeof usage.completion_tokens === 'number') decodeTokens += usage.completion_tokens
      } else if (ev.type === 'tool/call') {
        const cid = String(d.callId ?? d.id ?? '')
        if (cid && t > 0) callTimes.set(cid, t)
      } else if (ev.type === 'tool/result') {
        const cid = String(d.callId ?? d.id ?? '')
        const start = cid ? callTimes.get(cid) : undefined
        if (start && t >= start) toolMs += (t - start)
      }
    }
    turns = turnStarts.size || (steps > 0 ? 1 : 0)
    return { turns, steps, llmMs, toolMs, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens, source: 'events' }
  }

  /** Reads non-Git per-turn file changes and unified hunks recorded by `@deepseek-ai/dsh-workspace-changes`. */
  const readWorkspaceChangesDiff = async (ticketId: string): Promise<{
    changes: { code: string; path: string; added: number; deleted: number }[]
    stat: string
    diff: string
    added: number
    deleted: number
  } | null> => {
    const ctxAny = ctx as unknown as { get?: (k: string) => unknown }
    const wc = ctxAny.get?.('workspaceChanges') as {
      summary?: (sessionId: string, seq: number) => {
        turn: number; cwd: string; total: number; added: number; deleted: number
        files: { path: string; display: string; added: number; deleted: number; binary?: boolean; oversized?: boolean }[]
      } | undefined
      diff?: (sessionId: string, seq: number, index: number, signal: AbortSignal) => Promise<{
        kind: 'text' | 'binary' | 'oversized'; path: string; display: string; before?: boolean; after?: boolean
        hunks?: { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }[]
      } | undefined>
    } | undefined
    if (!wc?.summary) return null
    const sessionId = `worker-${ticketId}`
    const events = await readTicketSessionEvents(ticketId)
    const changeSeqs = events
      .filter(ev => ev.type === 'workspace/changes' && typeof ev.seq === 'number')
      .map(ev => ev.seq as number)
    if (!changeSeqs.length) return null

    const fileEntries: { seq: number; index: number; display: string; added: number; deleted: number; binary?: boolean; oversized?: boolean }[] = []
    const byDisplay = new Map<string, (typeof fileEntries)[number]>()
    for (const seq of changeSeqs) {
      const sum = wc.summary(sessionId, seq)
      if (!sum?.files?.length) continue
      sum.files.forEach((f, index) => {
        const entry = { seq, index, display: f.display || f.path, added: f.added ?? 0, deleted: f.deleted ?? 0, binary: f.binary, oversized: f.oversized }
        byDisplay.set(entry.display, entry)
      })
    }
    fileEntries.push(...byDisplay.values())
    if (!fileEntries.length) return null

    const changes = fileEntries.map(f => ({ code: 'M', path: f.display, added: f.added, deleted: f.deleted }))
    const stat = fileEntries.map(f => `${f.display} | +${f.added} -${f.deleted}`).join('\n')
    const totalAdded = fileEntries.reduce((s, f) => s + f.added, 0)
    const totalDeleted = fileEntries.reduce((s, f) => s + f.deleted, 0)

    const chunks: string[] = []
    const signal = AbortSignal.timeout(8000)
    if (typeof wc.diff === 'function') {
      for (const f of fileEntries.slice(0, 30)) {
        try {
          const d = await wc.diff(sessionId, f.seq, f.index, signal)
          if (!d) continue
          if (d.kind === 'binary') { chunks.push(`diff --workspace a/${f.display} b/${f.display}\nBinary files differ`); continue }
          if (d.kind === 'oversized') { chunks.push(`diff --workspace a/${f.display} b/${f.display}\n(file oversized, diff omitted)`); continue }
          const head = [
            `diff --workspace a/${f.display} b/${f.display}`,
            `--- ${d.before ? `a/${f.display}` : '/dev/null'}`,
            `+++ ${d.after ? `b/${f.display}` : '/dev/null'}`,
          ]
          for (const h of d.hunks ?? []) {
            head.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`)
            head.push(...h.lines)
          }
          chunks.push(head.join('\n'))
        } catch { /* ignore individual file diff error */ }
      }
    }
    const diff = chunks.join('\n')
    return {
      changes,
      stat,
      diff: diff.length > 200_000 ? diff.slice(0, 200_000) + '\n…（diff 过长，已截断）' : diff,
      added: totalAdded,
      deleted: totalDeleted,
    }
  }

  /** Reads what a ticket changed: its directory's git state, or DSH `workspaceChanges` unified diff / file listing when not a repository. */
  const inspect = async (ticket: Ticket | undefined): Promise<unknown> => {
    if (!ticket) return { error: 'unknown ticket' }
    const out: Record<string, unknown> = { name: ticket.execution?.name ?? '', candidates: candidateDirs(ticket) }
    // Prefer the first candidate that is actually a git work tree with commits.
    let dir = ''
    for (const candidate of candidateDirs(ticket)) {
      try {
        const probe = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: candidate, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim()
        if (probe === 'true') { dir = candidate; break }
      } catch { /* not a repository */ }
    }
    if (!dir) dir = ticket.execution?.directory ?? ''
    out.directory = dir
    if (!dir || !existsSync(dir)) return { ...out, error: '工作目录不存在' }
    try {
      const git = (args: string[]): string => {
        try {
          return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, windowsHide: true }).trim()
        } catch { return '' }
      }
      const gitRaw = (args: string[]): string => {
        try {
          return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, windowsHide: true }).replace(/[\r\n]+$/, '')
        } catch { return '' }
      }
      const inside = git(['rev-parse', '--is-inside-work-tree'])
      if (inside !== 'true') {
        // Non-Git workspace: prefer native `@deepseek-ai/dsh-workspace-changes` per-turn file diffs, plus recursive file listing.
        const files: { path: string; size: number }[] = []
        const walk = (cur: string, relPrefix: string, depth: number): void => {
          if (depth > 3 || files.length >= 60) return
          for (const entry of readdirSync(cur, { withFileTypes: true })) {
            if (files.length >= 60) break
            if (entry.name === 'node_modules' || entry.name === '.git') continue
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
            const full = join(cur, entry.name)
            if (entry.isFile()) {
              try { files.push({ path: rel, size: statSync(full).size }) } catch { /* ignore */ }
            } else if (entry.isDirectory()) {
              try { walk(full, rel, depth + 1) } catch { /* ignore */ }
            }
          }
        }
        walk(dir, '', 0)
        const wcDiff = await readWorkspaceChangesDiff(ticket.id)
        const rb = readRollback(ticket.id)
        if (wcDiff) {
          return {
            ...out,
            git: false,
            source: 'workspace-changes',
            files,
            changes: wcDiff.changes,
            stat: wcDiff.stat,
            diff: wcDiff.diff,
            added: wcDiff.added,
            deleted: wcDiff.deleted,
            clean: wcDiff.changes.length === 0,
            canRollback: !rb && wcDiff.changes.length > 0,
            rolledBack: Boolean(rb),
            ...(rb ? { rollbackInfo: rb } : {}),
          }
        }
        return { ...out, git: false, source: 'listing', files, canRollback: false, rolledBack: Boolean(rb), ...(rb ? { rollbackInfo: rb } : {}) }
      }
      const rb = readRollback(ticket.id)
      const branch = git(['branch', '--show-current'])
      const status = gitRaw(['-c', 'core.quotepath=false', 'status', '--porcelain'])
      const changes = parsePorcelainStatus(status)
      // 验收要看的是"这张票相对基线改了什么"，而不是"最后一个提交改了什么"。
      const base = (() => {
        const remote = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '')
        for (const name of [remote, 'master', 'main', 'trunk']) {
          if (name && git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name])) return name
        }
        return ''
      })()
      const range = base && base !== branch ? `${base}...HEAD` : 'HEAD~1'
      const stat = git(['-c', 'core.quotepath=false', 'diff', '--stat', range])
      const diff = git(['-c', 'core.quotepath=false', 'diff', range])
      // 这张票的分支已经并进基线了没有：并了就不该再说"没有改动"，那是两回事。
      const merged = Boolean(base) && (() => {
        try { execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', base], { cwd: dir, stdio: 'ignore', timeout: 5000, windowsHide: true }); return true } catch { return false }
      })()
      const log = git(['log', '--oneline', '-8'])
      return {
        ...out, git: true, branch, base: base || '', merged,
        commits: log ? log.split('\n').filter(Boolean) : [],
        changes, stat, range,
        diff: diff.length > 200_000 ? diff.slice(0, 200_000) + '\n…（diff 过长，已截断）' : diff,
        clean: changes.length === 0,
        canRollback: !rb && (changes.length > 0 || Boolean(log) && !merged),
        rolledBack: Boolean(rb),
        ...(rb ? { rollbackInfo: rb } : {}),
      }
    } catch (error) {
      return { ...out, error: String(error) }
    }
  }

  const rollbackDir = join(stateDir, 'concierge-rollbacks')
  const rollbackPath = (id: string): string => join(rollbackDir, `${id}.json`)
  const rollbackCache = new Map<string, RollbackRecord | undefined>()
  const readRollback = (id: string): RollbackRecord | undefined => {
    if (rollbackCache.has(id)) return rollbackCache.get(id)
    const file = rollbackPath(id)
    let rec: RollbackRecord | undefined
    if (existsSync(file)) {
      try { rec = JSON.parse(readFileSync(file, 'utf8')) as RollbackRecord } catch { rec = undefined }
    }
    if (rollbackCache.size >= 300) {
      const oldest = rollbackCache.keys().next().value
      if (oldest) rollbackCache.delete(oldest)
    }
    rollbackCache.set(id, rec)
    return rec
  }
  const saveRollback = (rec: RollbackRecord): void => {
    writeJsonAtomic(rollbackPath(rec.ticket), rec)
    rollbackCache.set(rec.ticket, rec)
  }

  const planOrExecuteNonGitRollback = async (
    ticket: Ticket,
    dir: string,
    dryRun: boolean,
  ): Promise<{
    ok: true
    dryRun: boolean
    git: false
    ticket: string
    restored: string[]
    deleted: string[]
    skipped: { path: string; reason: string }[]
  }> => {
    const ctxAny = ctx as unknown as { get?: (k: string) => unknown }
    const wc = ctxAny.get?.('workspaceChanges') as {
      summary?: (sessionId: string, seq: number) => {
        files: { path: string; display: string; added: number; deleted: number; binary?: boolean; oversized?: boolean }[]
      } | undefined
      diff?: (sessionId: string, seq: number, index: number, signal: AbortSignal) => Promise<{
        kind: 'text' | 'binary' | 'oversized'; path: string; display: string; before?: boolean; after?: boolean
        hunks?: UnifiedHunk[]
      } | undefined>
    } | undefined
    if (!wc?.summary || typeof wc.diff !== 'function') {
      throw new Error('当前运行时未启用文件改动追踪，无法自动撤回非 Git 目录的改动')
    }
    const sessionId = `worker-${ticket.id}`
    const events = await readTicketSessionEvents(ticket.id)
    const changeSeqs = events
      .filter(ev => ev.type === 'workspace/changes' && typeof ev.seq === 'number')
      .map(ev => ev.seq as number)
    if (!changeSeqs.length) throw new Error('该任务没有可撤回的文件改动记录')

    const realRoot = realpathSync(dir)
    const normRoot = normalizePathKey(realRoot)
    const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
    const resolveSafeInRoot = (relOrAbs: string): string | null => {
      const full = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(realRoot, relOrAbs)
      let check = full
      while (!existsSync(check)) {
        const parent = dirname(check)
        if (parent === check) break
        check = parent
      }
      const realCheck = existsSync(check) ? realpathSync(check) : check
      const normCheck = normalizePathKey(realCheck)
      if (normCheck !== normRoot && !normCheck.startsWith(rootPrefix)) return null
      const normFull = normalizePathKey(full)
      if (normFull === normRoot || !normFull.startsWith(rootPrefix)) return null
      return full
    }

    // Simulate reverse-applying all turns in reverse chronological order so multi-turn edits unwind cleanly.
    const signal = AbortSignal.timeout(10_000)
    const virtualState = new Map<string, { full: string; display: string; exists: boolean; content: string; action: 'restore' | 'delete' }>()
    const skipped: { path: string; reason: string }[] = []
    const skippedSet = new Set<string>()
    const markSkip = (display: string, reason: string) => {
      if (skippedSet.has(display)) return
      skippedSet.add(display)
      skipped.push({ path: display, reason })
    }

    for (let sIdx = changeSeqs.length - 1; sIdx >= 0; sIdx--) {
      const seq = changeSeqs[sIdx]!
      const sum = wc.summary(sessionId, seq)
      if (!sum?.files?.length) continue
      for (let i = 0; i < sum.files.length; i++) {
        const f = sum.files[i]!
        const display = f.display || f.path
        if (skippedSet.has(display)) continue
        const full = resolveSafeInRoot(f.path || display)
        if (!full) { markSkip(display, '路径超出任务工作目录，已安全跳过'); continue }
        const d = await wc.diff(sessionId, seq, i, signal)
        if (!d) { markSkip(display, '缺少变更详情'); continue }
        if (d.kind === 'binary' || d.kind === 'oversized') {
          markSkip(display, d.kind === 'binary' ? '二进制文件暂不支持自动撤回' : '超大文件暂不支持自动撤回')
          continue
        }
        let state = virtualState.get(full)
        if (!state) {
          const existsNow = existsSync(full)
          const contentNow = existsNow ? readFileSync(full, 'utf8') : ''
          state = { full, display, exists: existsNow, content: contentNow, action: 'restore' }
        }
        if (d.before === false && d.after === true) {
          // File was newly created in this turn: verify it still matches or remove it on rollback.
          if (!state.exists) {
            state.action = 'delete'
            virtualState.set(full, state)
            continue
          }
          const check = reverseApplyUnifiedHunks(state.content, d.hunks ?? [])
          if (!check.ok) { markSkip(display, check.reason); virtualState.delete(full); continue }
          state.exists = false
          state.content = ''
          state.action = 'delete'
          virtualState.set(full, state)
        } else {
          const rev = reverseApplyUnifiedHunks(state.exists ? state.content : '', d.hunks ?? [])
          if (!rev.ok) { markSkip(display, rev.reason); virtualState.delete(full); continue }
          state.exists = true
          state.content = rev.restored
          state.action = 'restore'
          virtualState.set(full, state)
        }
      }
    }

    const restored: string[] = []
    const deleted: string[] = []
    for (const item of virtualState.values()) {
      if (item.action === 'delete') deleted.push(item.display)
      else restored.push(item.display)
    }
    if (!restored.length && !deleted.length) {
      const reason = skipped.length ? skipped.map(s => `${s.path}（${s.reason}）`).join('；') : '没有可撤回的文件改动'
      throw new Error(`无法自动撤回：${reason}`)
    }
    if (!dryRun) {
      for (const item of virtualState.values()) {
        if (item.action === 'delete') {
          if (existsSync(item.full)) rmSync(item.full, { force: true })
        } else {
          mkdirSync(dirname(item.full), { recursive: true })
          writeTextAtomic(item.full, item.content)
        }
      }
      saveRollback({
        ticket: ticket.id,
        at: new Date().toISOString(),
        git: false,
        restored,
        deleted,
        ...(skipped.length ? { skipped } : {}),
      })
      bumpStateRev()
    }
    return { ok: true, dryRun, git: false, ticket: ticket.id, restored, deleted, skipped }
  }

  // ── 最小回归 ──
  // 一张票改完之后，在它自己的工作目录里真跑一遍"这个项目能跑的最硬的检查"，把结果落盘。
  // 没有可用检查的项目如实记成 weak（只有语法级），绝不假装通过——假的绿灯比没有灯更危险。
  const verifyDir = join(stateDir, 'concierge-verify')
  const verifyPath = (id: string): string => join(verifyDir, `${id}.json`)
  // 页面每秒拉一次 state，120 张票就是 120 次读文件；缓存一份，落盘时一起更新（上限 300 条防长期运行泄漏）。
  const MAX_VERIFY_CACHE = 300
  const verifyCache = new Map<string, VerifyRecord | undefined>()
  const rememberVerify = (id: string, record: VerifyRecord | undefined): void => {
    if (!verifyCache.has(id) && verifyCache.size >= MAX_VERIFY_CACHE) {
      const oldest = verifyCache.keys().next().value
      if (oldest) verifyCache.delete(oldest)
    }
    verifyCache.set(id, record)
  }
  const readVerify = (id: string): VerifyRecord | undefined => {
    if (verifyCache.has(id)) return verifyCache.get(id)
    const path = verifyPath(id)
    let record: VerifyRecord | undefined
    if (existsSync(path)) {
      try { record = JSON.parse(readFileSync(path, 'utf8')) as VerifyRecord } catch { record = undefined }
    }
    rememberVerify(id, record)
    return record
  }
  const saveVerify = (record: VerifyRecord): void => {
    writeJsonAtomic(verifyPath(record.ticket), record)
    rememberVerify(record.ticket, record)
  }

  /** 一张票该跑哪些检查：先语法级（不需要依赖），再项目自己的类型检查/构建（最硬那道）。 */
  /** 一张票该跑哪些检查：先语法级（不需要依赖），再项目自己的类型检查/构建（最硬那道）。
   *  返回 `linked`：为跑检查临时借来的 node_modules 软链，跑完要拆掉。 */
  const checksFor = (dir: string, changed: string[], base: string): {
    steps: { name: string; cmd: string; args: string[]; project: boolean }[]
    linked: string
  } => {
    const steps: { name: string; cmd: string; args: string[]; project: boolean }[] = []
    const has = (rel: string): boolean => existsSync(join(dir, rel))
    for (const file of changed.slice(0, 40)) {
      const full = join(dir, file)
      if (!existsSync(full)) continue
      if (/\.(m?js|cjs)$/.test(file)) steps.push({ name: `语法 ${file}`, cmd: 'node', args: ['--check', full], project: false })
      else if (/\.json$/.test(file)) steps.push({ name: `JSON ${file}`, cmd: 'node', args: ['-e', `JSON.parse(require('node:fs').readFileSync(${JSON.stringify(full)},'utf8'))`], project: false })
      else if (/\.sh$/.test(file)) steps.push({ name: `sh 语法 ${file}`, cmd: 'sh', args: ['-n', full], project: false })
      else if (/\.py$/.test(file) && commandExists('python3')) steps.push({ name: `语法 ${file}`, cmd: 'python3', args: ['-m', 'py_compile', full], project: false })
    }
    // worktree 里没有 node_modules：从主仓库借一份软链，跑完立即拆掉，
    // 否则 git status 里会多一个 ?? node_modules 的脏点。
    const common = gitIn(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const mainRoot = common ? dirname(common) : ''
    let linked = ''
    const target = join(dir, 'node_modules')
    const ours = ((): boolean => {
      try { return Boolean(mainRoot) && normalizePathKey(readlinkSync(target)) === normalizePathKey(join(mainRoot, 'node_modules')) } catch { return false }
    })()
    if (mainRoot && existsSync(join(mainRoot, 'node_modules'))) {
      if (!existsSync(target)) {
        try {
          symlinkSync(join(mainRoot, 'node_modules'), target, process.platform === 'win32' ? 'junction' : 'dir')
          linked = target
        } catch { /* 借不到就只跑语法检查 */ }
      } else if (ours) linked = target   // 上一次跑完后没拆掉的，这次一起收拾
    }
    if (has('package.json') && existsSync(target)) {
      let scripts: Record<string, string> = {}
      try { scripts = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {} } catch { scripts = {} }
      const runner = has('pnpm-lock.yaml') && commandExists('pnpm') ? 'pnpm' : commandExists('npm') ? 'npm' : ''
      if (runner && scripts.typecheck) steps.push({ name: '项目类型检查', cmd: runner, args: ['run', '--silent', 'typecheck'], project: true })
      else if (runner && scripts.build) steps.push({ name: '项目构建', cmd: runner, args: ['run', '--silent', 'build'], project: true })
    } else if (has('pom.xml') && commandExists('mvn')) {
      // -o 离线，避免在验收路径上下依赖
      steps.push({ name: 'Maven 编译', cmd: 'mvn', args: ['-o', '-q', '-DskipTests', 'compile'], project: true })
    }
    void base
    return { steps, linked }
  }
  const runCheck = (cmd: string, args: string[], cwd: string, timeout = 180_000): Promise<{ code: number; out: string }> =>
    new Promise(resolve => {
      // On Windows, `npm`/`pnpm`/`mvn` are `.cmd` shims that require `shell: true` for `execFile`.
      const shell = process.platform === 'win32' && /^(npm|pnpm|mvn)$/i.test(cmd)
      execFile(cmd, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, CI: '1' }, ...(shell ? { shell: true } : {}) },
        (error, stdout, stderr) => {
          const raw = `${stdout ?? ''}${stderr ?? ''}`.trim()
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
          resolve({ code, out: raw.length > 4000 ? `…（前略）\n${raw.slice(-4000)}` : raw })
        })
    })
  const verifying = new Set<string>()
  const verifyInFlight = new Map<string, Promise<VerifyRecord>>()
  /** 真跑一遍，落盘，返回记录。同一个票并发调用共享同一个在途 Promise，避免并发删建 node_modules 软链或绕过验收门禁。 */
  const verifyTicket = (ticket: Ticket): Promise<VerifyRecord> => {
    const existing = verifyInFlight.get(ticket.id)
    if (existing) return existing
    verifying.add(ticket.id)
    const run = (async (): Promise<VerifyRecord> => {
      const dir = candidateDirs(ticket).find(candidate => isRepo(candidate)) ?? ticket.execution?.directory ?? ''
      if (!dir || !existsSync(dir) || !isRepo(dir)) {
        const record: VerifyRecord = { ticket: ticket.id, at: new Date().toISOString(), directory: dir, ok: true, weak: true,
          note: '这张票的工作目录不是 git 仓库，跑不了回归', steps: [] }
        saveVerify(record)
        return record
      }
      const base = baseOf(dir)
      const changed = changedFiles(dir, base)
      const plan = checksFor(dir, changed, base)
      try {
        if (!plan.steps.length) {
          const record: VerifyRecord = { ticket: ticket.id, at: new Date().toISOString(), directory: dir, ok: true, weak: true,
            note: changed.length ? `改了 ${changed.length} 个文件，但这个项目没有可自动跑的最小回归（依赖没装或没有检查脚本）` : '没有相对基线的改动', steps: [] }
          saveVerify(record)
          return record
        }
        const steps: VerifyStep[] = []
        for (const step of plan.steps) {
          const started = Date.now()
          const { code, out } = await runCheck(step.cmd, step.args, dir, step.project ? 180_000 : 30_000)
          steps.push({ name: step.name, cmd: `${step.cmd} ${step.args.join(' ')}`, code, ok: code === 0, ms: Date.now() - started, output: out })
        }
        const failed = steps.filter(step => !step.ok)
        const projectRan = plan.steps.some(step => step.project)
        const record: VerifyRecord = {
          ticket: ticket.id, at: new Date().toISOString(), directory: dir,
          ok: failed.length === 0, weak: !projectRan,
          note: failed.length ? `${failed.length} 项没过：${failed.map(step => step.name).join('、')}`
            : projectRan ? `项目自己的检查过了（${steps.filter(step => step.ok).length} 项）`
              : `只有语法级检查（${steps.length} 项）——这个项目没有更硬的自动检查`,
          steps,
        }
        saveVerify(record)
        return record
      } finally {
        // 借来的 node_modules 软链用完就拆，别留在工单目录里污染 git status
        if (plan.linked) { try { rmSync(plan.linked, { force: true }) } catch { /* ignore */ } }
      }
    })().finally(() => {
      verifying.delete(ticket.id)
      verifyInFlight.delete(ticket.id)
    })
    verifyInFlight.set(ticket.id, run)
    return run
  }

  /** 把所有"等人验收"、还没跑过回归的票排进队列；同一张只跑一次，已落盘的结果重启后不重复跑，失败也不影响网页。 */
  const autoVerify = (preloaded?: Ticket[]): void => {
    let list: Ticket[]
    try { list = preloaded ?? store.tickets.list() } catch { return }
    for (const ticket of list) {
      const stage = ticketStage(ticket)
      if (stage.stage !== 'person' || stage.action !== 'review') continue
      if (readVerify(ticket.id) !== undefined || verifying.has(ticket.id)) continue
      void verifyTicket(ticket).catch(() => { /* 回归自己失败不该弄坏页面 */ })
    }
  }

  // ── 最小回归 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/verify',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        const id = url.searchParams.get('ticket') ?? ''
        if (!id) { json(res, { error: '需要 ticket' }); return }
        json(res, { verify: readVerify(id) ?? null })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { ticket?: unknown }
        const id = String(body.ticket ?? url.searchParams.get('ticket') ?? '')
        const ticket = store.tickets.list().find(item => item.id === id)
        if (!ticket) throw new Error('任务不存在')
        return { verify: await verifyTicket(ticket) }
      })
    },
  }), 'concierge: verify')

  // ── 一个任务改了什么（验收闭环）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/diff',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const id = url.searchParams.get('ticket') ?? ''
      json(res, await inspect(store.tickets.list().find(t => t.id === id)))
    },
  }), 'concierge: diff')

  return {
    extractToolSteps,
    warmLiveSteps,
    liveSteps,
    readTicketSessionEvents,
    readTicketStats,
    readWorkspaceChangesDiff,
    inspect,
    readRollback,
    saveRollback,
    planOrExecuteNonGitRollback,
    verifying,
    readVerify,
    saveVerify,
    verifyTicket,
    autoVerify,
  }
}
export type VerifyApi = ReturnType<typeof registerVerify>

