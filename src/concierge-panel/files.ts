/** Workspace directory browser, native folder picker, safe native opener, and image attachment routes. */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { scrubSecrets } from '../concierge-context.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { nativeOpenSpec } from './pure.ts'

export function registerFiles(panel: PanelContext) {
  const {
    ctx, store, stateDir, readStore, normalizePathKey, writeTextAtomic,
  } = panel

  // ── 目录浏览（仿 DSH 的 directoryPicker/list）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/browse',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const wanted = url.searchParams.get('path') ?? ''
      if (wanted.includes('\0')) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: '路径包含非法字符' }))
        return
      }
      const showHidden = url.searchParams.get('hidden') === '1'
      const target = wanted && isAbsolute(wanted) ? wanted : homedir()
      try {
        const unreadable = (error: unknown): boolean => ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '')
        let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[]
        try { entries = readdirSync(target, { withFileTypes: true }) } catch (error) {
          // A folder that does not exist yet is a normal starting point of "pick a folder": show it empty, so the person can
          // step up to a parent or create one, instead of a dialog that cannot be recovered from.
          if (!unreadable(error)) throw error
          entries = []
        }
        const listing = entries
          .flatMap(entry => {
            const hidden = entry.name.startsWith('.')
            if (hidden && !showHidden) return []
            const full = join(target, entry.name)
            let isDir = entry.isDirectory()
            if (!isDir && entry.isSymbolicLink()) {
              try { isDir = statSync(full).isDirectory() } catch { isDir = false }
            }
            if (!isDir) return []
            return [{ name: entry.name, path: full, hidden }]
          })
          .sort((left, right) => left.name.localeCompare(right.name))
        // Breadcrumbs: every ancestor up to the filesystem root is a jump target.
        const crumbs: { name: string; path: string }[] = []
        let cursor = resolve(target)
        while (true) {
          const parent = dirname(cursor)
          crumbs.unshift({ name: parent === cursor ? cursor : basename(cursor), path: cursor })
          if (parent === cursor) break
          cursor = parent
        }
        const truncated = listing.length > 800
        const drives: string[] = []
        if (process.platform === 'win32') {
          for (let c = 65; c <= 90; c++) {
            const root = `${String.fromCharCode(c)}:\\`
            try { if (existsSync(root)) drives.push(root) } catch { /* ignore */ }
          }
        }
        json(res, {
          path: resolve(target), home: homedir(),
          parent: dirname(resolve(target)),
          drives,
          crumbs, entries: truncated ? listing.slice(0, 800) : listing, truncated,
        })
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: `无法读取目录：${error instanceof Error ? error.message : String(error)}` }))
      }
    },
  }), 'concierge: browse')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/mkdir',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, body => {
        const { parent, name } = (body ?? {}) as { parent?: unknown; name?: unknown }
        if (typeof parent !== 'string' || !isAbsolute(parent) || parent.includes('\0')) throw new Error('父目录必须是绝对路径')
        if (typeof name !== 'string' || !name.trim()) throw new Error('请填写文件夹名')
        const clean = name.trim()
        if (clean === '.' || clean === '..' || /[/\\<>:"|?*\x00-\x1f]/.test(clean)) throw new Error('文件夹名包含非法字符或路径分隔符')
        const target = join(parent, clean)
        if (existsSync(target)) throw new Error('同名文件夹已存在')
        mkdirSync(target)
        return { created: target }
      })
    },
  }), 'concierge: mkdir')

  // ── 系统原生文件夹选择器（复用 DSH ctx.directoryPicker：本机桌面自动走 Win32 IFileOpenDialog / macOS NSOpenPanel / Linux zenity）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/directory-picker',
    handler: async (req, res) => {
      const readCap = (): { kind: 'native' | 'browse' | 'none'; pick?: (signal: AbortSignal) => Promise<string | null> } => {
        const picker = (ctx as unknown as { get?: (k: string) => unknown }).get?.('directoryPicker') as {
          capability?: () => { kind?: string; pick?: (signal: AbortSignal) => Promise<string | null> }
        } | undefined
        const cap = picker?.capability?.()
        if (cap?.kind === 'native' && typeof cap.pick === 'function') return { kind: 'native', pick: cap.pick }
        if (cap?.kind === 'browse') return { kind: 'browse' }
        return { kind: 'none' }
      }
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        const cap = readCap()
        json(res, { available: cap.kind === 'native', kind: cap.kind })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { dryRun?: unknown }
        const cap = readCap()
        if (body.dryRun === true) {
          return { ok: true, dryRun: true, available: cap.kind === 'native', kind: cap.kind }
        }
        if (cap.kind !== 'native' || !cap.pick) {
          throw new Error('当前运行环境不支持系统原生文件夹选择器，请使用内置目录浏览器')
        }
        const ac = new AbortController()
        const onClose = () => { if (!res.writableEnded) ac.abort(new Error('client closed')) }
        req.once('close', onClose)
        try {
          const picked = await cap.pick(ac.signal)
          return { ok: true, kind: 'native', path: picked ?? null, cancelled: picked == null }
        } finally {
          req.off('close', onClose)
        }
      })
    },
  }), 'concierge: directory-picker')

  // ── 安全打开本地目录或工单交付物（严格白名单：仅限已登记工作区、工单目录与附件目录）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/open',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          path?: unknown; ticket?: unknown; workspaceId?: unknown; reveal?: unknown; dryRun?: unknown
        }
        const rawPath = String(body.path ?? '').trim()
        const ticketId = String(body.ticket ?? '').trim()
        const wsParam = String(body.workspaceId ?? '').trim()
        const reveal = body.reveal === true
        const storeVal = readStore()
        const tk = ticketId ? store.tickets.list().find(item => item.id === ticketId) : undefined
        const targetWs = wsParam
          ? storeVal.workspaces.find(w => w.id === wsParam)
          : storeVal.workspaces[0]

        let target = ''
        if (!rawPath && ticketId) {
          if (!tk) throw new Error('任务不存在')
          target = tk.execution?.directory ?? ''
        } else if (rawPath && isAbsolute(rawPath)) {
          target = rawPath
        } else if (rawPath) {
          // Resolve relative file path (e.g. `docs/report.md`) safely against ticket directory or workspace root.
          const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
          const segs = cleaned.split('/').filter(Boolean)
          if (!segs.length || segs.some(seg => seg === '..' || seg === '.') || cleaned.includes('\0')) {
            throw new Error('请提供合法的绝对路径或工作区相对路径')
          }
          const roots = [
            ...(tk?.execution?.directory ? [tk.execution.directory] : []),
            ...(targetWs?.dir ? [targetWs.dir] : []),
            ...storeVal.workspaces.map(w => w.dir).filter(Boolean),
          ]
          for (const r of roots) {
            const cand = resolve(r, segs.join('/'))
            if (existsSync(cand)) { target = cand; break }
          }
          if (!target && roots[0]) target = resolve(roots[0], segs.join('/'))
        }
        if (!target || !isAbsolute(target)) throw new Error('请提供绝对路径、工作区相对路径或有效的任务 ID')
        if (!existsSync(target)) throw new Error('目标路径不存在：' + target)
        const canonical = realpathSync(target)
        const dataDirRoot = process.env.DSH_SUPERAGENT_DATA_DIR?.trim() || stateDir
        const allowedRoots = [
          ...storeVal.workspaces.map(w => w.dir).filter(Boolean),
          ...store.tickets.list().map(t => t.execution?.directory ?? '').filter(Boolean),
          join(stateDir, 'work'),
          ATTACH_DIR,
          join(dataDirRoot, 'backups'),
          join(dataDirRoot, 'logs'),
        ]
          .filter(root => existsSync(root))
          .map(root => { try { return realpathSync(root) } catch { return resolve(root) } })
        const allowedExactDirs = [dataDirRoot, stateDir]
          .filter(root => existsSync(root))
          .map(root => { try { return realpathSync(root) } catch { return resolve(root) } })

        const isInside = (child: string, root: string): boolean => {
          const c = process.platform === 'win32' ? child.toLowerCase() : child
          const r = process.platform === 'win32' ? root.toLowerCase() : root
          return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep)
        }
        const isDir = statSync(canonical).isDirectory()
        const isExactAllowedDir = isDir && allowedExactDirs.some(d => (process.platform === 'win32' ? canonical.toLowerCase() === d.toLowerCase() : canonical === d))
        if (!isExactAllowedDir && !allowedRoots.some(root => isInside(canonical, root))) {
          throw new Error('安全拦截：仅允许打开已登记的工作区、数据目录、备份/日志目录或附件目录')
        }
        const opener = nativeOpenSpec(canonical, { reveal, isDir })
        if (body.dryRun === true) {
          return { ok: true, dryRun: true, path: canonical, isDir, reveal: Boolean(reveal && !isDir), opener: opener.cmd, args: opener.args, windowsHide: opener.windowsHide }
        }
        // Use visible GUI startup on Windows (`windowsHide: false`) and verify the shell handoff instead of silently ignoring failures.
        // Explorer exits with code 1 after handing the target to the running desktop shell, so exit 0 or 1 both mean success on Windows.
        if (process.platform === 'linux') {
          await new Promise<void>((resolveOpen, rejectOpen) => {
            const child = spawn(opener.cmd, opener.args, { detached: true, stdio: 'ignore' })
            let settled = false
            const done = (err?: Error) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              if (err) rejectOpen(err)
              else { child.unref(); resolveOpen() }
            }
            const timer = setTimeout(() => done(), 250)
            child.once('error', err => done(new Error(`系统打开失败（${opener.cmd}）：${err.message}`)))
            child.once('exit', code => {
              if (code && code !== 0) done(new Error(`系统打开失败（${opener.cmd} 退出码 ${code}）`))
              else done()
            })
          })
        } else {
          await new Promise<void>((resolveOpen, rejectOpen) => {
            execFile(opener.cmd, opener.args, { windowsHide: opener.windowsHide, timeout: 8000 }, error => {
              if (!error) { resolveOpen(); return }
              const code = (error as { code?: unknown }).code
              if (process.platform === 'win32' && opener.cmd === 'explorer.exe' && code === 1) {
                resolveOpen()
                return
              }
              rejectOpen(new Error(`系统打开失败（${opener.cmd}）：${error.message}`))
            })
          })
        }
        return { ok: true, opened: canonical, isDir, reveal: Boolean(reveal && !isDir), opener: opener.cmd }
      })
    },
  }), 'concierge: open')

  // ── 聊天截图与文件附件上传（本地安全落盘，供模型 read_image / 文本读取，历史消息可回看原图）──
  const ATTACH_DIR = join(stateDir, 'concierge-attachments')
  const IMAGE_MIME_EXT: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }
  const EXT_MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    txt: 'text/plain; charset=utf-8',
  }
  const resolveAttachmentPath = (id: string): { path: string; ext: string; mime: string } | null => {
    if (!/^[a-z0-9-]+$/i.test(id)) return null
    for (const ext of Object.keys(EXT_MIME)) {
      const candidate = join(ATTACH_DIR, `${id}.${ext}`)
      if (existsSync(candidate)) return { path: candidate, ext, mime: EXT_MIME[ext]! }
    }
    return null
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/upload',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          name?: unknown; mimeType?: unknown; dataBase64?: unknown
        }
        const name = String(body.name ?? 'attachment').trim().replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120) || 'attachment'
        const mimeType = String(body.mimeType ?? '').trim().toLowerCase()
        const rawB64 = String(body.dataBase64 ?? '').trim().replace(/^data:[^;]+;base64,/, '')
        if (!rawB64) throw new Error('附件内容为空')
        const buf = Buffer.from(rawB64, 'base64')
        if (!buf.length) throw new Error('附件解码失败')
        mkdirSync(ATTACH_DIR, { recursive: true })
        const id = `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const imgExt = IMAGE_MIME_EXT[mimeType]
        if (imgExt) {
          if (buf.length > 8 * 1024 * 1024) throw new Error('单张图片不能超过 8 MB')
          const outPath = join(ATTACH_DIR, `${id}.${imgExt}`)
          writeFileSync(outPath, buf)
          return {
            ok: true,
            attachment: {
              id, kind: 'image', name, mimeType: EXT_MIME[imgExt]!, size: buf.length,
              url: `/concierge/attachment?id=${id}`,
            },
          }
        }
        // Text/code/log file fallback
        if (buf.length > 256 * 1024) throw new Error('文本附件不能超过 256 KB')
        const text = buf.toString('utf8')
        const scrubbed = scrubSecrets(text)
        const outPath = join(ATTACH_DIR, `${id}.txt`)
        writeTextAtomic(outPath, scrubbed.text)
        return {
          ok: true,
          attachment: {
            id, kind: 'text', name, mimeType: 'text/plain', size: Buffer.byteLength(scrubbed.text, 'utf8'),
            url: `/concierge/attachment?id=${id}`,
            redactedCount: scrubbed.redactedCount,
          },
        }
      }, 12 * 1024 * 1024)
    },
  }), 'concierge: upload')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/attachment',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      const u = new URL(req.url ?? '/concierge/attachment', 'http://localhost')
      const id = (u.searchParams.get('id') ?? '').trim()
      const hit = resolveAttachmentPath(id)
      if (!hit) { res.writeHead(404); res.end(); return }
      try {
        const data = readFileSync(hit.path)
        res.writeHead(200, {
          'content-type': hit.mime,
          'cache-control': 'private, max-age=86400',
          'x-content-type-options': 'nosniff',
        })
        res.end(data)
      } catch {
        res.writeHead(404); res.end()
      }
    },
  }), 'concierge: attachment')

  return { resolveAttachmentPath }
}
