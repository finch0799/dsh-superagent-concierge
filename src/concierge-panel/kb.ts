/** Memory, SQLite FTS5 knowledge base, AI organization, import/export, and workspace context packing routes. */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { estimateTokens, listContextFiles, packWorkspace, scrubSecrets } from '../concierge-context.ts'
import type { MemoryCategory, SavedItemSourceKind } from '../concierge-memory.ts'
import type { PanelContext } from './context.ts'
import type { EnvApi } from './env.ts'
import { guard, json, send } from './http.ts'
import type { RoundtablesApi } from './roundtables.ts'
import type { WorkLedgerEntry } from './types.ts'

export function registerKb(
  panel: PanelContext,
  deps: {
    env: EnvApi
    syncWorkLedger: () => WorkLedgerEntry[]
    roundtables: RoundtablesApi
  },
) {
  const {
    ctx, orchestrator, stateDir, memoryKb, writeTextAtomic, readStore, resolveWorkspaceDir,
  } = panel
  const { readOnboardingSummary, PROVIDER_PRESETS } = deps.env
  const { syncWorkLedger } = deps
  const { memoryFile, memorySeen, readMemory } = deps.roundtables

  // ── 会话记忆查看与管理：全局既定意图（concierge-intent.md）、频道流水记忆（memory.md）与跨代交接摘要 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/memory',
    handler: async (req, res) => {
      const intentPath = join(stateDir, 'concierge-intent.md')
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        try {
          const value = readStore()
          const wsMap = new Map(value.workspaces.map(w => [w.id, w.name]))
          const intent = existsSync(intentPath) ? readFileSync(intentPath, 'utf8') : ''
          const channels = value.channels.map(ch => {
            const fp = memoryFile(ch.id)
            const text = existsSync(fp) ? readFileSync(fp, 'utf8') : ''
            let updatedAt: string | null = null
            try { if (existsSync(fp)) updatedAt = statSync(fp).mtime.toISOString() } catch { /* ignore */ }
            return {
              channelId: ch.id,
              name: ch.name,
              workspaceId: ch.workspaceId,
              workspaceName: wsMap.get(ch.workspaceId) ?? ch.workspaceId,
              text,
              updatedAt,
              bytes: Buffer.byteLength(text, 'utf8'),
            }
          })
          const epochs = value.workspaces.flatMap(w => (w.epochs ?? []).map(ep => ({
            workspaceId: w.id,
            workspaceName: w.name,
            epoch: ep.epoch,
            archivedAt: ep.archivedAt,
            note: ep.note ?? '',
            carryOverSummary: ep.carryOverSummary ?? '',
          }))).sort((a, b) => b.epoch - a.epoch)
          const context = (await orchestrator.contextUsage?.().catch(() => undefined)) ?? orchestrator.contextUsageSync?.() ?? null
          const ledger = syncWorkLedger()
          json(res, { intent, intentPath, channels, epochs, ledger, context, currentEpoch: orchestrator.epoch ?? 1 })
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { action?: unknown; text?: unknown; channelId?: unknown }
        const action = String(body.action ?? '')
        if (action === 'save-intent') {
          const text = String(body.text ?? '').slice(0, 4000)
          writeTextAtomic(intentPath, text)
          return { ok: true, bytes: Buffer.byteLength(text, 'utf8') }
        }
        if (action === 'save-channel') {
          const channelId = String(body.channelId ?? '').trim()
          if (!channelId) throw new Error('缺少 channelId')
          const text = String(body.text ?? '').slice(0, 16_000)
          writeTextAtomic(memoryFile(channelId), text)
          return { ok: true, channelId, bytes: Buffer.byteLength(text, 'utf8') }
        }
        if (action === 'clear-channel') {
          const channelId = String(body.channelId ?? '').trim()
          if (!channelId) throw new Error('缺少 channelId')
          try { rmSync(memoryFile(channelId), { force: true }) } catch { /* ignore */ }
          try { rmSync(memorySeen(channelId), { force: true }) } catch { /* ignore */ }
          try { memoryKb.removeByChannel(channelId) } catch { /* ignore */ }
          return { ok: true, channelId }
        }
        throw new Error('未知记忆操作：' + action)
      })
    },
  }), 'concierge: memory')

  // ── 结构化长期记忆库（SQLite + FTS5：核心置顶记忆 + BM25 中英混合召回 + 版本替代链 + 从工作履历自动提炼）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/memory-kb',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        try {
          const u = new URL(req.url ?? '/concierge/memory-kb', 'http://localhost')
          const q = (u.searchParams.get('q') ?? '').trim()
          const category = u.searchParams.get('category') ?? 'all'
          const workspaceId = u.searchParams.get('workspaceId') ?? ''
          const pinnedOnly = u.searchParams.get('pinned') === '1'
          const includeSuperseded = u.searchParams.get('includeSuperseded') === '1'
          const items = q
            ? memoryKb.search(q, { workspaceId: workspaceId || undefined, category, pinnedOnly, includeSuperseded, limit: 40 })
            : memoryKb.list({ workspaceId: workspaceId || undefined, category, pinnedOnly, includeSuperseded, limit: 80 })
          json(res, { items, stats: memoryKb.stats(workspaceId || undefined) })
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          action?: unknown; id?: unknown; workspaceId?: unknown; channelId?: unknown
          category?: unknown; title?: unknown; content?: unknown; tags?: unknown
          pinned?: unknown; importance?: unknown; expiresAt?: unknown; query?: unknown
        }
        const action = String(body.action ?? 'add')
        const tags = Array.isArray(body.tags)
          ? body.tags.map(t => String(t).trim()).filter(Boolean)
          : typeof body.tags === 'string'
            ? body.tags.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean)
            : undefined
        const statsWs = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : undefined
        if (action === 'add') {
          const entry = memoryKb.add({
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
            channelId: typeof body.channelId === 'string' ? body.channelId : '',
            category: body.category as MemoryCategory | undefined,
            title: typeof body.title === 'string' ? body.title : undefined,
            content: String(body.content ?? ''),
            tags,
            pinned: Boolean(body.pinned),
            importance: body.importance !== undefined ? Number(body.importance) : 3,
            expiresAt: typeof body.expiresAt === 'string' && body.expiresAt.trim() ? body.expiresAt.trim() : null,
          })
          return { ok: true, entry, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'update') {
          const entry = memoryKb.update(String(body.id ?? ''), {
            ...(body.category !== undefined ? { category: body.category as MemoryCategory } : {}),
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            ...(body.content !== undefined ? { content: String(body.content) } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
            ...(body.importance !== undefined ? { importance: Number(body.importance) } : {}),
          })
          return { ok: true, entry, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'supersede') {
          const entry = memoryKb.supersede(String(body.id ?? ''), {
            ...(body.category !== undefined ? { category: body.category as MemoryCategory } : {}),
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            content: String(body.content ?? ''),
            ...(tags !== undefined ? { tags } : {}),
            ...(body.importance !== undefined ? { importance: Number(body.importance) } : {}),
          })
          return { ok: true, entry, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'pin') {
          const entry = memoryKb.setPinned(String(body.id ?? ''), Boolean(body.pinned))
          return { ok: true, entry, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'delete') {
          const removed = memoryKb.remove(String(body.id ?? ''))
          return { ok: true, removed, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'sync-ledger') {
          const ledger = syncWorkLedger()
          const wsByName = new Map(readStore().workspaces.map(w => [w.name, w.id]))
          const scoped = ledger.map(item => ({ ...item, workspaceId: item.workspaceId || wsByName.get(item.workspace) || '' }))
          const imported = memoryKb.ingestLedger(scoped)
          return { ok: true, imported, totalLedger: ledger.length, stats: memoryKb.stats(statsWs) }
        }
        if (action === 'recall') {
          const result = memoryKb.recallForPrompt(String(body.query ?? ''), {
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
            channelId: typeof body.channelId === 'string' ? body.channelId : undefined,
            dryRun: true,
          })
          return { ok: true, ...result }
        }
        throw new Error('未知记忆库操作：' + action)
      })
    },
  }), 'concierge: memory-kb')

  // ── 个人成果知识库（按需多标签留存、全文检索、归档/清理免疫、AI 结构化整理与按需引用）──
  const parseKbTags = (raw: unknown): string[] | undefined => {
    if (Array.isArray(raw)) return raw.map(x => String(x).trim()).filter(Boolean)
    if (typeof raw === 'string') return raw.split(/[,，\s]+/).map(x => x.trim()).filter(Boolean)
    return undefined
  }
  const parseAiJson = (rawText: string): { title?: string; summary?: string; content?: string; suggestedTags?: string[] } | null => {
    const trimmed = rawText.trim()
    if (!trimmed) return null
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim()
    const candidates = [fenced, trimmed].filter((x): x is string => Boolean(x))
    const braceStart = trimmed.indexOf('{')
    const braceEnd = trimmed.lastIndexOf('}')
    if (braceStart >= 0 && braceEnd > braceStart) candidates.push(trimmed.slice(braceStart, braceEnd + 1))
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown>
        if (parsed && typeof parsed === 'object') {
          return {
            ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
            ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: parsed.summary.trim() } : {}),
            ...(typeof parsed.content === 'string' && parsed.content.trim() ? { content: parsed.content.trim() } : {}),
            ...(Array.isArray(parsed.suggestedTags) ? { suggestedTags: parsed.suggestedTags.map(x => String(x).trim()).filter(Boolean) } : {}),
          }
        }
      } catch { /* try next candidate */ }
    }
    return null
  }
  const callOrganizeModel = async (systemPrompt: string, userPrompt: string): Promise<string> => {
    const ob = readOnboardingSummary()
    const spec = PROVIDER_PRESETS[ob.provider] ?? PROVIDER_PRESETS.custom!
    const baseUrl = (ob.baseUrl || spec.defaultUrl || '').replace(/\/+$/, '')
    const apiKey = ob.apiKey || (spec.keyOptional ? 'ollama' : '')
    const model = ob.model || spec.defaultModel
    const api = ob.api || spec.api || 'openai-completions'
    if (!baseUrl || !apiKey || !model) {
      throw new Error('尚未配置可用模型，请先在「设置 → 模型设置」配置后再使用 AI 整理')
    }
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    let endpoint = `${baseUrl}/chat/completions`
    let payload: Record<string, unknown>
    if (api === 'anthropic-messages') {
      endpoint = `${baseUrl.replace(/\/v1$/i, '')}/v1/messages`
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
      payload = {
        model,
        max_tokens: 4096,
        temperature: 0.2,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }
    } else if (api === 'google-generative-ai') {
      endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`
      headers['x-goog-api-key'] = apiKey
      payload = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2 },
      }
    } else if (api === 'openai-responses') {
      endpoint = `${baseUrl}/responses`
      if (apiKey && apiKey !== 'ollama') headers.authorization = `Bearer ${apiKey}`
      payload = {
        model,
        temperature: 0.2,
        instructions: systemPrompt,
        input: userPrompt,
      }
    } else {
      if (apiKey && apiKey !== 'ollama') headers.authorization = `Bearer ${apiKey}`
      payload = {
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }
    }
    let resp: Response
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45_000),
      })
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      const msg = err instanceof Error ? err.message : String(err)
      if (name === 'TimeoutError' || name === 'AbortError' || /timed out|ETIMEDOUT/i.test(msg)) {
        throw new Error('模型整理请求超时（45 秒），请稍后重试或检查网络与代理设置')
      }
      throw new Error(`无法连接模型接口（${msg}），请检查网络或代理设置`)
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      const hint = resp.status === 401
        ? 'API Key 无效或已过期（HTTP 401），请前往「设置 → 模型设置」核对密钥'
        : resp.status === 402
          ? '模型账户余额不足（HTTP 402），请先充值后再试'
          : resp.status === 403
            ? '当前 API Key 无权限访问该接口或地区受限（HTTP 403）'
            : resp.status === 404
              ? '模型接口路径不存在（HTTP 404），请检查 Base URL 或接口协议配置'
              : resp.status === 429
                ? '请求过于频繁或额度已达上限（HTTP 429），请稍后重试'
                : resp.status >= 500
                  ? `模型服务商暂时繁忙或不可用（HTTP ${resp.status}），请稍后重试`
                  : `模型整理请求失败（HTTP ${resp.status}）：${errText.slice(0, 180) || resp.statusText}`
      throw new Error(hint)
    }
    let data: Record<string, unknown>
    try {
      const parsed = await resp.json()
      if (!parsed || typeof parsed !== 'object') throw new Error('empty')
      data = parsed as Record<string, unknown>
    } catch {
      throw new Error('模型接口返回了非 JSON 响应，请检查 Base URL 或网关配置')
    }
    let text = ''
    if (api === 'anthropic-messages') {
      const blocks = Array.isArray(data.content) ? data.content : []
      text = blocks
        .map(b => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
        .join('\n')
    } else if (api === 'google-generative-ai') {
      const candidates = Array.isArray(data.candidates) ? data.candidates : []
      const parts = (candidates[0] as { content?: { parts?: unknown[] } } | undefined)?.content?.parts
      text = Array.isArray(parts)
        ? parts.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('\n')
        : ''
    } else if (api === 'openai-responses') {
      if (typeof data.output_text === 'string') {
        text = data.output_text
      } else if (Array.isArray(data.output)) {
        const parts: string[] = []
        for (const item of data.output) {
          const contentArr = item && typeof item === 'object' ? (item as { content?: unknown[] }).content : undefined
          if (!Array.isArray(contentArr)) continue
          for (const part of contentArr) {
            if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
              parts.push((part as { text: string }).text)
            }
          }
        }
        text = parts.join('\n')
      }
    } else {
      const choices = Array.isArray(data.choices) ? data.choices : []
      const content = (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content
      text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('\n')
          : ''
    }
    if (!text.trim()) throw new Error('模型返回内容为空，请稍后重试')
    return text.trim()
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/kb',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        try {
          const u = new URL(req.url ?? '/concierge/kb', 'http://localhost')
          const q = (u.searchParams.get('q') ?? '').trim()
          const wsParam = (u.searchParams.get('workspaceId') ?? '').trim()
          const tagsParam = (u.searchParams.get('tags') ?? '').trim()
          const tags = tagsParam ? tagsParam.split(',').map(x => x.trim()).filter(Boolean) : undefined
          const starredOnly = u.searchParams.get('starred') === '1'
          const unorganizedOnly = u.searchParams.get('unorganized') === '1'
          const referenceableOnly = u.searchParams.get('referenceable') === '1'
          const limit = Number(u.searchParams.get('limit')) || 100
          const items = memoryKb.listSavedItems({
            query: q || undefined,
            tags,
            workspaceId: wsParam || undefined,
            starredOnly,
            unorganizedOnly,
            referenceableOnly,
            limit,
          })
          json(res, { items, stats: memoryKb.savedItemStats(wsParam || undefined) })
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const action = String(body.action ?? 'add')
        const statsWs = typeof body.statsWorkspaceId === 'string' && body.statsWorkspaceId.trim()
          ? body.statsWorkspaceId.trim()
          : undefined
        const tags = parseKbTags(body.tags)
        if (action === 'add') {
          const wsId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
          const wsObj = wsId ? readStore().workspaces.find(w => w.id === wsId) : undefined
          const item = memoryKb.addSavedItem({
            title: typeof body.title === 'string' ? body.title : undefined,
            summary: typeof body.summary === 'string' ? body.summary : '',
            content: typeof body.content === 'string' ? body.content : '',
            tags: tags ?? [],
            sourceKind: typeof body.sourceKind === 'string' ? body.sourceKind as SavedItemSourceKind : 'manual',
            sourceRef: typeof body.sourceRef === 'string' ? body.sourceRef : '',
            workspaceId: wsId,
            workspaceName: typeof body.workspaceName === 'string' && body.workspaceName.trim()
              ? body.workspaceName.trim()
              : (wsObj?.name ?? ''),
            allowReference: body.allowReference === undefined ? true : Boolean(body.allowReference),
            starred: Boolean(body.starred),
          })
          return { ok: true, item, stats: memoryKb.savedItemStats(statsWs) }
        }
        if (action === 'update') {
          const item = memoryKb.updateSavedItem(String(body.id ?? ''), {
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            ...(body.summary !== undefined ? { summary: String(body.summary) } : {}),
            ...(body.content !== undefined ? { content: String(body.content) } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(body.allowReference !== undefined ? { allowReference: Boolean(body.allowReference) } : {}),
            ...(body.starred !== undefined ? { starred: Boolean(body.starred) } : {}),
          })
          if (!item) throw new Error('未找到对应的知识库条目')
          return { ok: true, item, stats: memoryKb.savedItemStats(statsWs) }
        }
        if (action === 'star') {
          const item = memoryKb.updateSavedItem(String(body.id ?? ''), { starred: Boolean(body.starred) })
          if (!item) throw new Error('未找到对应的知识库条目')
          return { ok: true, item, stats: memoryKb.savedItemStats(statsWs) }
        }
        if (action === 'restore-raw') {
          const item = memoryKb.restoreSavedItemRaw(String(body.id ?? ''))
          if (!item) throw new Error('未找到对应的知识库条目')
          return { ok: true, item, stats: memoryKb.savedItemStats(statsWs) }
        }
        if (action === 'delete') {
          const removed = memoryKb.removeSavedItem(String(body.id ?? ''))
          return { ok: true, removed, stats: memoryKb.savedItemStats(statsWs) }
        }
        throw new Error('未知知识库操作：' + action)
      }, 512 * 1024)
    },
  }), 'concierge: personal-kb')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/kb/organize',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const mode = String(body.mode ?? 'single')
        const statsWs = typeof body.statsWorkspaceId === 'string' && body.statsWorkspaceId.trim()
          ? body.statsWorkspaceId.trim()
          : undefined

        if (mode === 'batch') {
          const ids = Array.isArray(body.ids) ? body.ids.map(x => String(x).trim()).filter(Boolean) : []
          const tagFilter = typeof body.tag === 'string' && body.tag.trim() ? [body.tag.trim()] : undefined
          const sources = ids.length
            ? memoryKb.getSavedItemsByIds(ids).slice(0, 12)
            : memoryKb.listSavedItems({
              tags: tagFilter,
              workspaceId: typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined,
              unorganizedOnly: Boolean(body.unorganizedOnly),
              limit: 12,
            })
          if (!sources.length) throw new Error('没有可供整理汇总的条目')
          const combined = sources.map((it, i) => {
            const safeBody = scrubSecrets(it.content || it.summary).text.slice(0, 2200)
            return `### 条目 ${i + 1}：${it.title}\n标签：${it.tags.join('、') || '无'}\n时间：${it.updatedAt.slice(0, 10)}\n内容：\n${safeBody}`
          }).join('\n\n---\n\n')
          const sysPrompt = '你是一位专业、克制的个人知识库整理助手。请把用户提供的多条零散记录去重、归类、提炼成一篇清晰易回顾的结构化中文笔记。严禁编造原文中不存在的事实。只输出合法 JSON 对象，字段：{"title":"简洁标题","summary":"1-2句核心结论","content":"清晰的 Markdown 正文（含核心结论、要点梳理、可复用结论或待办）","suggestedTags":["2到4个简短中文标签"]}'
          const reply = await callOrganizeModel(sysPrompt, `请整理汇总以下 ${sources.length} 条记录：\n\n${combined}`)
          const parsed = parseAiJson(reply)
          const mergedTags = [
            ...new Set([
              ...sources.flatMap(s => s.tags),
              ...(parsed?.suggestedTags ?? []),
              'AI汇总',
            ]),
          ].slice(0, 10)
          const created = memoryKb.addSavedItem({
            title: parsed?.title || (tagFilter?.[0] ? `${tagFilter[0]} · 整理汇总` : `知识整理汇总（${sources.length} 条）`),
            summary: parsed?.summary || `由 ${sources.length} 条留存记录汇总整理而成`,
            content: parsed?.content || reply,
            rawContent: combined.slice(0, 20_000),
            tags: mergedTags,
            sourceKind: 'manual',
            sourceRef: `digest:${sources.map(s => s.id).join(',')}`,
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '',
            allowReference: true,
            organized: true,
          })
          return { ok: true, mode: 'batch', item: created, sourceCount: sources.length, stats: memoryKb.savedItemStats(statsWs) }
        }

        // Single-item organize (in-place update while preserving original text in `rawContent`)
        const id = String(body.id ?? '').trim()
        const targetItem = memoryKb.getSavedItem(id)
        if (!targetItem) throw new Error('未找到需要整理的知识库条目')
        const sourceText = scrubSecrets(targetItem.rawContent || targetItem.content || targetItem.summary).text.slice(0, 16_000)
        const sysPrompt = '你是一位专业、克制的个人知识库整理助手。请把用户保存的原始记录去噪并整理成清晰、方便日后快速回顾的结构化中文 Markdown 笔记，保留所有关键结论、关键数据与代码/命令要点，不要编造未出现的事实。只输出合法 JSON 对象，字段：{"title":"更清晰的标题","summary":"1-2句核心摘要","content":"结构化 Markdown 正文","suggestedTags":["2到4个简短标签"]}'
        const userPrompt = `原标题：${targetItem.title}\n现有标签：${targetItem.tags.join('、') || '无'}\n原始记录：\n${sourceText}`
        const reply = await callOrganizeModel(sysPrompt, userPrompt)
        const parsed = parseAiJson(reply)
        const updated = memoryKb.applyOrganizedItem(id, {
          title: parsed?.title || targetItem.title,
          summary: parsed?.summary || targetItem.summary || (parsed?.content || reply).slice(0, 120),
          content: parsed?.content || reply,
          tags: parsed?.suggestedTags,
        })
        return { ok: true, mode: 'single', item: updated, stats: memoryKb.savedItemStats(statsWs) }
      })
    },
  }), 'concierge: personal-kb-organize')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/kb/export',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const u = new URL(req.url ?? '/concierge/kb/export', 'http://localhost')
        const format = (u.searchParams.get('format') ?? 'json').toLowerCase()
        const idsParam = (u.searchParams.get('ids') ?? '').trim()
        const includeMemory = u.searchParams.get('includeMemory') === '1'
        const wsParam = (u.searchParams.get('workspaceId') ?? '').trim()
        const items = idsParam
          ? memoryKb.getSavedItemsByIds(idsParam.split(',').map(x => x.trim()).filter(Boolean))
          : memoryKb.listSavedItems({ workspaceId: wsParam || undefined, limit: 2000 })
        const dateTag = new Date().toISOString().slice(0, 10)
        if (format === 'md' || format === 'markdown') {
          const sections = items.map((it, idx) => {
            const tags = it.tags.length ? `标签：${it.tags.map(t => '#' + t).join(' ')}\n` : ''
            const meta = `时间：${it.updatedAt.slice(0, 10)}${it.workspaceName ? ` · 目录：${it.workspaceName}` : ''}\n`
            const sum = it.summary ? `\n> ${it.summary}\n` : ''
            return `## ${idx + 1}. ${it.title}\n\n${tags}${meta}${sum}\n${it.content || it.summary}`
          })
          const md = `# 个人知识库导出（${dateTag}，共 ${items.length} 条）\n\n${sections.join('\n\n---\n\n')}\n`
          res.writeHead(200, {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': `attachment; filename="superagent-kb-${dateTag}.md"`,
            'x-content-type-options': 'nosniff',
          })
          res.end(md)
          return
        }
        const intentPath = join(stateDir, 'concierge-intent.md')
        const intent = includeMemory && existsSync(intentPath) ? readFileSync(intentPath, 'utf8') : undefined
        const memories = includeMemory ? memoryKb.list({ workspaceId: wsParam || undefined, limit: 2000 }) : undefined
        const payload = {
          version: 1,
          exportedAt: new Date().toISOString(),
          note: 'Superagent Studio 个人知识库备份（严格不包含任何 API Key 或环境变量）',
          kbItems: items,
          ...(memories ? { memories } : {}),
          ...(intent !== undefined ? { intent } : {}),
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="superagent-kb-backup-${dateTag}.json"`,
          'x-content-type-options': 'nosniff',
        })
        res.end(JSON.stringify(payload, null, 2))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: personal-kb-export')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/kb/import',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          kbItems?: unknown; memories?: unknown; intent?: unknown; statsWorkspaceId?: unknown
        }
        let importedKb = 0, skippedKb = 0, importedMemories = 0
        memoryKb.transaction(() => {
          const existingKb = new Set(
            memoryKb.listSavedItems({ limit: 2000 }).map(it => `${it.title.trim().toLowerCase()}\0${(it.content || it.summary).trim().slice(0, 200)}`),
          )
          if (Array.isArray(body.kbItems)) {
            for (const rawItem of body.kbItems.slice(0, 2000)) {
              if (!rawItem || typeof rawItem !== 'object') continue
              const it = rawItem as Record<string, unknown>
              const title = String(it.title ?? '').trim()
              const summary = String(it.summary ?? '').trim()
              const content = String(it.content ?? '').trim()
              if (!content && !summary) continue
              const sig = `${(title || (summary || content).slice(0, 60)).trim().toLowerCase()}\0${(content || summary).trim().slice(0, 200)}`
              if (existingKb.has(sig)) { skippedKb++; continue }
              memoryKb.addSavedItem({
                title: title || undefined,
                summary,
                content: content || summary,
                rawContent: typeof it.rawContent === 'string' ? it.rawContent : '',
                tags: parseKbTags(it.tags) ?? [],
                sourceKind: typeof it.sourceKind === 'string' ? it.sourceKind as SavedItemSourceKind : 'manual',
                sourceRef: typeof it.sourceRef === 'string' ? it.sourceRef : '',
                workspaceId: typeof it.workspaceId === 'string' ? it.workspaceId : '',
                workspaceName: typeof it.workspaceName === 'string' ? it.workspaceName : '',
                allowReference: it.allowReference === undefined ? true : Boolean(it.allowReference),
                organized: Boolean(it.organized),
                starred: Boolean(it.starred),
              })
              existingKb.add(sig)
              importedKb++
            }
          }
          if (Array.isArray(body.memories)) {
            const existingMem = new Set(memoryKb.list({ limit: 2000 }).map(m => `${m.title.trim().toLowerCase()}\0${m.content.trim().slice(0, 200)}`))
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
                tags: parseKbTags(m.tags) ?? [],
                pinned: Boolean(m.pinned),
                importance: typeof m.importance === 'number' ? m.importance : 3,
                source: 'import',
              })
              existingMem.add(sig)
              importedMemories++
            }
          }
        })
        let importedIntent = false
        if (typeof body.intent === 'string' && body.intent.trim()) {
          const intentPath = join(stateDir, 'concierge-intent.md')
          const curIntent = existsSync(intentPath) ? readFileSync(intentPath, 'utf8').trim() : ''
          if (!curIntent) {
            writeTextAtomic(intentPath, body.intent.trim() + '\n')
            importedIntent = true
          }
        }
        const statsWs = typeof body.statsWorkspaceId === 'string' && body.statsWorkspaceId.trim() ? body.statsWorkspaceId.trim() : undefined
        return { ok: true, importedKb, skippedKb, importedMemories, importedIntent, stats: memoryKb.savedItemStats(statsWs) }
      }, 2 * 1024 * 1024)
    },
  }), 'concierge: personal-kb-import')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/context/files',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const u = new URL(req.url ?? '/concierge/context/files', 'http://localhost')
        const ws = resolveWorkspaceDir(u.searchParams.get('workspaceId') ?? '')
        const q = u.searchParams.get('q') ?? ''
        const files = listContextFiles(ws.dir, q, 120)
        json(res, { workspaceId: ws.id, workspaceName: ws.name, root: ws.dir, files })
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: context files')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/context/pack',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          workspaceId?: unknown; mode?: unknown; files?: unknown; maxChars?: unknown
        }
        const ws = resolveWorkspaceDir(String(body.workspaceId ?? ''))
        const mode = body.mode === 'full' ? 'full' : 'outline'
        const files = Array.isArray(body.files) ? body.files.map(x => String(x)).filter(Boolean) : undefined
        const maxChars = typeof body.maxChars === 'number' ? body.maxChars : 16_000
        const packed = packWorkspace(ws.dir, { mode, files, maxChars })
        return { ok: true, workspaceId: ws.id, workspaceName: ws.name, ...packed }
      })
    },
  }), 'concierge: context pack')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/context/budget',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const u = new URL(req.url ?? '/concierge/context/budget', 'http://localhost')
        const wsId = u.searchParams.get('workspaceId') ?? ''
        const chId = u.searchParams.get('channelId') ?? ''
        const intentPath = join(stateDir, 'concierge-intent.md')
        const intentText = existsSync(intentPath) ? readFileSync(intentPath, 'utf8') : ''
        const chMemText = chId ? readMemory(chId) : ''
        const memStats = memoryKb.stats(wsId || undefined)
        const promptPreview = orchestrator.prompts
          ? (() => {
            try {
              const p = orchestrator.prompts.preview(orchestrator.prompts.current().config)
              return {
                orchestratorChars: p.orchestrator.length,
                orchestratorTokens: estimateTokens(p.orchestrator),
                orchestratorMeterTokens: Math.round(p.orchestrator.length / 2),
                workerChars: p.worker.length,
                workerTokens: estimateTokens(p.worker),
                workerMeterTokens: Math.round(p.worker.length / 2),
              }
            } catch {
              return {
                orchestratorChars: 0, orchestratorTokens: 0, orchestratorMeterTokens: 0,
                workerChars: 0, workerTokens: 0, workerMeterTokens: 0,
              }
            }
          })()
          : {
            orchestratorChars: 0, orchestratorTokens: 0, orchestratorMeterTokens: 0,
            workerChars: 0, workerTokens: 0, workerMeterTokens: 0,
          }
        const sessionCtx = (await orchestrator.contextUsage?.().catch(() => undefined)) ?? orchestrator.contextUsageSync?.() ?? null
        let workspaceFiles = 0
        try { workspaceFiles = listContextFiles(resolveWorkspaceDir(wsId).dir, '', 200).length } catch { /* ignore */ }
        const intentSlice = intentText.slice(0, 800)
        const chMemSlice = chMemText.slice(-600)
        json(res, {
          estimator: 'cjk-aware',
          meterCharsPerToken: 2,
          prompts: promptPreview,
          memory: {
            ...memStats,
            coreMeterTokens: Math.round(memStats.coreChars / 2),
            intentChars: intentText.length,
            intentTokens: estimateTokens(intentSlice),
            intentMeterTokens: Math.round(intentSlice.length / 2),
            channelMemoryChars: chMemText.length,
            channelMemoryTokens: estimateTokens(chMemSlice),
            channelMemoryMeterTokens: Math.round(chMemSlice.length / 2),
          },
          session: sessionCtx,
          workspaceFiles,
        })
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    },
  }), 'concierge: context budget')
}

