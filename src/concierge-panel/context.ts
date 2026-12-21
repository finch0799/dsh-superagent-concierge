/** Shared runtime context for Concierge panel modules: store persistence, generation helpers, git probes, and dispatch queues. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { archivePreview, type ArchivePreview } from '../concierge-archive.ts'
import { readGenerations } from '../concierge-epoch.ts'
import { dispatchTo, repliesOf, type Request as InboxRequest } from '../concierge-lines.ts'
import { ConciergeMemory } from '../concierge-memory.ts'
import type { Ticket } from '../core/model.ts'
import { RoleModelSchema } from '../policy.ts'
import { notifyChatInboxWritten } from '../sources/chat.ts'
import { DEFAULT_ROLES, parsePorcelainStatus, safeColor, sentOf } from './pure.ts'
import type { Channel, ConciergeHostConfig, EpochRecord, OrchestratorFacade, Store, Workspace } from './types.ts'

export function createPanelContext(ctx: Context, config: ConciergeHostConfig) {
  const { dropDir, conversation, sender } = config
  const orchestrator = ctx.orchestrator as unknown as OrchestratorFacade
  const store = orchestrator.store
  const stateDir = orchestrator.machine?.stateDir ?? join(dropDir, '..')
  const storeFile = join(stateDir, 'concierge-store.json')
  const prefsFile = join(stateDir, 'concierge-prefs.json')
  // SQLite + FTS5 结构化长期记忆引擎（融合 Letta 核心记忆 + Mem0 自动召回/迭代 + claude-mem 本地零依赖检索）
  const memoryKb = new ConciergeMemory(join(stateDir, 'concierge-memory.sqlite'))

  let stateRev = 0
  let lastStateSig = ''
  let onDispatchedInbox: (() => void) | null = null

  const getStateRev = (): number => stateRev
  const setStateRev = (next: number): void => { stateRev = next }
  const bumpStateRev = (): number => {
    lastStateSig = ''
    stateRev += 1
    return stateRev
  }
  const getLastStateSig = (): string => lastStateSig
  const setLastStateSig = (sig: string): void => { lastStateSig = sig }
  const setOnDispatchedInbox = (fn: (() => void) | null): void => { onDispatchedInbox = fn }

  let tempSeq = 0
  /** Atomic text write with Windows `EPERM`/`EBUSY` rename retry and guaranteed temp cleanup. */
  const writeTextAtomic = (file: string, text: string, mode?: number): void => {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${++tempSeq}.tmp`
    writeFileSync(temp, text, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8')
    let renamed = false
    for (let attempt = 0; attempt < 5; attempt++) {
      try { renameSync(temp, file); renamed = true; break }
      catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY') && attempt < 4) {
          const sab = new SharedArrayBuffer(4)
          Atomics.wait(new Int32Array(sab), 0, 0, 25 * (attempt + 1))
          continue
        }
        try { rmSync(temp, { force: true }) } catch { /* ignore */ }
        throw err
      }
    }
    if (!renamed) {
      try { rmSync(temp, { force: true }) } catch { /* ignore */ }
    }
  }

  /** Atomic JSON write with a unique per-write temp filename so concurrent async writers never collide. */
  const writeJsonAtomic = (file: string, data: unknown, indent = 2): void => {
    writeTextAtomic(file, JSON.stringify(data, null, indent))
  }

  const readUiPrefs = (): Record<string, unknown> => {
    try {
      if (!existsSync(prefsFile)) return {}
      const raw = JSON.parse(readFileSync(prefsFile, 'utf8'))
      return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    } catch { return {} }
  }

  const writeUiPrefs = (patch: Record<string, unknown>): Record<string, unknown> => {
    const next = { ...readUiPrefs(), ...patch }
    writeJsonAtomic(prefsFile, next)
    return next
  }

  const commandExists = (name: string): boolean => {
    try {
      if (process.platform === 'win32') execFileSync('where', [name], { stdio: 'ignore', timeout: 3000, windowsHide: true })
      else execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore', timeout: 3000 })
      return true
    } catch { return false }
  }

  let hasGitMemo: boolean | null = null
  const hasGit = (): boolean => (hasGitMemo ??= commandExists('git'))

  const gitIn = (dir: string, args: string[]): string => {
    try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, windowsHide: true }).trim() } catch { return '' }
  }
  const gitInRaw = (dir: string, args: string[]): string => {
    try { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, windowsHide: true }).replace(/[\r\n]+$/, '') } catch { return '' }
  }
  const isRepo = (dir: string): boolean => gitIn(dir, ['rev-parse', '--is-inside-work-tree']) === 'true'
  /** 仓库的基线分支名；没有 master/main/trunk 就是空。 */
  const baseOf = (dir: string): string => {
    const remote = gitIn(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '')
    for (const name of [remote, 'master', 'main', 'trunk']) {
      if (name && gitIn(dir, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + name])) return name
    }
    return ''
  }
  /** 这张票相对基线改了哪些文件（已提交的 + 还没提交的）。 */
  const changedFiles = (dir: string, base: string): string[] => {
    const branch = gitIn(dir, ['branch', '--show-current'])
    const range = base && base !== branch ? `${base}...HEAD` : 'HEAD~1'
    const files = new Set<string>()
    for (const line of gitIn(dir, ['-c', 'core.quotepath=false', 'diff', '--name-only', range]).split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim())
    }
    for (const entry of parsePorcelainStatus(gitInRaw(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain']))) {
      files.add(entry.path)
    }
    return [...files]
  }

  /**
   * The default workspace: in desktop portable mode uses `<dataDir>/workspace` (self-contained), otherwise `~/work`.
   * Seeds a tiny welcome Markdown file only when creating a brand-new empty workspace so first-time users can test right away.
   */
  const defaultWorkspaceDir = (): string => {
    const explicit = process.env.DSH_SUPERAGENT_DEFAULT_WORKSPACE?.trim()
    const dir = explicit
      ? resolve(explicit)
      : process.env.DSH_SUPERAGENT_DESKTOP === '1'
        ? join(dirname(stateDir), 'workspace')
        : join(homedir(), 'work')
    try {
      const existed = existsSync(dir)
      mkdirSync(dir, { recursive: true })
      if (!existed || readdirSync(dir).length === 0) {
        const welcome = join(dir, '欢迎使用.md')
        if (!existsSync(welcome)) {
          writeFileSync(welcome, [
            '# 欢迎来到我的工作空间',
            '',
            '这是 Superagent Studio 为你准备的默认沙盒目录，你可以直接在这里体验：',
            '',
            '- 让助手帮你起草 Markdown 方案、周报或 PPT 演示稿（完成后可一键预览）',
            '- 拖拽或粘贴文件到这里让助手整理分析',
            '- 随时点击左上角工作区下拉框，切换为你电脑上的任意项目文件夹',
            '',
          ].join('\n'), 'utf8')
        }
      }
    } catch { /* A read-only home keeps the path as it is; browsing then shows it empty. */ }
    return dir
  }

  const normalizePathKey = (dir: string): string => {
    const abs = resolve(dir)
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }

  const emptyStore = (): Store => ({
    workspaces: [{ id: 'ws-main', name: '我的工作空间', dir: defaultWorkspaceDir(), currentEpoch: orchestrator.epoch ?? 1 }],
    channels: [{ id: 'ch-main', workspaceId: 'ws-main', kind: 'group', name: '通用助手', roleIds: DEFAULT_ROLES.map(r => r.id) }],
    roles: DEFAULT_ROLES,
  })

  /** Deduplicate on write (Windows-case-safe) and reconcile `currentEpoch` against global `runtime.epoch` so replies never vanish. */
  const normalize = (value: Store): Store => {
    const runtimeEpoch = typeof orchestrator.epoch === 'number' && Number.isInteger(orchestrator.epoch) && orchestrator.epoch > 0
      ? orchestrator.epoch
      : 1
    const byDir = new Map<string, Workspace>()
    const idRemap = new Map<string, string>()
    for (const w of value.workspaces) {
      if (!w || typeof w.id !== 'string' || typeof w.dir !== 'string') continue
      const key = normalizePathKey(w.dir)
      const parsedEpoch = typeof w.currentEpoch === 'number' && Number.isInteger(w.currentEpoch) && w.currentEpoch > 0 ? w.currentEpoch : runtimeEpoch
      const currentEpoch = Math.max(parsedEpoch, runtimeEpoch)
      const epochs = Array.isArray(w.epochs)
        ? w.epochs.filter(e => e && typeof e.epoch === 'number' && Number.isInteger(e.epoch) && e.epoch > 0 && typeof e.archivedAt === 'string')
          .map(e => ({ epoch: e.epoch, archivedAt: e.archivedAt,
            ...typeof e.masterSessionId === 'string' && e.masterSessionId ? { masterSessionId: e.masterSessionId } : {},
            ...typeof e.note === 'string' && e.note ? { note: e.note } : {},
            ...typeof e.carryOverSummary === 'string' && e.carryOverSummary ? { carryOverSummary: e.carryOverSummary } : {},
            ...e.context && typeof e.context === 'object' ? { context: e.context } : {} }))
        : []
      const prev = byDir.get(key)
      if (prev) {
        idRemap.set(w.id, prev.id)
        const mergedEpochs = new Map<number, EpochRecord>()
        for (const e of [...(prev.epochs ?? []), ...epochs]) mergedEpochs.set(e.epoch, e)
        const mergedList = [...mergedEpochs.values()].sort((a, b) => a.epoch - b.epoch)
        byDir.set(key, {
          ...prev,
          name: String(w.name ?? prev.name),
          currentEpoch: Math.max(prev.currentEpoch ?? 1, currentEpoch),
          ...mergedList.length ? { epochs: mergedList } : {},
        })
      } else {
        byDir.set(key, { id: w.id, name: String(w.name ?? w.dir), dir: w.dir, currentEpoch, ...epochs.length ? { epochs } : {} })
      }
    }
    const workspaces = [...byDir.values()]
    const ids = new Set(workspaces.map(w => w.id))
    const chanById = new Map<string, Channel>()
    for (const c of value.channels) {
      if (!c || typeof c.id !== 'string') continue
      const mappedWs = idRemap.get(c.workspaceId) ?? c.workspaceId
      if (!ids.has(mappedWs)) continue
      chanById.set(c.id, {
        id: c.id, workspaceId: mappedWs,
        kind: c.kind === 'dm' ? 'dm' : 'group',
        name: String(c.name ?? '未命名'),
        roleIds: Array.isArray(c.roleIds) ? c.roleIds.filter(r => typeof r === 'string') : [],
      })
    }
    const roles = value.roles
      .filter(r => r && typeof r.id === 'string' && typeof r.name === 'string')
      .map(r => {
        const parsedModel = r.model !== undefined ? RoleModelSchema.safeParse(r.model) : null
        return {
          id: r.id,
          name: r.name,
          prompt: String(r.prompt ?? ''),
          color: safeColor(r.color),
          ...(parsedModel?.success && parsedModel.data ? { model: parsedModel.data } : {}),
        }
      })
    return { workspaces, channels: [...chanById.values()], roles: roles.length ? roles : DEFAULT_ROLES }
  }

  let storeMutationChain: Promise<unknown> = Promise.resolve()
  const withStoreLock = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const next = storeMutationChain.catch(() => undefined).then(() => fn())
    storeMutationChain = next.catch(() => undefined)
    return next
  }

  /**
   * Writes the store in one step: the file is replaced only after the whole document is on disk. Archiving commits by writing
   * this file, so a crash mid-write must not leave a half-written store behind.
   */
  const writeStore = (value: Store): void => {
    writeJsonAtomic(storeFile, normalize(value))
  }

  const readStore = (): Store => {
    if (!existsSync(storeFile)) {
      const initial = emptyStore()
      writeStore(initial)
      return initial
    }
    try {
      const value = JSON.parse(readFileSync(storeFile, 'utf8')) as Partial<Store>
      return normalize({
        workspaces: Array.isArray(value.workspaces) ? value.workspaces : [],
        channels: Array.isArray(value.channels) ? value.channels : [],
        roles: Array.isArray(value.roles) && value.roles.length ? value.roles : DEFAULT_ROLES,
      })
    } catch {
      return { workspaces: [], channels: [], roles: DEFAULT_ROLES }
    }
  }

  const resolveWorkspaceDir = (wsId: string): { id: string; name: string; dir: string } => {
    const value = readStore()
    const ws = value.workspaces.find(w => w.id === wsId) ?? value.workspaces[0]
    if (!ws?.dir) throw new Error('当前没有可用的工作区目录')
    return { id: ws.id, name: ws.name, dir: ws.dir }
  }

  /**
   * What a workspace's generation has to show for itself, read from the files and handed to archivePreview. Both the preflight
   * and the archive go through here, so what a person is shown before confirming is what gets injected.
   */
  const previewOf = (workspaceId: string, epoch: number): ArchivePreview => {
    const current = readStore()
    return archivePreview({ store: current, workspaceId, epoch, generations: readGenerations(current),
      sent: sentOf(dropDir), replies: repliesOf(dropDir), tickets: store.tickets.list() })
  }

  /**
   * The generation a message written now belongs to, resolved from the conversation value it names — which may be a channel
   * id, a channel name, or a workspace name, the three forms old data wrote.
   */
  const epochOf = (conversationId: string): number => readGenerations(readStore()).current.get(conversationId) ?? 1

  /**
   * Writes one reply the panel composes itself, with the generation it belongs to.
   */
  const appendReply = (line: Record<string, unknown>, conversationId: string, generations?: Map<string, number>): void => {
    const carried = line.epoch
    const settled = typeof carried === 'number' && Number.isInteger(carried) && carried >= 1
      ? carried
      : generations?.get(conversationId) ?? epochOf(conversationId)
    mkdirSync(dropDir, { recursive: true })
    appendFileSync(join(dropDir, 'outbox.jsonl'), `${JSON.stringify({ ...line, epoch: settled })}\n`)
  }

  const roleModelOf = (roleId?: string): { provider: string; model: string; reasoningEffort?: string } | undefined => {
    if (!roleId) return undefined
    const role = readStore().roles.find(r => r.id === roleId)
    return role?.model ? { ...role.model } : undefined
  }

  const workspaceIdOf = (channelId: string): string => readStore().channels.find(c => c.id === channelId)?.workspaceId ?? ''

  const contextReading = (): { usedTokens?: number; contextWindow?: number; ratio?: number; compactions?: number
    confidence?: string } | undefined => {
    const read = (orchestrator as { contextUsageSync?: () => unknown }).contextUsageSync
    if (!read) return undefined
    try {
      const report = read.call(orchestrator) as { usedTokens?: number; contextWindow?: number; ratio?: number
        compactions?: number; confidence?: string } | undefined
      return report ? { ...report.usedTokens !== undefined ? { usedTokens: report.usedTokens } : {},
        ...report.contextWindow !== undefined ? { contextWindow: report.contextWindow } : {},
        ...report.ratio !== undefined ? { ratio: report.ratio } : {},
        ...report.compactions !== undefined ? { compactions: report.compactions } : {},
        ...report.confidence !== undefined ? { confidence: report.confidence } : {} } : undefined
    } catch { return undefined }
  }

  const closingContext = async (): Promise<EpochRecord['context']> => {
    const read = (orchestrator as { contextUsage?: () => Promise<unknown> }).contextUsage
    if (!read) return undefined
    try {
      const report = await read.call(orchestrator) as { usedTokens?: number; contextWindow?: number; ratio?: number
        compactions?: number; confidence?: string; stored?: { sizeBytes?: number } } | undefined
      if (!report) return undefined
      return { ...report.usedTokens !== undefined ? { usedTokens: report.usedTokens } : {},
        ...report.contextWindow !== undefined ? { contextWindow: report.contextWindow } : {},
        ...report.ratio !== undefined ? { ratio: Number(report.ratio.toFixed(4)) } : {},
        ...report.compactions !== undefined ? { compactions: report.compactions } : {},
        ...report.stored?.sizeBytes !== undefined ? { sizeBytes: report.stored.sizeBytes } : {},
        ...report.confidence !== undefined ? { confidence: report.confidence } : {} }
    } catch { return undefined }
  }

  const dispatchIn = (request: InboxRequest, workspaceDir?: string): void => {
    if (orchestrator.archiving) throw new Error('正在归档并开启新一轮，请几秒后再试')
    const current = readStore()
    const ws = current.workspaces.find(w => w.id === workspaceIdOf(request.conversation))
    const epoch = Math.max(ws?.currentEpoch ?? 1, orchestrator.epoch ?? 1)
    // 角色的模型与目标工作区随请求一起走：Executor 读 Trigger 的 meta，彻底告别全局文件令牌竞态。
    const roleModel = roleModelOf((request as { role?: string }).role)
    const wsDir = workspaceDir !== undefined ? workspaceDir : (ws?.dir ?? '')
    dispatchTo(dropDir, {
      ...request,
      epoch,
      ...roleModel ? { roleModel } : {},
      ...wsDir ? { workspaceDir: wsDir } : {},
    } as InboxRequest)
    // Wake the Chat Source poll loop immediately so the message reaches the orchestrator in <50ms instead of waiting up to `pollSeconds`.
    notifyChatInboxWritten()
    onDispatchedInbox?.()
    lastStateSig = ''
    stateRev += 1
  }

  /** 只要自己工作树里的目录：票的报告里会提到别的仓库路径，
   *  照着那些路径去 merge 就等于跨工作区动手——P0 禁止。 */
  const candidateDirs = (ticket: Ticket): string[] => {
    const own = ticket.execution?.directory ?? ''
    const texts = [ticket.title, ...ticket.assignments.map(a => a.report?.summary ?? '')].join('\n')
    const normOwn = own ? normalizePathKey(own) : ''
    const normWorkRoot = normalizePathKey(join(stateDir, 'work')) + sep
    const normOwnPrefix = normOwn ? (normOwn.endsWith(sep) ? normOwn : normOwn + sep) : ''
    const inside = (path: string): boolean => {
      const n = normalizePathKey(path)
      return n === normOwn || n.startsWith(normWorkRoot) || (normOwnPrefix !== '' && n.startsWith(normOwnPrefix))
    }
    const posixHits = texts.match(/\/(?:[\w.-]+\/)*[\w.-]+/g) ?? []
    const winHits = texts.match(/[A-Za-z]:\\(?:[\w .-]+\\)*[\w .-]+/g) ?? []
    const mentioned = [...new Set([...posixHits, ...winHits])]
      .flatMap(path => existsSync(path) && statSync(path).isDirectory() ? [path] : [dirname(path)])
      .filter(path => path !== '/' && existsSync(path))
      .filter(inside)
    return [...new Set([own, ...mentioned].filter(Boolean))]
  }

  let dispatchChain: Promise<void> = Promise.resolve()
  const queueDispatch = (workspaceDir: string, _thread: string, run: () => void): void => {
    void workspaceDir
    const task = dispatchChain.then(() => {
      if (orchestrator.archiving) return
      run()
    })
    dispatchChain = task.then(() => undefined, () => undefined)
  }

  let fastChain: Promise<void> = Promise.resolve()
  const queueDispatchFast = (_thread: string, run: () => void): void => {
    const task = fastChain.then(() => {
      if (orchestrator.archiving) return
      run()
    })
    fastChain = task.then(() => undefined, () => undefined)
  }

  const ageText = (at: number): string => {
    const mins = Math.max(0, Math.round((Date.now() - at) / 60_000))
    if (mins < 2) return '刚刚'
    if (mins < 60) return `${mins} 分钟前`
    const hours = Math.round(mins / 60)
    if (hours < 24) return `${hours} 小时前`
    return `${Math.round(hours / 24)} 天前`
  }

  const postFreshness = (conversationId: string, thread: string, parts: { label: string; at: number; staleAfterHours?: number }[]): void => {
    const bits = parts.map(item => {
      const hours = (Date.now() - item.at) / 3_600_000
      const stale = hours > (item.staleAfterHours ?? 6) ? ' ⚠️过期' : ''
      return `${item.label} ${ageText(item.at)}${stale}`
    })
    const text = '⏱ 材料时间：' + bits.join(' ｜ ')
    try {
      appendReply({
        id: `fresh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        conversation: conversationId, thread, kind: 'reply', ticket: null, text, at: new Date().toISOString(),
      }, conversationId)
    } catch { /* 贴不上去不影响派活 */ }
  }

  const standingIntent = (): string => {
    const file = join(stateDir, 'concierge-intent.md')
    try {
      const text = readFileSync(file, 'utf8').trim()
      if (!text) return ''
      return `\n[用户的既定意图，不许推翻] ${text.slice(0, 800)}`
    } catch { return '' }
  }

  const registerBootstrap = (installPrepare: () => string): void => {
    const bootstrapMarkerFile = join(stateDir, '.concierge-chat-bootstrapped')
    ctx.effect(() => {
      let cancelled = false
      if (!dropDir || !orchestrator.settings?.block || !orchestrator.settings?.save) return () => {}
      void (async () => {
        try {
          await orchestrator.ready?.catch(() => {})
          if (cancelled) return
          const isDesktop = process.env.DSH_SUPERAGENT_DESKTOP === '1'
          const alreadyBootstrapped = existsSync(bootstrapMarkerFile)
          try {
            const chatBlock = orchestrator.settings!.block!('source:chat')
            const cur = (chatBlock.value ?? {}) as { enabled?: boolean; config?: { dropDir?: string; pollSeconds?: number } }
            const storedDir = cur.config?.dropDir ?? ''
            const needsInitialEnable = !alreadyBootstrapped && (!cur.enabled || !storedDir)
            const needsRelocationSync = Boolean(cur.enabled) && storedDir !== dropDir
              && (!storedDir || isDesktop || !existsSync(storedDir))
            if (needsInitialEnable || needsRelocationSync) {
              await orchestrator.settings!.save!('source:chat', {
                enabled: true,
                config: { dropDir, pollSeconds: cur.config?.pollSeconds ?? 2 },
              }, chatBlock.revision, 'panel')
            }
            if (!alreadyBootstrapped) {
              try { mkdirSync(stateDir, { recursive: true }); writeFileSync(bootstrapMarkerFile, new Date().toISOString() + '\n') } catch {}
            }
          } catch { /* source:chat may not be mounted in minimal test contexts */ }
          if (isDesktop) {
            try {
              const execBlock = orchestrator.settings!.block!('executor')
              const execVal = (execBlock.value ?? {}) as { prepare?: string; [k: string]: unknown }
              const prep = String(execVal.prepare ?? '').trim()
              if (prep && /concierge-bin[\\/]prepare\.(?:mjs|sh)/i.test(prep)) {
                const script = installPrepare()
                const expected = process.platform === 'win32' ? `"${process.execPath}" "${script}"` : `sh ${script}`
                if (prep !== expected) {
                  await orchestrator.settings!.save!('executor', { ...execVal, prepare: expected }, execBlock.revision, 'panel')
                }
              }
            } catch { /* non-fatal */ }
          }
          if (cancelled || !sender) return
          try {
            const polBlock = orchestrator.settings!.block!('policy')
            const pol = (polBlock.value ?? {}) as { sources?: Record<string, { allowed?: { id: string; name?: string }[]; [k: string]: unknown }>; [k: string]: unknown }
            const chatPol = pol.sources?.chat
            const allowed = Array.isArray(chatPol?.allowed) ? chatPol.allowed : []
            if (!allowed.some(item => item?.id === sender)) {
              const nextSources = {
                ...(pol.sources ?? {}),
                chat: { ...(chatPol ?? {}), allowed: [...allowed, { id: sender }] },
              }
              await orchestrator.settings!.save!('policy', { ...pol, sources: nextSources }, polBlock.revision, 'panel')
            }
          } catch { /* ignore if policy schema differs in tests */ }
        } catch { /* non-fatal bootstrap */ }
      })()
      return () => { cancelled = true }
    }, 'concierge: bootstrap chat source')
  }

  return {
    ctx,
    config,
    dropDir,
    conversation,
    sender,
    orchestrator,
    store,
    stateDir,
    storeFile,
    prefsFile,
    memoryKb,
    getStateRev,
    setStateRev,
    bumpStateRev,
    getLastStateSig,
    setLastStateSig,
    setOnDispatchedInbox,
    writeTextAtomic,
    writeJsonAtomic,
    readUiPrefs,
    writeUiPrefs,
    commandExists,
    hasGit,
    gitIn,
    isRepo,
    baseOf,
    changedFiles,
    defaultWorkspaceDir,
    normalizePathKey,
    emptyStore,
    normalize,
    withStoreLock,
    writeStore,
    readStore,
    resolveWorkspaceDir,
    previewOf,
    epochOf,
    appendReply,
    roleModelOf,
    workspaceIdOf,
    contextReading,
    closingContext,
    dispatchIn,
    candidateDirs,
    queueDispatch,
    queueDispatchFast,
    ageText,
    postFreshness,
    standingIntent,
    registerBootstrap,
  }
}

export type PanelContext = ReturnType<typeof createPanelContext>
