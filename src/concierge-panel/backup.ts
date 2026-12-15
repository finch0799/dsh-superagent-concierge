/** Data location transparency, automatic rolling local backups (excluding secrets), and full export/restore routes. */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryCategory, SavedItemSourceKind } from '../concierge-memory.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { safeColor } from './pure.ts'
import type { Channel, Role, Store, Workspace } from './types.ts'

const AUTO_BACKUP_INTERVAL_MS = 6 * 3_600_000
const MAX_AUTO_BACKUPS = 7
const MAX_OTHER_BACKUPS = 10

const SAFE_SNAPSHOT_FILES = [
  'concierge-store.json',
  'concierge-prefs.json',
  'concierge-intent.md',
  'concierge-schedule.json',
  'concierge-feeds.json',
] as const

const ALLOWED_RESTORE_PREFS = new Set([
  'skin', 'themePref', 'font', 'fontSize', 'align', 'width', 'sideW', 'uiMode', 'closeAction',
])

function formatStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function dirSize(dir: string): { sizeBytes: number; files: string[] } {
  let sizeBytes = 0
  const files: string[] = []
  try {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      try {
        const st = lstatSync(full)
        if (st.isFile()) {
          sizeBytes += st.size
          files.push(name)
        }
      } catch { /* ignore unreadable */ }
    }
  } catch { /* ignore */ }
  return { sizeBytes, files: files.sort() }
}

/** Snapshot metadata returned to the Settings → Data & Maintenance UI. */
export interface BackupSnapshotInfo {
  name: string
  kind: 'auto' | 'pre-restore' | 'manual'
  createdAt: string
  sizeBytes: number
  files: string[]
}

