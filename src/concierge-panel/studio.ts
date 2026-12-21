/** Office document and slide studio routes scoped strictly inside the active workspace. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Request as InboxRequest } from '../concierge-lines.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import type { Workspace } from './types.ts'

export function registerStudio(panel: PanelContext) {
  const {
    ctx, sender, store, stateDir, bumpStateRev, writeTextAtomic, readStore, normalizePathKey,
    queueDispatchFast, dispatchIn,
  } = panel

  // ── 办公文档 / PPT 实时协作工作室（严格限定在当前工作区目录内，支持新建/读写/AI 派改与实时刷新）──
  const STUDIO_EXTS = new Set(['.md', '.markdown', '.txt', '.html'])
  const STUDIO_SKIP = new Set(['node_modules', '.git', 'lib', 'dist', '.dsh', '.next', 'target', '__pycache__'])
  const resolveStudioFile = (wsIdParam: string, relParam: string): { ws: Workspace; root: string; full: string; rel: string } => {
    const value = readStore()
    const targetWs = value.workspaces.find(w => w.id === wsIdParam) ?? value.workspaces[0]
    if (!targetWs?.dir) throw new Error('未找到可用工作区')
    const root = resolve(targetWs.dir)
    const rawRel = String(relParam ?? '').trim().replace(/\\/g, '/')
    if (!rawRel || rawRel.startsWith('/') || /^[a-zA-Z]:/.test(rawRel) || rawRel.includes('\0')) {
      throw new Error('文件路径不合法')
    }
    const segs = rawRel.split('/').filter(Boolean)
    if (!segs.length || segs.some(seg => seg === '..' || seg === '.')) {
      throw new Error('文件路径不合法')
    }
    const full = resolve(root, segs.join('/'))
    const normRoot = normalizePathKey(root)
    const normFull = normalizePathKey(full)
    const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
    if (normFull === normRoot || !normFull.startsWith(rootPrefix)) throw new Error('禁止访问工作区之外的文件')
    // Enforce symlink jail via `realpathSync` on existing file (or nearest existing ancestor for create).
    if (existsSync(root)) {
      const realRoot = normalizePathKey(realpathSync(root))
      const realRootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
      let checkTarget = full
      while (!existsSync(checkTarget)) {
        const parent = dirname(checkTarget)
        if (parent === checkTarget) break
        checkTarget = parent
      }
      if (existsSync(checkTarget)) {
        const realCheck = normalizePathKey(realpathSync(checkTarget))
        if (realCheck !== realRoot && !realCheck.startsWith(realRootPrefix)) {
          throw new Error('禁止通过符号链接访问工作区之外的文件')
        }
      }
    }
    return { ws: targetWs, root, full, rel: relative(root, full).replace(/\\/g, '/') }
  }
  const studioKindOf = (rel: string): 'deck' | 'html' | 'doc' => {
    const low = rel.toLowerCase()
    if (low.endsWith('.deck.md') || low.endsWith('.slides.md') || low.includes('/slides/') || low.includes('ppt')) return 'deck'
    if (low.endsWith('.html')) return 'html'
    return 'doc'
  }
  const listStudioFiles = (rootDir: string): { rel: string; name: string; kind: 'deck' | 'html' | 'doc'; mtimeMs: number; size: number }[] => {
    const root = resolve(rootDir)
    const out: { rel: string; name: string; kind: 'deck' | 'html' | 'doc'; mtimeMs: number; size: number }[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 3 || out.length >= 120) return
      let entries: string[]
      try { entries = readdirSync(dir) } catch { return }
      for (const name of entries) {
        if (out.length >= 120) break
        if (name.startsWith('.') || STUDIO_SKIP.has(name)) continue
        const full = join(dir, name)
        try {
          const st = lstatSync(full)
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) { walk(full, depth + 1); continue }
          const dotIdx = name.lastIndexOf('.')
          const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : ''
          if (!STUDIO_EXTS.has(ext) || st.size > 512 * 1024) continue
          const rel = relative(root, full).replace(/\\/g, '/')
          out.push({ rel, name, kind: studioKindOf(rel), mtimeMs: st.mtimeMs, size: st.size })
        } catch { /* skip unreadable */ }
      }
    }
    if (existsSync(root)) walk(root, 0)
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/studio/files',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const u = new URL(req.url ?? '/concierge/studio/files', 'http://localhost')
        const wsParam = u.searchParams.get('workspaceId') ?? ''
        const value = readStore()
        const targetWs = value.workspaces.find(w => w.id === wsParam) ?? value.workspaces[0]
        if (!targetWs?.dir) { json(res, { root: '', files: [] }); return }
        json(res, { workspaceId: targetWs.id, root: targetWs.dir, files: listStudioFiles(targetWs.dir) })
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: studio files')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/studio/file',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        try {
          const u = new URL(req.url ?? '/concierge/studio/file', 'http://localhost')
          const wsParam = u.searchParams.get('workspaceId') ?? ''
          const ticketParam = (u.searchParams.get('ticket') ?? '').trim()
          const rawPath = (u.searchParams.get('path') ?? '').trim()
          if (rawPath.includes('\0')) throw new Error('文件路径不合法')
          let full = ''
          let rel = ''
          let resolvedTicketId = ''
          // Support workspace-relative paths, ticket worktree paths, and allowlisted absolute paths for 1-click doc preview.
          if (isAbsolute(rawPath) || ticketParam) {
            const storeVal = readStore()
            const tk = ticketParam ? store.tickets.list().find(item => item.id === ticketParam) : undefined
            const targetWs = storeVal.workspaces.find(w => w.id === wsParam) ?? storeVal.workspaces[0]
            const candidates: { root: string; full: string; ticketId?: string }[] = []
            if (isAbsolute(rawPath)) {
              const allowedRoots = [
                ...storeVal.workspaces.map(w => w.dir).filter(Boolean),
                ...store.tickets.list().map(t => t.execution?.directory ?? '').filter(Boolean),
                join(stateDir, 'work'),
              ]
              for (const r of allowedRoots) candidates.push({ root: r, full: rawPath })
            } else {
              const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
              const segs = cleaned.split('/').filter(Boolean)
              if (!segs.length || segs.some(seg => seg === '..' || seg === '.') || cleaned.includes('\0')) {
                throw new Error('文件路径不合法')
              }
              if (tk?.execution?.directory) candidates.push({ root: tk.execution.directory, full: resolve(tk.execution.directory, segs.join('/')), ticketId: tk.id })
              if (targetWs?.dir) candidates.push({ root: targetWs.dir, full: resolve(targetWs.dir, segs.join('/')) })
            }
            let matched: { full: string; rel: string; ticketId?: string } | null = null
            for (const cand of candidates) {
              if (!existsSync(cand.root) || !existsSync(cand.full)) continue
              const realRoot = realpathSync(cand.root)
              const realFull = realpathSync(cand.full)
              const nr = normalizePathKey(realRoot)
              const nf = normalizePathKey(realFull)
              const prefix = nr.endsWith(sep) ? nr : `${nr}${sep}`
              if (nf !== nr && nf.startsWith(prefix)) {
                matched = { full: realFull, rel: relative(realRoot, realFull).replace(/\\/g, '/'), ...(cand.ticketId ? { ticketId: cand.ticketId } : {}) }
                break
              }
            }
            if (!matched) {
              // If relative without absolute match, fall back to standard workspace validation so invalid paths still return 400/404 cleanly.
              if (!isAbsolute(rawPath)) {
                const std = resolveStudioFile(wsParam, rawPath)
                full = std.full; rel = std.rel
              } else {
                res.writeHead(existsSync(rawPath) ? 403 : 404, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
                res.end(JSON.stringify({ error: existsSync(rawPath) ? '安全拦截：禁止预览工作区之外的文件' : '文件不存在' }))
                return
              }
            } else {
              full = matched.full; rel = matched.rel; resolvedTicketId = matched.ticketId ?? ''
            }
          } else {
            const std = resolveStudioFile(wsParam, rawPath)
            full = std.full; rel = std.rel
          }
          if (!existsSync(full)) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify({ error: '文件不存在' })); return }
          const st = statSync(full)
          if (st.isDirectory()) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify({ error: '目标是目录，请点击「打开目录」查看' })); return }
          const clientMtime = Number(u.searchParams.get('mtime') ?? '')
          if (Number.isFinite(clientMtime) && clientMtime > 0 && Math.abs(st.mtimeMs - clientMtime) < 1) {
            res.writeHead(204, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          if (st.size > 512 * 1024) { res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify({ error: '文件超过 512KB，暂不支持在线预览，请使用「系统打开」' })); return }
          const content = readFileSync(full, 'utf8')
          json(res, { path: rel, fullPath: full, ...(resolvedTicketId ? { ticketId: resolvedTicketId } : {}), kind: studioKindOf(rel), mtimeMs: st.mtimeMs, size: st.size, content })
        } catch (error) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          action?: unknown; workspaceId?: unknown; path?: unknown; content?: unknown; kind?: unknown
        }
        const action = String(body.action ?? 'save')
        const rawPath = String(body.path ?? '').trim()
        const kind = body.kind === 'deck' ? 'deck' : 'doc'
        const normalizedPath = action === 'create'
          ? (kind === 'deck'
            ? (rawPath.toLowerCase().endsWith('.md') ? rawPath : `${rawPath}.deck.md`)
            : (rawPath.includes('.') ? rawPath : `${rawPath}.md`))
          : rawPath
        const { full, rel } = resolveStudioFile(String(body.workspaceId ?? ''), normalizedPath)
        const dotIdx = rel.lastIndexOf('.')
        const ext = dotIdx >= 0 ? rel.slice(dotIdx).toLowerCase() : ''
        if (!STUDIO_EXTS.has(ext)) throw new Error('仅支持 .md / .deck.md / .txt / .html 文档')
        const content = typeof body.content === 'string'
          ? body.content
          : (kind === 'deck'
            ? `# ${basename(rel).replace(/(\.deck)?\.md$/i, '')}\n\n副标题：在这里写汇报主题与日期\n\n<!-- note: 封面页演讲备注 -->\n\n---\n\n## 背景与目标\n\n- 当前面临的核心痛点与机会\n- 本次方案希望达成的可量化目标\n- 关键时间节点与交付物\n\n---\n\n## 核心方案设计\n\n| 维度 | 现状 | 升级方案 |\n| --- | --- | --- |\n| 效率 | 手动分散处理 | 自动化统一编排 |\n| 质量 | 依赖人工复核 | 回归门禁自动校验 |\n| 体验 | 多入口割裂 | 一体化桌面工作台 |\n\n---\n\n## 下一步行动计划\n\n1. 本周完成核心功能联调与灰度验收\n2. 下周上线生产并收集使用反馈\n3. 持续迭代自动化与报表能力\n`
            : `# ${basename(rel).replace(/\.md$/i, '')}\n\n> 创建于 ${new Date().toISOString().slice(0, 10)}\n\n## 概述\n\n在这里输入文档正文，或者直接在左侧告诉 AI 帮你扩写、润色、整理表格。\n`)
        if (action === 'create' && existsSync(full)) throw new Error('同名文件已存在：' + rel)
        writeTextAtomic(full, content)
        const st = statSync(full)
        return { ok: true, path: rel, kind: studioKindOf(rel), mtimeMs: st.mtimeMs, size: st.size, content }
      }, 768 * 1024)
    },
  }), 'concierge: studio file')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/studio/ask',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          workspaceId?: unknown; channelId?: unknown; path?: unknown; instruction?: unknown; kind?: unknown
        }
        const instruction = String(body.instruction ?? '').trim()
        if (!instruction) throw new Error('请输入修改要求')
        const { ws, full, rel } = resolveStudioFile(String(body.workspaceId ?? ''), String(body.path ?? ''))
        if (!existsSync(full)) throw new Error('目标文件不存在：' + rel)
        const value = readStore()
        const channel = value.channels.find(c => c.id === String(body.channelId ?? ''))
          ?? value.channels.find(c => c.workspaceId === ws.id && c.kind === 'group')
          ?? value.channels[0]
        if (!channel) throw new Error('没有可用的工作群频道')
        const isDeck = body.kind === 'deck' || studioKindOf(rel) === 'deck'
        const id = `studio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const thread = `studio-${id.slice(-6)}`
        const formatRule = isDeck
          ? '这是一个 PPT 演示稿（Markdown 幻灯片），每页用单独一行的 `---` 分隔；第 1 页是封面（`# 标题` + 副标题），后续每页用 `## 页面标题` + 精炼要点/表格/对比，演讲备注用 `<!-- note: ... -->`。请直接修改并保存该文件，右侧实时预览会自动刷新。'
          : '这是一个办公 Markdown 文档，请保持结构清晰、排版专业，直接修改并保存该文件，右侧实时预览会自动刷新。'
        const text = `[工作区 ${ws.name} · ${ws.dir}][文档/PPT 实时协作]\n目标文件：${full}（相对路径：${rel}）\n${formatRule}\n\n请按以下要求直接修改该文件并保存（不要新建无关副本，改完简短说明改了什么）：\n${instruction}`
        const request = {
          id, conversation: channel.id, thread, from: sender, text,
          display: `${isDeck ? '📊 修改 PPT' : '📄 修改文档'} · ${rel}：${instruction.slice(0, 60)}`,
          at: new Date().toISOString(),
        } as InboxRequest
        queueDispatchFast(thread, () => dispatchIn(request))
        bumpStateRev()
        return { ok: true, id, thread, channelId: channel.id, path: rel }
      })
    },
  }), 'concierge: studio ask')
}

