/** Environment file management, model catalog/overrides, prompts, UI preferences, and onboarding routes. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { PromptConflict, builtInBase, builtInParts, defaultPrompts, savePrompts } from '../app/prompts.ts'
import { resolveRoleModel } from '../app/role-models.ts'
import { UserError } from '../core/errors.ts'
import { installEnvProxy } from '../infra/web-search.ts'
import { RoleModelSchema } from '../policy.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { VALID_REASONING_EFFORTS } from './pure.ts'

export function registerEnv(panel: PanelContext) {
  const {
    ctx, orchestrator, stateDir, bumpStateRev,
    writeTextAtomic, readUiPrefs, writeUiPrefs, hasGit,
  } = panel

  const DSH_FORBIDDEN_ENV_NAMES = new Set([
    'PATH', 'HOME', 'USERPROFILE', 'SHELL', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
    'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
    'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'RUBYLIB',
    'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'PYTHONHOME',
    'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR',
    'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
    'EDITOR', 'VISUAL', 'PAGER', 'BROWSER',
    'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED',
  ])
  const isForbiddenDotEnvKey = (k: string): boolean => {
    const u = k.toUpperCase()
    return DSH_FORBIDDEN_ENV_NAMES.has(u) || ['DSH_', 'XDG_', 'DYLD_', 'BASH_FUNC_'].some(p => u.startsWith(p))
  }
  const VALID_PROVIDER_APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
  const PROVIDER_PRESETS: Record<string, { envKey: string; customEnvKey?: string; urlKey: string; legacyUrlKey?: string; defaultUrl: string; defaultModel: string; api: string; keyOptional?: boolean }> = {
    deepseek: { envKey: 'DEEPSEEK_API_KEY', customEnvKey: 'SUPERAGENT_DEEPSEEK_API_KEY', urlKey: 'SUPERAGENT_DEEPSEEK_BASE_URL', legacyUrlKey: 'DEEPSEEK_BASE_URL', defaultUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', api: 'openai-completions' },
    openai: { envKey: 'OPENAI_API_KEY', urlKey: 'OPENAI_BASE_URL', defaultUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', api: 'openai-completions' },
    anthropic: { envKey: 'ANTHROPIC_API_KEY', urlKey: 'ANTHROPIC_BASE_URL', defaultUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-20250514', api: 'anthropic-messages' },
    google: { envKey: 'GEMINI_API_KEY', urlKey: 'GEMINI_BASE_URL', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-2.5-pro', api: 'google-generative-ai' },
    openrouter: { envKey: 'OPENROUTER_API_KEY', urlKey: 'OPENROUTER_BASE_URL', defaultUrl: 'https://openrouter.ai/api/v1', defaultModel: 'deepseek/deepseek-chat-v3-0324', api: 'openai-completions' },
    siliconflow: { envKey: 'SILICONFLOW_API_KEY', urlKey: 'SILICONFLOW_BASE_URL', defaultUrl: 'https://api.siliconflow.cn/v1', defaultModel: 'deepseek-ai/DeepSeek-V3', api: 'openai-completions' },
    ollama: { envKey: 'OLLAMA_API_KEY', urlKey: 'OLLAMA_BASE_URL', defaultUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5-coder:14b', api: 'openai-completions', keyOptional: true },
    custom: { envKey: 'CUSTOM_API_KEY', urlKey: 'CUSTOM_BASE_URL', defaultUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', api: 'openai-completions' },
  }
  const envFilePath = (): string => process.env.DSH_SUPERAGENT_ENV_FILE?.trim()
    || join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), '.env')
  const clearShadowingCredentialRef = (keyNames: readonly string[]): void => {
    const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    const credFile = join(dshHome, '.credentials.yaml')
    if (!existsSync(credFile)) return
    const targetKeys = new Set(keyNames.filter(Boolean))
    if (!targetKeys.size) return
    try {
      const raw = readFileSync(credFile, 'utf8')
      const lines = raw.split(/\r?\n/)
      let inRefs = false
      let modified = false
      const out: string[] = []
      for (const line of lines) {
        if (/^refs:\s*$/.test(line)) { inRefs = true; out.push(line); continue }
        if (/^\S/.test(line) && !line.startsWith('#')) inRefs = false
        const m = inRefs ? /^\s{2}([A-Z0-9_]+)\s*:/.exec(line) : /^([A-Z0-9_]+)\s*:/.exec(line)
        if (m && targetKeys.has(m[1]!)) { modified = true; continue }
        out.push(line)
      }
      if (modified) writeTextAtomic(credFile, out.join('\n'), 0o600)
    } catch { /* non-fatal */ }
  }
  const parseEnvMap = (file: string): Map<string, string> => {
    const map = new Map<string, string>()
    if (!existsSync(file)) return map
    try {
      const rawText = readFileSync(file, 'utf8')
      try {
        const parsed = parseEnv(rawText)
        for (const [k, v] of Object.entries(parsed)) {
          if (k && typeof v === 'string') map.set(k, v)
        }
        return map
      } catch {
        for (const rawLine of rawText.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line || line.startsWith('#')) continue
          const eq = line.indexOf('=')
          if (eq <= 0) continue
          const k = line.slice(0, eq).trim()
          let v = line.slice(eq + 1).trim()
          if (v.startsWith('"') && v.endsWith('"')) { try { v = JSON.parse(v) } catch { v = v.slice(1, -1) } }
          else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1)
          if (k) map.set(k, v)
        }
      }
    } catch { /* ignore */ }
    return map
  }
  const maskSecret = (val: string): string => !val ? '' : val.length <= 8 ? '••••' : `${val.slice(0, 4)}••••${val.slice(-4)}`
  const savedKeyForProvider = (envMap: Map<string, string>, prov: string, customBaseUrl?: string): string => {
    const spec = PROVIDER_PRESETS[prov] ?? PROVIDER_PRESETS.custom!
    const url = customBaseUrl !== undefined
      ? customBaseUrl
      : (envMap.get(spec.urlKey) || (spec.legacyUrlKey ? envMap.get(spec.legacyUrlKey) : '') || '')
    const isCustomDeepSeek = prov === 'deepseek' && Boolean(url) && !/^https:\/\/api\.deepseek\.com(\/|$)/i.test(url)
    const raw = (isCustomDeepSeek && spec.customEnvKey ? envMap.get(spec.customEnvKey) : '')
      || envMap.get(spec.envKey)
      || (spec.customEnvKey ? envMap.get(spec.customEnvKey) : '')
      || ''
    if (!raw || (spec.keyOptional && raw === 'ollama')) return ''
    return raw
  }
  const buildSavedKeyMasks = (envMap: Map<string, string>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const prov of Object.keys(PROVIDER_PRESETS)) {
      const raw = savedKeyForProvider(envMap, prov) || (PROVIDER_PRESETS[prov]?.keyOptional ? '' : (process.env[PROVIDER_PRESETS[prov]!.envKey] || ''))
      out[prov] = maskSecret(raw)
    }
    return out
  }
  const readOnboardingSummary = (): {
    configured: boolean; provider: string; api: string; baseUrl: string; model: string; reasoningEffort: string; apiKey: string; apiKeyMasked: string; savedKeyMasks: Record<string, string>; envFile: string
    httpProxy: string; noProxy: string
  } => {
    const file = envFilePath()
    const envMap = parseEnvMap(file)
    const rawProv = (envMap.get('SUPERAGENT_PROVIDER') || envMap.get('DSH_PROVIDER') || '').trim().toLowerCase()
    const provider = rawProv && PROVIDER_PRESETS[rawProv]
      ? rawProv
      : (envMap.get('SUPERAGENT_DEEPSEEK_API_KEY') || envMap.get('DEEPSEEK_API_KEY') ? 'deepseek'
        : envMap.get('ANTHROPIC_API_KEY') ? 'anthropic'
          : envMap.get('GEMINI_API_KEY') ? 'google'
            : envMap.get('OPENROUTER_API_KEY') ? 'openrouter'
              : envMap.get('SILICONFLOW_API_KEY') ? 'siliconflow'
                : envMap.get('OLLAMA_BASE_URL') ? 'ollama'
                  : envMap.get('OPENAI_API_KEY') ? 'openai' : 'deepseek')
    const spec = PROVIDER_PRESETS[provider] ?? PROVIDER_PRESETS.custom!
    const rawApi = (envMap.get('SUPERAGENT_PROVIDER_API') || envMap.get('DSH_PROVIDER_API') || '').trim()
    const api = VALID_PROVIDER_APIS.has(rawApi) ? rawApi : spec.api
    const baseUrl = envMap.get(spec.urlKey)
      || (spec.legacyUrlKey ? envMap.get(spec.legacyUrlKey) : '')
      || envMap.get('SUPERAGENT_BASE_URL')
      || envMap.get('DSH_BASE_URL')
      || ''
    const isCustomDeepSeek = provider === 'deepseek' && baseUrl && !/^https:\/\/api\.deepseek\.com(\/|$)/i.test(baseUrl)
    const apiKey = (isCustomDeepSeek && spec.customEnvKey ? envMap.get(spec.customEnvKey) : '')
      || envMap.get(spec.envKey)
      || (spec.customEnvKey ? envMap.get(spec.customEnvKey) : '')
      || envMap.get('SUPERAGENT_API_KEY')
      || envMap.get('DSH_API_KEY')
      || process.env[spec.envKey]
      || ''
    const model = envMap.get('SUPERAGENT_DEFAULT_MODEL') || envMap.get('DSH_DEFAULT_MODEL') || ''
    const rawEffort = (envMap.get('SUPERAGENT_REASONING_EFFORT') || envMap.get('DSH_REASONING_EFFORT') || '').trim().toLowerCase()
    const reasoningEffort = VALID_REASONING_EFFORTS.has(rawEffort) ? rawEffort : ''
    const httpProxy = (envMap.get('SUPERAGENT_HTTP_PROXY') || '').trim()
    const noProxy = (envMap.get('SUPERAGENT_NO_PROXY') || '').trim()
    const activeProv = envMap.get('SUPERAGENT_PROVIDER') || envMap.get('DSH_PROVIDER') || ''
    const configured = Boolean(apiKey) || Boolean(spec.keyOptional && (activeProv === 'ollama' || envMap.get('OLLAMA_BASE_URL')))
    const savedKeyMasks = buildSavedKeyMasks(envMap)
    return { configured, provider, api, baseUrl, model, reasoningEffort, apiKey, apiKeyMasked: maskSecret(apiKey), savedKeyMasks, envFile: file, httpProxy, noProxy }
  }

  // ── 模型：只读展示当前默认与可选路由 ──
  // 面板不能直接调 /orchestrator/api/models：那条路只认 loopback 的 Host，用地址打开面板会被 403。这里由后端代取，
  // 而且必须经 loopback 发出去——同一条路在服务进程内部才被认。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/models',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      if (!guard(req, res, false)) return
      try {
        const direct = (orchestrator as { models?: () => Promise<unknown> }).models
        const s = orchestrator.store.settings?.() as { eval?: { model?: unknown }; executor?: { model?: unknown } } | undefined
        const overrides = { evalModel: s?.eval?.model ?? null, executorModel: s?.executor?.model ?? null }
        const value = typeof direct === 'function' ? await direct.call(orchestrator) : undefined
        if (value && typeof value === 'object') { json(res, { ...(value as Record<string, unknown>), overrides }); return }
        // 兜底：服务自己的管理接口，按真实 host/protocol 走 loopback
        const ws = ctx.webServer as unknown as { port?: number; host?: string; protocol?: string }
        const port = ws.port ?? 3082
        const proto = ws.protocol === 'https' ? 'https' : 'http'
        const host = ws.host === '::1' ? '[::1]' : '127.0.0.1'
        const answer = await fetch(`${proto}://${host}:${port}/orchestrator/api/models`, { headers: { 'x-orchestrator-request': '1' } })
        if (!answer.ok) { json(res, { default: null, groups: [], overrides, error: `HTTP ${answer.status}` }); return }
        const parsed = await answer.json() as Record<string, unknown>
        json(res, { ...parsed, overrides })
      } catch (error) { json(res, { default: null, groups: [], error: error instanceof Error ? error.message : String(error) }) }
    },
  }), 'concierge: models')

  // ── 角色级（主协调者 / 默认执行器）模型与思考强度覆盖，保存即生效 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/model-overrides',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { target?: unknown; model?: unknown }
        const target = body.target === 'eval' || body.target === 'executor' ? body.target : ''
        if (!target) throw new Error('无效的目标角色，仅支持 eval（对话助手）或 executor（任务执行）')
        if (!orchestrator.settings?.block || !orchestrator.settings?.save) {
          throw new Error('当前运行时不支持在线修改角色模型覆盖')
        }
        let nextModel: { provider: string; model: string; reasoningEffort?: string } | null = null
        let note = ''
        if (body.model !== null && body.model !== undefined) {
          const m = body.model as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
          const provider = String(m.provider ?? '').trim()
          const model = String(m.model ?? '').trim()
          const rawEffort = String(m.reasoningEffort ?? '').trim().toLowerCase()
          if (rawEffort && !VALID_REASONING_EFFORTS.has(rawEffort)) {
            throw new Error(`不支持的思考强度 "${rawEffort}"`)
          }
          if (!provider || !model) {
            throw new Error('选择思考强度覆盖时请同时指定模型路由（或留空以跟随部署默认）')
          }
          nextModel = RoleModelSchema.parse({ provider, model, ...(rawEffort ? { reasoningEffort: rawEffort } : {}) })
        }
        const block = orchestrator.settings.block(target)
        const cur = (block.value && typeof block.value === 'object' ? block.value : {}) as Record<string, unknown>
        try {
          await orchestrator.settings.save(target, { ...cur, model: nextModel }, block.revision, 'panel')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (nextModel?.reasoningEffort === 'off' && /does not support reasoning effort/i.test(msg)) {
            // Non-reasoning models already run without thinking; omit `reasoningEffort` so saving "off" succeeds cleanly.
            nextModel = RoleModelSchema.parse({ provider: nextModel.provider, model: nextModel.model })
            const freshBlock = orchestrator.settings.block(target)
            const freshCur = (freshBlock.value && typeof freshBlock.value === 'object' ? freshBlock.value : {}) as Record<string, unknown>
            await orchestrator.settings.save(target, { ...freshCur, model: nextModel }, freshBlock.revision, 'panel')
            note = '该模型本身不启用思考链，已按关闭思考模式应用'
          } else if (nextModel?.reasoningEffort && /does not support reasoning effort/i.test(msg)) {
            throw new Error(`当前模型「${nextModel.model}」未在运行时声明支持思考强度「${nextModel.reasoningEffort}」。如需强制开启，请先在「模型配置向导」中设置默认思考强度并重启引擎生效。`)
          } else {
            throw err
          }
        }
        // For the orchestrator (`eval`), also apply immediately to the live master session if loaded so it takes effect on the next turn.
        let appliedLive = false
        if (target === 'eval') {
          try {
            const agents = (ctx as unknown as { agents?: { get?: (id: string) => { model?: { select?: (sel: unknown) => void } } | undefined } }).agents
            const masterId = (orchestrator as { masterId?: string }).masterId
            const agent = masterId && agents?.get ? agents.get(masterId) : undefined
            if (agent?.model?.select) {
              if (nextModel) {
                const resolved = await resolveRoleModel(ctx, nextModel)
                agent.model.select(resolved)
                appliedLive = true
              } else {
                const defMod = (ctx as unknown as { agentDefaultModel?: { currentSelection?: () => unknown } }).agentDefaultModel?.currentSelection?.()
                if (defMod) { agent.model.select(defMod); appliedLive = true }
              }
            }
          } catch { /* non-fatal: new/next session will still apply settings.eval.model */ }
        }
        bumpStateRev()
        return { ok: true, target, model: nextModel, appliedLive, ...(note ? { note } : {}) }
      })
    },
  }), 'concierge: model overrides')

  // ── 系统提示词管理：直连底层 versioned Prompts 引擎，修改即时生效且保留完整版本回滚历史 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/prompts',
    handler: async (req, res) => {
      const promptMgr = orchestrator.prompts
      const translatePromptError = (error: unknown): string => {
        if (error instanceof PromptConflict) return '提示词已被其他页面或工具更新，请先点「刷新」获取最新版本后再保存'
        if (error instanceof UserError) {
          if (error.code === 'promptPlaceholders') return `模板 ${error.values.part ?? ''} 缺少必需占位符：${error.values.placeholders ?? ''}`
          if (error.code === 'promptTooLong') return `提示词总长度超过字符上限（${error.values.limit ?? ''} 字符），请适当精简`
          if (error.code === 'promptPartEmpty') return `模块 ${error.values.part ?? ''} 不能为空；如需恢复内置文本请点「恢复默认」`
          if (error.code === 'unknownPromptPart') return `未知的内置提示词模块：${error.values.part ?? ''}`
          if (error.code === 'unknownPromptRevision') return `找不到指定的提示词版本：Rev #${error.values.revision ?? ''}`
        }
        return error instanceof Error ? error.message : String(error)
      }
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        if (!promptMgr) {
          res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: '当前运行模式未挂载系统提示词引擎' }))
          return
        }
        try {
          const u = new URL(req.url ?? '/concierge/prompts', 'http://localhost')
          const revParam = u.searchParams.get('revision')
          const current = revParam !== null && revParam !== '' && Number.isInteger(Number(revParam))
            ? promptMgr.version(Number(revParam))
            : promptMgr.current()
          const parts = Object.entries(builtInParts()).map(([key, part]) => ({
            key,
            roles: part.roles,
            text: part.text,
            placeholders: part.placeholders ?? [],
            base: builtInBase(part.text),
          }))
          const history = promptMgr.history(0, 15)
          const maxChars = orchestrator.machine?.promptMaxChars?.get?.() ?? 60_000
          json(res, {
            current,
            latestRevision: promptMgr.current().revision,
            defaults: defaultPrompts(),
            parts,
            defaultChanged: promptMgr.defaultChanged(current.config),
            revisions: history.revisions,
            maxChars,
          })
        } catch (error) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
          res.end(JSON.stringify({ error: translatePromptError(error) }))
        }
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        if (!promptMgr) throw new Error('当前运行模式未挂载系统提示词引擎')
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          action?: unknown; config?: unknown; baseRevision?: unknown; revision?: unknown
        }
        const action = String(body.action ?? 'save')
        try {
          if (action === 'preview') {
            const preview = promptMgr.preview(body.config ?? promptMgr.current().config)
            return { ok: true, ...preview }
          }
          const baseRevision = typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision) && body.baseRevision >= 0
            ? body.baseRevision
            : promptMgr.current().revision
          const commitConfig = async (cfg: unknown) => {
            if (orchestrator.store.atomic && orchestrator.sessions) {
              const saved = await savePrompts({ store: { atomic: orchestrator.store.atomic.bind(orchestrator.store) }, prompts: promptMgr, sessions: orchestrator.sessions }, cfg, baseRevision, 'panel')
              return { ok: true, ...saved }
            }
            const saved = promptMgr.save(cfg, baseRevision, 'panel')
            return { ok: true, revision: saved.revision, effect: 'next-request' as const }
          }
          if (action === 'restore-defaults') {
            // Preserve custom team skills created in the underlying DSH Panel so Studio's reset never silently wipes them.
            const keepSkills = promptMgr.current().config.skills ?? {}
            return await commitConfig({ ...defaultPrompts(), skills: keepSkills })
          }
          if (action === 'restore-revision') {
            const targetRev = Number(body.revision)
            if (!Number.isInteger(targetRev) || targetRev < 0) throw new Error('无效的目标版本号')
            const target = promptMgr.version(targetRev)
            return await commitConfig(target.config)
          }
          if (action === 'save') return await commitConfig(body.config)
          throw new Error('未知提示词操作：' + action)
        } catch (error) {
          if (error instanceof PromptConflict) throw new PromptConflict(translatePromptError(error))
          throw new Error(translatePromptError(error))
        }
      }, 4 * (orchestrator.machine?.promptMaxChars?.get?.() ?? 60_000) + 4096)
    },
  }), 'concierge: prompts')

  // ── 持久化界面外观偏好（避免端口从 3082 漂移到 3083 时丢失主题/字号/侧栏宽度）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/prefs',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        json(res, { prefs: readUiPrefs() })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const allowed = ['skin', 'themePref', 'font', 'fontSize', 'align', 'width', 'sideW', 'uiMode', 'onboardingDone', 'closeAction', 'narrowWarnDismissed']
        const patch: Record<string, unknown> = {}
        for (const k of allowed) {
          if (body[k] === undefined) continue
          if (k === 'uiMode') patch[k] = body[k] === 'pro' ? 'pro' : 'simple'
          else if (k === 'onboardingDone' || k === 'narrowWarnDismissed') patch[k] = Boolean(body[k])
          else if (k === 'closeAction') patch[k] = body[k] === 'tray' || body[k] === 'exit' ? body[k] : 'auto'
          else patch[k] = body[k]
        }
        return { ok: true, prefs: writeUiPrefs(patch) }
      })
    },
  }), 'concierge: prefs')

  // ── 桌面端/开源首次启动配置向导：读写 .env 中的 API Key 与 Base URL，支持连通性测试与一键重启引擎 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/onboarding',
    handler: async (req, res) => {
      const file = envFilePath()
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        const ob = readOnboardingSummary()
        json(res, {
          configured: ob.configured,
          provider: ob.provider,
          api: ob.api,
          baseUrl: ob.baseUrl,
          model: ob.model,
          reasoningEffort: ob.reasoningEffort,
          httpProxy: ob.httpProxy,
          noProxy: ob.noProxy,
          apiKeyMasked: ob.apiKeyMasked,
          savedKeyMasks: ob.savedKeyMasks,
          envFile: ob.envFile,
          presets: PROVIDER_PRESETS,
          supportedApis: [...VALID_PROVIDER_APIS],
          supportedReasoningEfforts: [...VALID_REASONING_EFFORTS],
          platform: process.platform,
          hasGit: hasGit(),
          desktopMode: process.env.DSH_SUPERAGENT_DESKTOP === '1',
          logFile: process.env.DSH_SUPERAGENT_LOG_FILE || '',
          dataDir: process.env.DSH_SUPERAGENT_DATA_DIR?.trim() || stateDir,
          stateDir,
        })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          provider?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown; model?: unknown
          reasoningEffort?: unknown; httpProxy?: unknown; noProxy?: unknown; clearApiKey?: unknown
        }
        const rawProv = String(body.provider ?? '').trim().toLowerCase()
        const provider = PROVIDER_PRESETS[rawProv] ? rawProv : 'custom'
        const spec = PROVIDER_PRESETS[provider]!
        const envMap = parseEnvMap(envFilePath())
        for (const key of [...envMap.keys()]) {
          if (isForbiddenDotEnvKey(key)) envMap.delete(key)
        }
        for (const stale of ['SUPERAGENT_BASE_URL', 'SUPERAGENT_API_KEY']) {
          envMap.delete(stale)
        }
        if (body.clearApiKey === true) {
          envMap.delete(spec.envKey)
          if (spec.customEnvKey) envMap.delete(spec.customEnvKey)
          clearShadowingCredentialRef([spec.envKey, ...(spec.customEnvKey ? [spec.customEnvKey] : [])])
          const lines = ['# Managed by Superagent Studio onboarding']
          for (const [k, v] of envMap.entries()) {
            const safeVal = /[\s#"\\']/.test(v) ? JSON.stringify(v) : v
            lines.push(`${k}=${safeVal}`)
          }
          writeTextAtomic(file, lines.join('\n') + '\n', 0o600)
          const updated = readOnboardingSummary()
          bumpStateRev()
          return {
            ok: true,
            cleared: true,
            envFile: file,
            provider,
            api: updated.api,
            reasoningEffort: updated.reasoningEffort,
            configured: updated.configured,
            apiKeyMasked: updated.apiKeyMasked,
            savedKeyMasks: updated.savedKeyMasks,
            desktopMode: process.env.DSH_SUPERAGENT_DESKTOP === '1',
            restartHint: '已清除当前服务商的本地 API Key。',
          }
        }
        const rawApi = body.api !== undefined ? String(body.api ?? '').trim() : ''
        if (rawApi && !VALID_PROVIDER_APIS.has(rawApi)) {
          throw new Error('不支持的接口协议，仅支持 openai-completions、openai-responses、anthropic-messages 或 google-generative-ai')
        }
        const api = rawApi || spec.api
        const rawEffort = body.reasoningEffort !== undefined ? String(body.reasoningEffort ?? '').trim().toLowerCase() : undefined
        if (rawEffort && !VALID_REASONING_EFFORTS.has(rawEffort)) {
          throw new Error('不支持的思考强度，仅支持 off、minimal、low、medium、high、xhigh 或 max')
        }
        let baseUrl = String(body.baseUrl ?? '').trim()
        if (baseUrl) {
          let parsedUrl: URL
          try { parsedUrl = new URL(baseUrl) } catch { throw new Error('接口地址格式无效，请填写完整的 http:// 或 https:// 地址') }
          if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.username || parsedUrl.password) {
            throw new Error('接口地址仅支持不带凭据的 http:// 或 https://')
          }
          baseUrl = parsedUrl.toString().replace(/\/+$/, '')
        }
        let httpProxy: string | undefined
        if (body.httpProxy !== undefined) {
          const rawProxy = String(body.httpProxy ?? '').trim()
          if (rawProxy) {
            let parsedProxy: URL
            try { parsedProxy = new URL(rawProxy) } catch { throw new Error('代理地址格式无效，请填写如 http://127.0.0.1:7890 的完整地址') }
            if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsedProxy.protocol)) {
              throw new Error('代理地址仅支持 http://、https://、socks5:// 或 socks5h://')
            }
            httpProxy = parsedProxy.toString().replace(/\/+$/, '')
          } else {
            httpProxy = ''
          }
        }
        const noProxy = body.noProxy !== undefined
          ? String(body.noProxy ?? '').replace(/[\r\n]+/g, ',').split(',').map(s => s.trim()).filter(Boolean).join(',')
          : undefined
        const apiKey = String(body.apiKey ?? '').trim()
        const model = String(body.model ?? '').trim()
        const isCustomDeepSeek = provider === 'deepseek' && Boolean(baseUrl) && !/^https:\/\/api\.deepseek\.com(\/|$)/i.test(baseUrl)
        const keyTarget = isCustomDeepSeek && spec.customEnvKey ? spec.customEnvKey : spec.envKey
        const existingProviderKey = savedKeyForProvider(envMap, provider, baseUrl)
          || (!spec.keyOptional ? (process.env[spec.envKey] || '') : '')
        if (!spec.keyOptional && !apiKey && !existingProviderKey) {
          throw new Error('请先填写 API Key（留空仅在当前服务商已保存过密钥时可用）')
        }
        envMap.set('SUPERAGENT_PROVIDER', provider)
        if (api && api !== spec.api) envMap.set('SUPERAGENT_PROVIDER_API', api)
        else if (rawApi) envMap.set('SUPERAGENT_PROVIDER_API', api)
        else envMap.delete('SUPERAGENT_PROVIDER_API')
        if (baseUrl) envMap.set(spec.urlKey, baseUrl)
        else envMap.delete(spec.urlKey)
        if (apiKey) {
          envMap.set(keyTarget, apiKey)
          // Clear any shadowing entry in `$DSH_HOME/.credentials.yaml` so the newly saved key takes effect immediately after restart.
          clearShadowingCredentialRef([keyTarget, spec.envKey, ...(spec.customEnvKey ? [spec.customEnvKey] : [])])
        } else if (spec.keyOptional && !envMap.get(keyTarget)) {
          envMap.set(keyTarget, 'ollama')
        }
        if (model) envMap.set('SUPERAGENT_DEFAULT_MODEL', model)
        else envMap.delete('SUPERAGENT_DEFAULT_MODEL')
        if (rawEffort !== undefined) {
          if (rawEffort) envMap.set('SUPERAGENT_REASONING_EFFORT', rawEffort)
          else envMap.delete('SUPERAGENT_REASONING_EFFORT')
        }
        if (httpProxy !== undefined) {
          if (httpProxy) envMap.set('SUPERAGENT_HTTP_PROXY', httpProxy)
          else envMap.delete('SUPERAGENT_HTTP_PROXY')
        }
        if (noProxy !== undefined) {
          if (noProxy) envMap.set('SUPERAGENT_NO_PROXY', noProxy)
          else envMap.delete('SUPERAGENT_NO_PROXY')
        }
        const lines = ['# Managed by Superagent Studio onboarding']
        for (const [k, v] of envMap.entries()) {
          const safeVal = /[\s#"\\']/.test(v) ? JSON.stringify(v) : v
          lines.push(`${k}=${safeVal}`)
        }
        writeTextAtomic(file, lines.join('\n') + '\n', 0o600)
        const updated = readOnboardingSummary()
        bumpStateRev()
        return {
          ok: true, envFile: file, provider, api: updated.api,
          reasoningEffort: updated.reasoningEffort,
          configured: updated.configured,
          apiKeyMasked: updated.apiKeyMasked,
          savedKeyMasks: updated.savedKeyMasks,
          desktopMode: process.env.DSH_SUPERAGENT_DESKTOP === '1',
          restartHint: process.env.DSH_SUPERAGENT_DESKTOP === '1'
            ? '配置已保存！点击「立即重启引擎生效」即可热重载模型配置。'
            : '配置已写入本地配置文件（命令行模式请重启 dsh 服务使新配置生效）。',
        }
      })
    },
  }), 'concierge: onboarding')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/onboarding/test',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as {
          provider?: unknown; api?: unknown; baseUrl?: unknown; apiKey?: unknown; model?: unknown
          httpProxy?: unknown; noProxy?: unknown
        }
        const rawProv = String(body.provider ?? '').trim().toLowerCase()
        const provider = PROVIDER_PRESETS[rawProv] ? rawProv : 'custom'
        const spec = PROVIDER_PRESETS[provider]!
        const envMap = parseEnvMap(envFilePath())
        const saved = readOnboardingSummary()
        // The wizard tests a form that may not be saved yet: an explicitly supplied field (including `''`, which
        // means the user cleared it) wins over the saved value, while `undefined` falls back to what is on disk.
        const effectiveHttpProxy = body.httpProxy !== undefined
          ? String(body.httpProxy ?? '').trim()
          : saved.httpProxy
        const effectiveNoProxy = body.noProxy !== undefined
          ? String(body.noProxy ?? '').replace(/[\r\n]+/g, ',').split(',').map(s => s.trim()).filter(Boolean).join(',')
          : saved.noProxy
        if (effectiveHttpProxy) {
          if (/[\u0000-\u001f\u007f]/.test(effectiveHttpProxy)) {
            return { ok: false, latencyMs: 0, models: [], detail: '代理地址格式无效，请填写如 http://127.0.0.1:7890 的完整地址' }
          }
          let parsedProxy: URL
          try { parsedProxy = new URL(effectiveHttpProxy) } catch {
            return { ok: false, latencyMs: 0, models: [], detail: '代理地址格式无效，请填写如 http://127.0.0.1:7890 的完整地址' }
          }
          if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
            return { ok: false, latencyMs: 0, models: [], detail: '代理地址仅支持 http:// 或 https:// 协议' }
          }
        }
        const rawApi = String(body.api ?? '').trim()
        const api = VALID_PROVIDER_APIS.has(rawApi)
          ? rawApi
          : (saved.provider === provider ? saved.api : spec.api)
        const provSavedUrl = envMap.get(spec.urlKey) || (spec.legacyUrlKey ? envMap.get(spec.legacyUrlKey) : '') || ''
        const savedNormUrl = (provSavedUrl || spec.defaultUrl).replace(/\/+$/, '')
        const requestedUrl = String(body.baseUrl ?? '').trim()
        const baseUrl = (requestedUrl || provSavedUrl || spec.defaultUrl).replace(/\/+$/, '')
        let parsedUrl: URL
        try { parsedUrl = new URL(baseUrl) } catch { return { ok: false, latencyMs: 0, models: [], detail: '接口地址格式无效，必须以 http:// 或 https:// 开头' } }
        if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.username || parsedUrl.password) {
          return { ok: false, latencyMs: 0, models: [], detail: '接口地址仅支持不带凭据的 http:// 或 https:// 协议' }
        }
        const suppliedKey = String(body.apiKey ?? '').trim()
        const provSavedKey = savedKeyForProvider(envMap, provider, baseUrl) || (saved.provider === provider ? saved.apiKey : '')
        // Security boundary: NEVER send stored key to a caller-supplied arbitrary `baseUrl` (prevents API key exfiltration + SSRF).
        const canReuseSavedKey = !suppliedKey && Boolean(provSavedKey)
          && (baseUrl.toLowerCase() === savedNormUrl.toLowerCase() || baseUrl.toLowerCase() === spec.defaultUrl.replace(/\/+$/, '').toLowerCase())
        const apiKey = suppliedKey || (canReuseSavedKey ? provSavedKey : '') || (spec.keyOptional ? 'ollama' : '')
        if (!apiKey) {
          const detail = !suppliedKey && Boolean(provSavedKey) && requestedUrl && !canReuseSavedKey
            ? '修改了自定义接口地址时请重新填写 API Key（出于安全原因，不会将已保存的密钥发送到新地址）'
            : '请先填写 API Key 再测试连通性'
          return { ok: false, latencyMs: 0, models: [], detail }
        }
        // The wizard can save a proxy, but Node's `fetch()` ignores `HTTP_PROXY` unless the process was started with
        // `NODE_USE_ENV_PROXY=1`. Install the proxy from the effective form/saved values for this probe only, so the
        // test uses the same route the engine will and the global dispatcher is restored right afterwards. The proxy
        // usually only exists in `studio.env`, not in `process.env`, so it has to be passed in explicitly.
        const probeEnv: Record<string, string | undefined> = { ...process.env }
        if (effectiveHttpProxy) {
          probeEnv.HTTPS_PROXY = effectiveHttpProxy
          probeEnv.HTTP_PROXY = effectiveHttpProxy
          probeEnv.https_proxy = effectiveHttpProxy
          probeEnv.http_proxy = effectiveHttpProxy
        }
        const combinedNoProxy = [effectiveNoProxy, process.env.NO_PROXY, process.env.no_proxy]
          .filter((part): part is string => Boolean(part))
          .join(',')
        if (combinedNoProxy) {
          probeEnv.NO_PROXY = combinedNoProxy
          probeEnv.no_proxy = combinedNoProxy
        }
        const installedProxy = installEnvProxy(probeEnv)
        const started = Date.now()
        const extractModelIds = (payload: unknown): string[] => {
          if (!payload || typeof payload !== 'object') return []
          const obj = payload as { data?: unknown; models?: unknown }
          const rawList = Array.isArray(obj.data) ? obj.data : (Array.isArray(obj.models) ? obj.models : [])
          const seen = new Set<string>()
          const ids: string[] = []
          for (const item of rawList) {
            const rawId = typeof item === 'string'
              ? item.trim()
              : (item && typeof item === 'object'
                ? String((item as { id?: unknown; name?: unknown; model?: unknown }).id
                  ?? (item as { name?: unknown }).name
                  ?? (item as { model?: unknown }).model
                  ?? '').trim()
                : '')
            const id = api === 'google-generative-ai' ? rawId.replace(/^models\//i, '') : rawId
            if (!id || seen.has(id)) continue
            seen.add(id)
            ids.push(id)
          }
          return ids.sort((a, b) => a.localeCompare(b)).slice(0, 300)
        }
        try {
          const probeTarget = api === 'anthropic-messages'
            ? {
                url: `${baseUrl.replace(/\/v1$/i, '')}/v1/models`,
                headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', accept: 'application/json' } as Record<string, string>,
              }
            : api === 'google-generative-ai'
              ? {
                  url: `${baseUrl}/models`,
                  headers: { 'x-goog-api-key': apiKey, accept: 'application/json' } as Record<string, string>,
                }
              : {
                  url: `${baseUrl}/models`,
                  headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } as Record<string, string>,
                }
          let r = await fetch(probeTarget.url, {
            method: 'GET',
            headers: probeTarget.headers,
            signal: AbortSignal.timeout(8000),
          })
          let j: unknown = r.ok ? await r.json().catch(() => ({})) : null
          let models = r.ok ? extractModelIds(j) : []
          // Ollama fallback: native `/api/tags` when `/v1/models` returns empty or 404.
          if (provider === 'ollama' && (!r.ok || models.length === 0)) {
            const ollamaTagsUrl = `${baseUrl.replace(/\/v1$/i, '')}/api/tags`
            const r2 = await fetch(ollamaTagsUrl, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) }).catch(() => null)
            if (r2?.ok) {
              r = r2
              j = await r2.json().catch(() => ({}))
              models = extractModelIds(j)
            }
          }
          const latencyMs = Date.now() - started
          if (r.ok) {
            const count = models.length
            return {
              ok: true,
              status: r.status,
              latencyMs,
              modelsCount: count,
              models,
              detail: `连接成功（${latencyMs}ms${count > 0 ? ` · 已获取 ${count} 个可用模型` : ' · 接口未返回模型列表，可手动填写模型名'}）`,
            }
          }
          const errText = await r.text().catch(() => '')
          const hint = r.status === 401
            ? 'API Key 无效、格式有误或已过期（HTTP 401）。请检查是否复制完整、没有多余空格，或到官网重新生成。'
            : r.status === 402
              ? '账户余额不足（HTTP 402）。请先前往服务商官网充值（通常充几元即可用很久）后再测试。'
              : r.status === 403
                ? '当前 Key 无权访问此接口或所在网络区域受限（HTTP 403）。请检查 Key 权限或网络代理设置。'
                : r.status === 404
                  ? '接口地址不支持 /models（HTTP 404）。请展开「高级设置」确认 Base URL 是否正确（通常以 /v1 结尾）。'
                  : r.status === 429
                    ? '请求过于频繁或额度已达上限（HTTP 429）。请稍等几秒后重试，或检查账户配额。'
                    : r.status >= 500
                      ? `服务商服务器暂时繁忙或不可用（HTTP ${r.status}），请稍后重试。`
                      : `连接返回 HTTP ${r.status}${errText ? '：' + errText.slice(0, 120) : ''}`
          return { ok: false, status: r.status, latencyMs, models: [], detail: hint }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const causeCode = (err as { cause?: { code?: string }; code?: string })?.cause?.code ?? (err as { code?: string })?.code ?? ''
          const name = err instanceof Error ? err.name : ''
          let detail: string
          if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|ETIMEDOUT/i.test(msg + ' ' + causeCode)) {
            detail = '连接超时（8 秒未响应）。请检查网络连接；如果访问海外服务（OpenAI / Claude / Gemini），请展开「高级设置」填写本地代理地址。'
          } else if (/ECONNREFUSED/i.test(msg + ' ' + causeCode)) {
            detail = provider === 'ollama'
              ? '无法连接本地 Ollama（连接被拒绝）。请先确认电脑上的 Ollama 程序已经启动。'
              : `连接被拒绝（${baseUrl}）。请检查服务地址是否填对，或本地代理端口是否已开启。`
          } else if (/ENOTFOUND|EAI_AGAIN/i.test(msg + ' ' + causeCode)) {
            detail = '无法解析服务商域名，请检查电脑是否联网，或检查接口地址是否拼写有误。'
          } else if (/ECONNRESET|UND_ERR_SOCKET/i.test(msg + ' ' + causeCode)) {
            detail = '网络连接被中途断开，请检查网络环境、防火墙或代理设置后重试。'
          } else {
            detail = `无法连接 ${baseUrl}，请检查网络或代理设置（${msg}）`
          }
          return { ok: false, latencyMs: Date.now() - started, models: [], detail }
        } finally {
          installedProxy.restore()
        }
      })
    },
  }), 'concierge: onboarding test')

  return { readOnboardingSummary, envFilePath, parseEnvMap, PROVIDER_PRESETS }
}
export type EnvApi = ReturnType<typeof registerEnv>