export function registerBackup(panel: PanelContext) {
  const {
    ctx, stateDir, memoryKb, bumpStateRev,
    writeTextAtomic, readUiPrefs, writeUiPrefs, readStore, writeStore, withStoreLock, normalizePathKey,
  } = panel

  const dataDir = (): string => process.env.DSH_SUPERAGENT_DATA_DIR?.trim() || stateDir
  const backupsDir = (): string => join(dataDir(), 'backups')

  const listBackups = (): BackupSnapshotInfo[] => {
    const root = backupsDir()
    if (!existsSync(root)) return []
    const out: BackupSnapshotInfo[] = []
    try {
      for (const name of readdirSync(root)) {
        const full = join(root, name)
        let st: ReturnType<typeof statSync>
        try { st = statSync(full) } catch { continue }
        if (!st.isDirectory()) continue
        const kind: BackupSnapshotInfo['kind'] = name.startsWith('auto-')
          ? 'auto'
          : name.startsWith('pre-restore-')
            ? 'pre-restore'
            : 'manual'
        const { sizeBytes, files } = dirSize(full)
        out.push({
          name,
          kind,
          createdAt: st.mtime.toISOString(),
          sizeBytes,
          files,
        })
      }
    } catch { /* ignore */ }
    return out.sort((a, b) => b.name.localeCompare(a.name))
  }

  const pruneBackups = (prefix: string, maxKeep: number): void => {
    const root = backupsDir()
    if (!existsSync(root)) return
    try {
      const matching = readdirSync(root)
        .filter(name => name.startsWith(prefix))
        .sort((a, b) => b.localeCompare(a))
      for (const old of matching.slice(maxKeep)) {
        try { rmSync(join(root, old), { recursive: true, force: true }) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  /**
   * Creates a local rolling backup snapshot of core user data files and SQLite memory/KB DB.
   * Strictly NEVER copies `studio.env`, `.env`, or `.credentials.yaml`.
   */
  const createSnapshot = (kind: 'auto' | 'pre-restore' | 'manual', now = new Date()): BackupSnapshotInfo | null => {
    const root = backupsDir()
    const baseName = `${kind}-${formatStamp(now)}`
    let name = baseName
    let suffix = 1
    while (existsSync(join(root, name))) name = `${baseName}-${++suffix}`
    const target = join(root, name)
    const copied: string[] = []
    try {
      mkdirSync(target, { recursive: true })
      const dbSrc = join(stateDir, 'concierge-memory.sqlite')
      if (existsSync(dbSrc)) {
        const dbDest = join(target, 'concierge-memory.sqlite')
        try {
          memoryKb.backupTo(dbDest)
          if (existsSync(dbDest)) copied.push('concierge-memory.sqlite')
        } catch { /* ignore if db closed */ }
      }
      for (const rel of SAFE_SNAPSHOT_FILES) {
        const src = join(stateDir, rel)
        if (!existsSync(src)) continue
        try {
          copyFileSync(src, join(target, rel))
          copied.push(rel)
        } catch { /* ignore */ }
      }
      if (!copied.length) {
        rmSync(target, { recursive: true, force: true })
        return null
      }
      if (kind === 'auto') pruneBackups('auto-', MAX_AUTO_BACKUPS)
      else pruneBackups(`${kind}-`, MAX_OTHER_BACKUPS)
      const st = statSync(target)
      const { sizeBytes, files } = dirSize(target)
      return { name, kind, createdAt: st.mtime.toISOString(), sizeBytes, files }
    } catch {
      try { rmSync(target, { recursive: true, force: true }) } catch { /* ignore */ }
      return null
    }
  }

  const runStartupAutoBackup = (now = new Date()): BackupSnapshotInfo | null => {
    const hasCoreData = existsSync(join(stateDir, 'concierge-memory.sqlite'))
      || SAFE_SNAPSHOT_FILES.some(f => existsSync(join(stateDir, f)))
    if (!hasCoreData) return null
    const existingAuto = listBackups().filter(b => b.kind === 'auto')
    if (existingAuto.length > 0) {
      const latestMs = Date.parse(existingAuto[0]!.createdAt)
      if (Number.isFinite(latestMs) && (now.getTime() - latestMs) < AUTO_BACKUP_INTERVAL_MS) {
        return null
      }
    }
    return createSnapshot('auto', now)
  }

  // Trigger non-fatal rolling backup on plugin startup (skips if an auto backup already ran within 6 hours).
  try { runStartupAutoBackup() } catch { /* non-fatal */ }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/backup/info',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        json(res, {
          dataDir: dataDir(),
          stateDir,
          backupsDir: backupsDir(),
          desktopMode: process.env.DSH_SUPERAGENT_DESKTOP === '1',
          maxAutoBackups: MAX_AUTO_BACKUPS,
          backups: listBackups(),
        })
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: backup info')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/backup/snapshot',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, () => {
        const snapshot = createSnapshot('manual')
        return { ok: true, snapshot, backups: listBackups(), backupsDir: backupsDir() }
      })
    },
  }), 'concierge: backup snapshot')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/backup/export',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const dateTag = new Date().toISOString().slice(0, 10)
        const storeVal = readStore()
        const intentPath = join(stateDir, 'concierge-intent.md')
        const intent = existsSync(intentPath) ? readFileSync(intentPath, 'utf8') : ''
        const kbItems = memoryKb.listSavedItems({ limit: 2000 })
        const memories = memoryKb.list({ includeSuperseded: true, limit: 2000 })
        const prefsRaw = readUiPrefs()
        const safePrefs: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(prefsRaw)) {
          if (ALLOWED_RESTORE_PREFS.has(k)) safePrefs[k] = v
        }
        const payload = {
          version: 2,
          kind: 'superagent-full-backup',
          exportedAt: new Date().toISOString(),
          note: 'Superagent Studio 全量数据备份（含工作区/角色/知识库/长期记忆/全局规则/外观偏好；严格不包含任何 API Key 或 studio.env）',
          store: {
            workspaces: storeVal.workspaces.map(w => ({ id: w.id, name: w.name, dir: w.dir, currentEpoch: w.currentEpoch ?? 1 })),
            channels: storeVal.channels,
            roles: storeVal.roles,
          },
          kbItems,
          memories,
          intent,
          prefs: safePrefs,
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="superagent-full-backup-${dateTag}.json"`,
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify(payload, null, 2))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: backup export')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/backup/restore',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        if (!raw || typeof raw !== 'object') throw new Error('备份文件格式无效，请选择由 Superagent Studio 导出的 JSON 备份文件')
        const body = raw as {
          store?: unknown; kbItems?: unknown; memories?: unknown; intent?: unknown; prefs?: unknown; mode?: unknown
        }
        const hasAny = body.store !== undefined || Array.isArray(body.kbItems) || Array.isArray(body.memories)
          || typeof body.intent === 'string' || (body.prefs && typeof body.prefs === 'object')
        if (!hasAny) throw new Error('备份文件中未找到可恢复的数据字段（工作区、知识库、记忆或全局规则）')

        // Always take a pre-restore safety snapshot before changing anything!
        const preBackup = createSnapshot('pre-restore')

        const restored = {
          workspaces: 0,
          channels: 0,
          roles: 0,
          kbItems: 0,
          memories: 0,
          intent: false,
          prefs: false,
        }

        if (body.store && typeof body.store === 'object') {
          const incoming = body.store as Partial<Store>
          const replaceStore = body.mode === 'replace'
          await withStoreLock(() => {
            const cur = readStore()
            const wsByDir = new Map<string, Workspace>(replaceStore ? [] : cur.workspaces.map(w => [normalizePathKey(w.dir), w]))
            const wsIdRemap = new Map<string, string>()
            if (Array.isArray(incoming.workspaces)) {
              for (const w of incoming.workspaces.slice(0, 100)) {
                if (!w || typeof w.id !== 'string' || typeof w.dir !== 'string' || !w.dir.trim()) continue
                const key = normalizePathKey(w.dir)
                const existing = wsByDir.get(key)
                if (existing) {
                  wsIdRemap.set(w.id, existing.id)
                } else {
                  wsByDir.set(key, {
                    id: w.id,
                    name: String(w.name ?? w.dir),
                    dir: w.dir,
                    currentEpoch: typeof w.currentEpoch === 'number' && w.currentEpoch >= 1 ? w.currentEpoch : 1,
                  })
                  restored.workspaces++
                }
              }
            }
            const nextWorkspaces = [...wsByDir.values()]
            const validWsIds = new Set(nextWorkspaces.map(w => w.id))
            const chById = new Map<string, Channel>(replaceStore ? [] : cur.channels.map(c => [c.id, c]))
            if (Array.isArray(incoming.channels)) {
              for (const c of incoming.channels.slice(0, 200)) {
                if (!c || typeof c.id !== 'string' || typeof c.workspaceId !== 'string') continue
                const mappedWs = wsIdRemap.get(c.workspaceId) ?? c.workspaceId
                if (!validWsIds.has(mappedWs)) continue
                if (!chById.has(c.id)) {
                  chById.set(c.id, {
                    id: c.id,
                    workspaceId: mappedWs,
                    kind: c.kind === 'dm' ? 'dm' : 'group',
                    name: String(c.name ?? '未命名'),
                    roleIds: Array.isArray(c.roleIds) ? c.roleIds.filter(r => typeof r === 'string') : [],
                  })
                  restored.channels++
                }
              }
            }
            const roleById = new Map<string, Role>(replaceStore ? [] : cur.roles.map(r => [r.id, r]))
            if (Array.isArray(incoming.roles)) {
              for (const r of incoming.roles.slice(0, 100)) {
                if (!r || typeof r.id !== 'string' || typeof r.name !== 'string') continue
                const isNew = !roleById.has(r.id)
                roleById.set(r.id, {
                  id: r.id,
                  name: r.name,
                  prompt: String(r.prompt ?? ''),
                  color: safeColor(r.color),
                  ...(r.model ? { model: r.model } : {}),
                })
                if (isNew) restored.roles++
              }
            }
            writeStore({
              workspaces: nextWorkspaces.length ? nextWorkspaces : cur.workspaces,
              channels: [...chById.values()].length ? [...chById.values()] : cur.channels,
              roles: [...roleById.values()].length ? [...roleById.values()] : cur.roles,
            })
          })
        }

        if (Array.isArray(body.kbItems)) {
          const existingKb = new Set(
            memoryKb.listSavedItems({ limit: 2000 }).map(it => `${it.title.trim().toLowerCase()}\0${(it.content || it.summary).trim().slice(0, 200)}`),
          )
          for (const rawItem of body.kbItems.slice(0, 2000)) {
            if (!rawItem || typeof rawItem !== 'object') continue
            const it = rawItem as Record<string, unknown>
            const title = String(it.title ?? '').trim()
            const summary = String(it.summary ?? '').trim()
            const content = String(it.content ?? '').trim()
            if (!content && !summary) continue
            const sig = `${(title || (summary || content).slice(0, 60)).trim().toLowerCase()}\0${(content || summary).trim().slice(0, 200)}`
            if (existingKb.has(sig)) continue
            memoryKb.addSavedItem({
              title: title || undefined,
              summary,
              content: content || summary,
              rawContent: typeof it.rawContent === 'string' ? it.rawContent : '',
              tags: Array.isArray(it.tags) ? it.tags.map(t => String(t).trim()).filter(Boolean) : [],
              sourceKind: typeof it.sourceKind === 'string' ? it.sourceKind as SavedItemSourceKind : 'manual',
              sourceRef: typeof it.sourceRef === 'string' ? it.sourceRef : '',
              workspaceId: typeof it.workspaceId === 'string' ? it.workspaceId : '',
              workspaceName: typeof it.workspaceName === 'string' ? it.workspaceName : '',
              allowReference: it.allowReference === undefined ? true : Boolean(it.allowReference),
              organized: Boolean(it.organized),
              starred: Boolean(it.starred),
            })
            existingKb.add(sig)
            restored.kbItems++
          }
        }

        if (Array.isArray(body.memories)) {
          const existingMem = new Set(
            memoryKb.list({ includeSuperseded: true, limit: 2000 }).map(m => `${m.title.trim().toLowerCase()}\0${m.content.trim().slice(0, 200)}`),
          )
          for (const rawMem of body.memories.slice(0, 2000)) {
            if (!rawMem || typeof rawMem !== 'object') continue
            const m = rawMem as Record<string, unknown>
            const content = String(m.content ?? '').trim()
            if (!content) continue
            const title = String(m.title ?? '').trim()
            const sig = `${(title || content.slice(0, 48)).trim().toLowerCase()}\0${content.slice(0, 200)}`
            if (existingMem.has(sig)) continue
            memoryKb.add({
              workspaceId: typeof m.workspaceId === 'string' ? m.workspaceId : '',
              channelId: typeof m.channelId === 'string' ? m.channelId : '',
              category: (typeof m.category === 'string' ? m.category : 'fact') as MemoryCategory,
              title: title || undefined,
              content,
              tags: Array.isArray(m.tags) ? m.tags.map(t => String(t).trim()).filter(Boolean) : [],
              pinned: Boolean(m.pinned),
              importance: typeof m.importance === 'number' ? m.importance : 3,
              source: 'restore',
            })
            existingMem.add(sig)
            restored.memories++
          }
        }

        if (typeof body.intent === 'string' && body.intent.trim()) {
          writeTextAtomic(join(stateDir, 'concierge-intent.md'), body.intent.trim().slice(0, 4000) + '\n')
          restored.intent = true
        }

        if (body.prefs && typeof body.prefs === 'object') {
          const patch: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(body.prefs as Record<string, unknown>)) {
            if (ALLOWED_RESTORE_PREFS.has(k) && v !== undefined) patch[k] = v
          }
          if (Object.keys(patch).length > 0) {
            writeUiPrefs(patch)
            restored.prefs = true
          }
        }

        bumpStateRev()
        return { ok: true, preBackup, restored, backups: listBackups() }
      }, 8 * 1024 * 1024)
    },
  }), 'concierge: backup restore')

  return { dataDir, backupsDir, listBackups, createSnapshot, runStartupAutoBackup }
}
export type BackupApi = ReturnType<typeof registerBackup>
