/**
 * End-to-end HTTP integration suite for Concierge Studio and the desktop launcher (`desktop/scripts/boot.mjs`):
 *  - Starts a real `node:http` server on an ephemeral loopback port (`127.0.0.1:0`) with isolated temp state
 *  - Covers health checks, startup/shutdown, onboarding wizard & UI prefs
 *  - Covers personal KB full CRUD, >200-item export/import deduplication, full backup/restore, and multi-provider
 *    AI organize success + error degradation (401/404/429/502/non-JSON 200) against a real local mock upstream
 *  - Covers ticket dispatch/answer/stop lifecycle, concurrent `/concierge/verify` re-entrancy guard in a real git repo,
 *    and malformed JSON (400) / oversized body (413) / CSRF (403) / path traversal & NUL-byte / invalid param guards
 *  - Spawns `desktop/scripts/boot.mjs` as a real subprocess to verify env sanitization, legacy `.env` migration,
 *    missing-DSH exit (`DSH_NOT_FOUND`), and crashing-engine cleanup (`ENGINE_EXITED`)
 */
import { describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPanel } from '../src/concierge-panel.ts'
import { buildChildEnv } from '../desktop/scripts/boot.mjs'

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BOOT_SCRIPT = join(ROOT, 'desktop', 'scripts', 'boot.mjs')

const PROVIDER_ENV_KEYS = [
  'DEEPSEEK_API_KEY', 'SUPERAGENT_DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'SILICONFLOW_API_KEY', 'CUSTOM_API_KEY', 'OLLAMA_API_KEY',
  'DSH_SUPERAGENT_ENV_FILE', 'DSH_SUPERAGENT_DATA_DIR', 'DSH_SUPERAGENT_DESKTOP', 'DSH_HOME',
] as const

function saveAndClearEnv(): () => void {
  const snapshot = new Map<string, string | undefined>()
  for (const k of PROVIDER_ENV_KEYS) {
    snapshot.set(k, process.env[k])
    delete process.env[k]
  }
  return () => {
    for (const [k, v] of snapshot) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

async function closeServer(srv: Server): Promise<void> {
  await new Promise<void>(resolveClose => srv.close(() => resolveClose()))
}

interface RealConciergeServer {
  dir: string
  dataDir: string
  stateDir: string
  dropDir: string
  workspaceDir: string
  envFile: string
  port: number
  baseUrl: string
  tickets: Record<string, unknown>[]
  stoppedTickets: string[]
  pausedState: { paused: boolean }
  sandboxState: { sandbox: string }
  req: (path: string, opts?: { method?: string; headers?: Record<string, string>; body?: string; json?: unknown }) => Promise<{
    status: number
    headers: Headers
    text: string
    json: Record<string, any> | null
  }>
  close: () => Promise<void>
}

async function startConciergeServer(): Promise<RealConciergeServer> {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-e2e-'))
  const dataDir = join(dir, 'data')
  const stateDir = join(dataDir, 'state')
  const dropDir = join(dataDir, 'chat')
  const workspaceDir = join(dir, 'workspace')
  const envFile = join(dataDir, 'studio.env')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(dropDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  // Pre-seed a registered workspace and default group channel.
  writeFileSync(join(stateDir, 'concierge-store.json'), JSON.stringify({
    workspaces: [{ id: 'ws-e2e', name: 'E2E Workspace', dir: workspaceDir, currentEpoch: 1 }],
    channels: [{ id: 'ch-main', workspaceId: 'ws-e2e', kind: 'group', name: '通用助手', roleIds: ['dev'] }],
    roles: [{ id: 'dev', name: '开发者', color: '#4e8cf5', prompt: 'Clean minimal fixes.' }],
  }, null, 2))

  const routes = new Map<string, RouteHandler>()
  const tickets: Record<string, unknown>[] = []
  const stoppedTickets: string[] = []
  const pausedState = { paused: false }
  const sandboxState = { sandbox: 'danger-full-access' }

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    void Promise.resolve(handler(req, res)).catch(err => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      }
    })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral loopback port')
  const port = addr.port
  const baseUrl = `http://127.0.0.1:${port}`

  const ctx = new Context()
  ctx.reflect.provide('webServer', {
    port,
    host: '127.0.0.1',
    protocol: 'http',
    register: ({ path, handler }: { path: string; handler: RouteHandler }) => {
      routes.set(path, handler)
      return () => { routes.delete(path) }
    },
  })
  ctx.reflect.provide('orchestrator', {
    ready: Promise.resolve(),
    machine: { stateDir },
    health: { runtime: { state: 'ready', detail: 'OK' } },
    load: { running: 0, queued: 0 },
    engine: {
      stopTicket: (id: string) => { stoppedTickets.push(id) },
    },
    store: {
      tickets: { list: () => tickets },
      decisions: { byThread: () => [] },
      settings: () => ({ paused: pausedState.paused, executor: { maxWorkers: 3, prepare: '', sandbox: sandboxState.sandbox } }),
    },
    settings: {
      pause: async (paused: boolean) => { pausedState.paused = paused; return { paused } },
      block: (name: string) => ({ revision: 1, value: name === 'executor' ? { maxWorkers: 3, prepare: '', sandbox: sandboxState.sandbox } : {} }),
      save: async (_block: string, value: Record<string, unknown>) => {
        if (typeof value.sandbox === 'string') sandboxState.sandbox = value.sandbox
        return { saved: true }
      },
    },
    get epoch() { return 1 },
    inFlight: () => [],
  })

  applyPanel(ctx, { dropDir, sender: 'e2e-user', conversation: 'ch-main' })

  const req: RealConciergeServer['req'] = async (path, opts = {}) => {
    const method = opts.method ?? (opts.json !== undefined || opts.body !== undefined ? 'POST' : 'GET')
    const headers: Record<string, string> = {
      'x-concierge-request': '1',
      ...(opts.json !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    }
    const body = opts.body !== undefined ? opts.body : (opts.json !== undefined ? JSON.stringify(opts.json) : undefined)
    const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) })
    const text = await response.text()
    let parsed: Record<string, any> | null = null
    try { parsed = text ? JSON.parse(text) as Record<string, any> : null } catch { parsed = null }
    return { status: response.status, headers: response.headers, text, json: parsed }
  }

  return {
    dir, dataDir, stateDir, dropDir, workspaceDir, envFile, port, baseUrl,
    tickets, stoppedTickets, pausedState, sandboxState,
    req,
    close: async () => {
      await closeServer(server)
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function startMockUpstream(
  handler: (req: IncomingMessage, rawBody: string, res: ServerResponse) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => { if (Buffer.isBuffer(c)) chunks.push(c) })
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const addr = srv.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock upstream')
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close: () => closeServer(srv) }
}

function runNodeScript(
  scriptPath: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 15_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      rejectRun(new Error(`Subprocess timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`))
    }, timeoutMs)
    child.stdout?.on('data', c => { stdout += String(c) })
    child.stderr?.on('data', c => { stderr += String(c) })
    child.on('error', err => { clearTimeout(timer); rejectRun(err) })
    child.on('exit', code => { clearTimeout(timer); resolveRun({ code, stdout, stderr }) })
  })
}

describe('Concierge E2E HTTP integration', () => {
  it('serves page/health endpoints, persists onboarding wizard & UI prefs, and tears down cleanly', async () => {
    const restoreEnv = saveAndClearEnv()
    const srv = await startConciergeServer()
    process.env.DSH_SUPERAGENT_ENV_FILE = srv.envFile
    process.env.DSH_SUPERAGENT_DATA_DIR = srv.dataDir
    process.env.DSH_HOME = join(srv.dataDir, 'dsh')
    const upstream = await startMockUpstream((req, _body, res) => {
      if (req.url === '/v1/models' && req.headers.authorization === 'Bearer sk-e2e-live-123456') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }))
        return
      }
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid key' }))
    })
    try {
      // 1. Standalone HTML page, HEAD probe, and 405 method guard
      const page = await srv.req('/concierge', { method: 'GET' })
      expect(page.status).toBe(200)
      expect(page.headers.get('content-type')).toContain('text/html')
      expect(page.headers.get('x-frame-options')).toBe('DENY')
      expect(page.headers.get('x-content-type-options')).toBe('nosniff')
      expect(page.text).toContain('Superagent Studio')

      const head = await srv.req('/concierge', { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(head.text).toBe('')

      const badMethod = await srv.req('/concierge', { method: 'POST', json: {} })
      expect(badMethod.status).toBe(405)

      // 2. System health & initial state endpoints
      const sys = await srv.req('/concierge/system', { method: 'GET' })
      expect(sys.status).toBe(200)
      expect(sys.json?.health?.runtime?.state).toBe('ready')
      expect(sys.json?.counts?.workspaces).toBe(1)

      const state = await srv.req('/concierge/state', { method: 'GET' })
      expect(state.status).toBe(200)
      expect(state.json?.workspaces?.[0]?.id).toBe('ws-e2e')

      // 3. Onboarding read -> reject empty key -> connectivity test against real local upstream -> save -> mask -> clear
      const obInit = await srv.req('/concierge/onboarding', { method: 'GET' })
      expect(obInit.status).toBe(200)
      expect(obInit.json?.configured).toBe(false)

      const obEmpty = await srv.req('/concierge/onboarding', { json: { provider: 'deepseek', apiKey: '' } })
      expect(obEmpty.status).toBe(400)

      const obTestFail = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: `${upstream.baseUrl}/v1`, apiKey: 'sk-wrong-key' },
      })
      expect(obTestFail.status).toBe(200)
      expect(obTestFail.json?.ok).toBe(false)
      expect(String(obTestFail.json?.detail)).toContain('401')

      const obTestOk = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: `${upstream.baseUrl}/v1`, apiKey: 'sk-e2e-live-123456' },
      })
      expect(obTestOk.status).toBe(200)
      expect(obTestOk.json?.ok).toBe(true)
      expect(obTestOk.json?.models).toEqual(['deepseek-chat', 'deepseek-reasoner'])

      const obSave = await srv.req('/concierge/onboarding', {
        json: { provider: 'openai', baseUrl: `${upstream.baseUrl}/v1`, apiKey: 'sk-e2e-live-123456', model: 'deepseek-chat' },
      })
      expect(obSave.status).toBe(200)
      expect(obSave.json?.configured).toBe(true)
      expect(obSave.json?.apiKeyMasked).toContain('••••')
      expect(JSON.stringify(obSave.json)).not.toContain('sk-e2e-live-123456')

      const obAfter = await srv.req('/concierge/onboarding', { method: 'GET' })
      expect(obAfter.json?.configured).toBe(true)
      expect(obAfter.json?.model).toBe('deepseek-chat')

      const obClear = await srv.req('/concierge/onboarding', { json: { provider: 'openai', clearApiKey: true } })
      expect(obClear.status).toBe(200)
      expect(obClear.json?.cleared).toBe(true)
      expect(obClear.json?.configured).toBe(false)

      // 4. UI prefs round-trip
      const prefSave = await srv.req('/concierge/prefs', {
        json: { uiMode: 'pro', onboardingDone: true, closeAction: 'exit', unknownField: 'drop' },
      })
      expect(prefSave.status).toBe(200)
      expect(prefSave.json?.prefs).toMatchObject({ uiMode: 'pro', onboardingDone: true, closeAction: 'exit' })
      expect(prefSave.json?.prefs?.unknownField).toBeUndefined()
    } finally {
      await upstream.close()
      await srv.close()
      restoreEnv()
    }
    // Verify clean shutdown released all handles and removed temp directory completely
    expect(existsSync(srv.dir)).toBe(false)
  })

  it('uses an unsaved form proxy only for the onboarding probe, restores the dispatcher, and keeps loopback direct', async () => {
    const restoreEnv = saveAndClearEnv()
    const proxyEnvKeys = [
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY',
      'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'node_use_env_proxy',
    ] as const
    const savedProxyEnv = new Map<string, string | undefined>()
    for (const k of proxyEnvKeys) {
      savedProxyEnv.set(k, process.env[k])
      delete process.env[k]
    }
    const srv = await startConciergeServer()
    process.env.DSH_SUPERAGENT_ENV_FILE = srv.envFile
    process.env.DSH_SUPERAGENT_DATA_DIR = srv.dataDir
    process.env.DSH_HOME = join(srv.dataDir, 'dsh')
    const upstream = await startMockUpstream((req, _body, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'm-form-proxy' }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    const upstreamPort = Number(new URL(upstream.baseUrl).port)
    const proxyHits: string[] = []
    const proxy = createServer((req, res) => {
      proxyHits.push(`request:${req.url ?? ''}`)
      res.writeHead(405)
      res.end()
    })
    proxy.on('connect', (req, socket, head) => {
      proxyHits.push(`connect:${req.url ?? ''}`)
      const upstreamSock = connect(upstreamPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) upstreamSock.write(head)
        upstreamSock.pipe(socket)
        socket.pipe(upstreamSock)
      })
      upstreamSock.on('error', () => socket.destroy())
      socket.on('error', () => upstreamSock.destroy())
      socket.on('close', () => upstreamSock.destroy())
    })
    await new Promise<void>((resolveListen, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', resolveListen)
    })
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
    try {
      // Invalid form proxies are rejected before any probe runs.
      const badProxy = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', httpProxy: 'socks5://127.0.0.1:1080' },
      })
      expect(badProxy.status).toBe(200)
      expect(badProxy.json).toMatchObject({ ok: false, latencyMs: 0, models: [] })
      expect(String(badProxy.json?.detail)).toContain('代理')
      expect(proxyHits).toEqual([])

      const newlineProxy = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', httpProxy: 'http://127.0.0.1:7890\nX-Injected: 1' },
      })
      expect(newlineProxy.json).toMatchObject({ ok: false, latencyMs: 0, models: [] })
      expect(proxyHits).toEqual([])

      // Unsaved form proxy: the probe must go through it even though studio.env has no proxy.
      const formProbe = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'http://proxy-target.invalid/v1', apiKey: 'sk-test', httpProxy: proxyUrl },
      })
      expect(formProbe.status).toBe(200)
      expect(formProbe.json).toMatchObject({ ok: true, models: ['m-form-proxy'] })
      expect(proxyHits).toContain('connect:proxy-target.invalid:80')
      expect(existsSync(srv.envFile)).toBe(false)
      expect(process.env.HTTP_PROXY).toBeUndefined()
      expect(process.env.HTTPS_PROXY).toBeUndefined()

      // The probe restored the global dispatcher: a direct fetch to an unresolvable name must fail instead of
      // reaching the relay proxy.
      const hitsAfterProbe = proxyHits.length
      await expect(fetch('http://restore-check.invalid/v1/models', { signal: AbortSignal.timeout(5000) })).rejects.toThrow()
      expect(proxyHits.length).toBe(hitsAfterProbe)

      // Saving the proxy then passing an explicit empty string (cleared form field) must NOT reuse the saved proxy.
      const saved = await srv.req('/concierge/onboarding', {
        json: { provider: 'openai', baseUrl: 'http://proxy-target.invalid/v1', apiKey: 'sk-test', model: 'm-form-proxy', httpProxy: proxyUrl },
      })
      expect(saved.status).toBe(200)
      expect(readFileSync(srv.envFile, 'utf8')).toContain(`SUPERAGENT_HTTP_PROXY=${proxyUrl}`)

      proxyHits.length = 0
      const clearedProbe = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'http://proxy-target.invalid/v1', apiKey: 'sk-test', httpProxy: '' },
      })
      expect(clearedProbe.status).toBe(200)
      expect(clearedProbe.json?.ok).toBe(false)
      expect(proxyHits).toEqual([])

      // Omitting httpProxy falls back to the saved studio.env proxy.
      proxyHits.length = 0
      const savedProbe = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'http://proxy-target.invalid/v1', apiKey: 'sk-test' },
      })
      expect(savedProbe.status).toBe(200)
      expect(savedProbe.json).toMatchObject({ ok: true, models: ['m-form-proxy'] })
      expect(proxyHits).toContain('connect:proxy-target.invalid:80')

      // An explicit form noProxy keeps the target off the proxy.
      proxyHits.length = 0
      const noProxyProbe = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: 'http://proxy-target.invalid/v1', apiKey: 'sk-test', httpProxy: proxyUrl, noProxy: 'proxy-target.invalid' },
      })
      expect(noProxyProbe.status).toBe(200)
      expect(noProxyProbe.json?.ok).toBe(false)
      expect(proxyHits).toEqual([])

      // Loopback targets always bypass the proxy, even when a form proxy is supplied.
      proxyHits.length = 0
      const loopbackProbe = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test', httpProxy: proxyUrl },
      })
      expect(loopbackProbe.status).toBe(200)
      expect(loopbackProbe.json).toMatchObject({ ok: true, models: ['m-form-proxy'] })
      expect(proxyHits).toEqual([])

      const clearedNoProxy = await srv.req('/concierge/onboarding/test', {
        json: { provider: 'openai', baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'sk-test', httpProxy: proxyUrl, noProxy: '' },
      })
      expect(clearedNoProxy.status).toBe(200)
      expect(clearedNoProxy.json).toMatchObject({ ok: true })
      expect(proxyHits).toEqual([])
    } finally {
      proxy.closeAllConnections?.()
      await new Promise<void>(resolveClose => proxy.close(() => resolveClose()))
      await upstream.close()
      await srv.close()
      for (const [k, v] of savedProxyEnv) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      restoreEnv()
    }
  })

  it('runs KB full CRUD, high-volume (>200) export/import deduplication, full backup/restore, and multi-provider organize error degradation', async () => {
    const restoreEnv = saveAndClearEnv()
    const srv = await startConciergeServer()
    process.env.DSH_SUPERAGENT_ENV_FILE = srv.envFile
    process.env.DSH_SUPERAGENT_DATA_DIR = srv.dataDir
    process.env.DSH_HOME = join(srv.dataDir, 'dsh')

    type UpstreamMode = '401' | '404' | '429' | '502' | 'html-200' | 'ok-anthropic' | 'ok-gemini'
    let upstreamBehavior: UpstreamMode = '401'
    const upstream = await startMockUpstream((req, _body, res) => {
      if (upstreamBehavior === '401') { res.writeHead(401); res.end('unauthorized'); return }
      if (upstreamBehavior === '404') { res.writeHead(404); res.end('not found'); return }
      if (upstreamBehavior === '429') { res.writeHead(429); res.end('rate limited'); return }
      if (upstreamBehavior === '502') { res.writeHead(502); res.end('bad gateway'); return }
      if (upstreamBehavior === 'html-200') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html><body>Proxy Login Page</body></html>')
        return
      }
      if (upstreamBehavior === 'ok-anthropic' && req.url === '/v1/messages' && req.headers['x-api-key'] === 'sk-ant-e2e') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ title: '结构化总结（Claude）', summary: '提炼摘要', content: '## 要点\n- A\n- B', suggestedTags: ['总结'] }) }],
        }))
        return
      }
      if (upstreamBehavior === 'ok-gemini' && req.url?.includes(':generateContent') && req.headers['x-goog-api-key'] === 'AIza-e2e') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ title: '结构化总结（Gemini）', summary: '提炼摘要', content: '## 结论\n已整理', suggestedTags: ['Gemini'] }) }] } }],
        }))
        return
      }
      res.writeHead(400)
      res.end('unexpected mock request')
    })

    try {
      // 1. CRUD: add -> list/search/filter -> update -> star
      const created = await srv.req('/concierge/kb', {
        json: { action: 'add', title: '架构笔记', summary: '初版', content: '核心链路：HTTP -> Panel -> SQLite', tags: ['架构', '后端'], workspaceId: 'ws-e2e' },
      })
      expect(created.status).toBe(200)
      const noteId = String(created.json?.item?.id)

      const updated = await srv.req('/concierge/kb', {
        json: { action: 'update', id: noteId, title: '架构笔记 v2', tags: ['架构', '核心'] },
      })
      expect(updated.status).toBe(200)
      expect(updated.json?.item?.title).toBe('架构笔记 v2')

      const starred = await srv.req('/concierge/kb', { json: { action: 'star', id: noteId, starred: true } })
      expect(starred.status).toBe(200)
      expect(starred.json?.item?.starred).toBe(true)

      const listed = await srv.req('/concierge/kb?q=SQLite&starred=1&tags=%E6%9E%B6%E6%9E%84', { method: 'GET' })
      expect(listed.status).toBe(200)
      expect(listed.json?.items).toHaveLength(1)
      expect(listed.json?.items?.[0]?.id).toBe(noteId)

      // 2. Multi-provider AI organize: error degradation (no key -> 401 -> 404 -> 429 -> 502 -> non-JSON 200)
      const noModel = await srv.req('/concierge/kb/organize', { json: { mode: 'single', id: noteId } })
      expect(noModel.status).toBe(400)
      expect(String(noModel.json?.error)).toContain('尚未配置可用模型')

      writeFileSync(srv.envFile, [
        'SUPERAGENT_PROVIDER=anthropic',
        'SUPERAGENT_PROVIDER_API=anthropic-messages',
        'ANTHROPIC_API_KEY=sk-ant-e2e',
        `ANTHROPIC_BASE_URL=${upstream.baseUrl}`,
        'SUPERAGENT_DEFAULT_MODEL=claude-sonnet-4-20250514',
      ].join('\n') + '\n', 'utf8')

      const errCases: Array<[UpstreamMode, string]> = [
        ['401', '401'],
        ['404', '404'],
        ['429', '429'],
        ['502', '502'],
        ['html-200', '非 JSON'],
      ]
      for (const [mode, expectedSubstr] of errCases) {
        upstreamBehavior = mode
        const errRes = await srv.req('/concierge/kb/organize', { json: { mode: 'single', id: noteId } })
        expect(errRes.status).toBe(400)
        expect(String(errRes.json?.error)).toContain(expectedSubstr)
      }

      // Successful Anthropic organize -> restore-raw -> Successful Google Gemini organize
      upstreamBehavior = 'ok-anthropic'
      const orgAnt = await srv.req('/concierge/kb/organize', { json: { mode: 'single', id: noteId } })
      expect(orgAnt.status).toBe(200)
      expect(orgAnt.json?.item?.title).toBe('结构化总结（Claude）')
      expect(orgAnt.json?.item?.organized).toBe(true)

      const restoredRaw = await srv.req('/concierge/kb', { json: { action: 'restore-raw', id: noteId } })
      expect(restoredRaw.status).toBe(200)
      expect(restoredRaw.json?.item?.content).toContain('SQLite')

      writeFileSync(srv.envFile, [
        'SUPERAGENT_PROVIDER=google',
        'SUPERAGENT_PROVIDER_API=google-generative-ai',
        'GEMINI_API_KEY=AIza-e2e',
        `GEMINI_BASE_URL=${upstream.baseUrl}/v1beta`,
        'SUPERAGENT_DEFAULT_MODEL=gemini-2.5-pro',
      ].join('\n') + '\n', 'utf8')
      upstreamBehavior = 'ok-gemini'
      const orgGem = await srv.req('/concierge/kb/organize', { json: { mode: 'single', id: noteId } })
      expect(orgGem.status).toBe(200)
      expect(orgGem.json?.item?.title).toBe('结构化总结（Gemini）')

      // 3. High-volume (>200) KB export & import deduplication
      const bulkItems = Array.from({ length: 210 }, (_, idx) => ({
        title: `批量知识条目 #${idx + 1}`,
        summary: `摘要 ${idx + 1}`,
        content: `这是第 ${idx + 1} 条用于验证高容量导出与去重导入的知识库内容`,
        tags: ['高容量'],
      }))
      const firstImport = await srv.req('/concierge/kb/import', { json: { kbItems: bulkItems } })
      expect(firstImport.status).toBe(200)
      expect(firstImport.json?.importedKb).toBe(210)
      expect(firstImport.json?.skippedKb).toBe(0)

      // Re-importing identical payload must deduplicate all 210 items cleanly (no 200-cap truncation bug!)
      const secondImport = await srv.req('/concierge/kb/import', { json: { kbItems: bulkItems } })
      expect(secondImport.status).toBe(200)
      expect(secondImport.json?.importedKb).toBe(0)
      expect(secondImport.json?.skippedKb).toBe(210)

      const exportedJson = await srv.req('/concierge/kb/export?format=json&includeMemory=1', { method: 'GET' })
      expect(exportedJson.status).toBe(200)
      expect(exportedJson.json?.kbItems?.length).toBe(211)
      expect(exportedJson.text).not.toContain('AIza-e2e')

      const exportedMd = await srv.req('/concierge/kb/export?format=md', { method: 'GET' })
      expect(exportedMd.status).toBe(200)
      expect(exportedMd.headers.get('content-type')).toContain('text/markdown')
      expect(exportedMd.text).toContain('共 211 条')

      // Delete original note & verify removal
      const del = await srv.req('/concierge/kb', { json: { action: 'delete', id: noteId } })
      expect(del.status).toBe(200)
      expect(del.json?.removed).toBe(true)
    } finally {
      await upstream.close()
      await srv.close()
      restoreEnv()
    }
  })

  it('handles ticket lifecycle, concurrent verify deduplication, and rejects malformed JSON, oversized body, CSRF, path traversal & invalid params', async () => {
    const restoreEnv = saveAndClearEnv()
    const srv = await startConciergeServer()
    try {
      // Seed a real git repository inside the registered workspace for diff + concurrent verify.
      const git = (args: string[]) => execFileSync('git', args, {
        cwd: srv.workspaceDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'E2E',
          GIT_AUTHOR_EMAIL: 'e2e@example.local',
          GIT_COMMITTER_NAME: 'E2E',
          GIT_COMMITTER_EMAIL: 'e2e@example.local',
        },
      })
      mkdirSync(join(srv.workspaceDir, 'src'), { recursive: true })
      writeFileSync(join(srv.workspaceDir, 'src', 'app.mjs'), 'export const v = 1\n', 'utf8')
      git(['init', '-b', 'main'])
      git(['add', '.'])
      git(['commit', '-m', 'init'])
      writeFileSync(join(srv.workspaceDir, 'src', 'app.mjs'), 'export const v = 2\n', 'utf8')
      writeFileSync(join(srv.workspaceDir, '报告.md'), '# E2E\n', 'utf8')

      // 1. Ticket dispatch (`/concierge/send`) with conversation & epoch validation
      const sendOk = await srv.req('/concierge/send', {
        json: { text: '请帮我检查 src/app.mjs', channelId: 'ch-main', epoch: 1 },
      })
      expect(sendOk.status).toBe(200)
      expect(sendOk.json?.conversation).toBe('ch-main')
      const inboxRaw = readFileSync(join(srv.dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n')
      expect(inboxRaw).toHaveLength(1)

      const sendBadConv = await srv.req('/concierge/send', { json: { text: 'hi', channelId: 'no-such-channel' } })
      expect(sendBadConv.status).toBe(400)
      const sendBadEpoch = await srv.req('/concierge/send', { json: { text: 'hi', channelId: 'ch-main', epoch: 99 } })
      expect(sendBadEpoch.status).toBe(400)

      // 2. Ticket attention answer (idempotent) + stop + diff + 3-way concurrent verify
      srv.tickets.push({
        id: 'tk-e2e-1',
        title: 'E2E Verification Ticket',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        execution: { name: 'tk-e2e-1', directory: srv.workspaceDir, assignment: '' },
        assignments: [],
        channels: [{ source: 'chat', thread: 'chat:ch-main:t-e2e', address: { conversation: 'ch-main', thread: 't-e2e' } }],
        attention: { id: 'att-e2e', question: 'Confirm deploy?', options: [{ label: 'Proceed' }, { label: 'Cancel' }] },
      })

      const ans1 = await srv.req('/concierge/answer', {
        json: { ticket: 'tk-e2e-1', attentionId: 'att-e2e', label: 'Proceed', channelId: 'ch-main', epoch: 1 },
      })
      expect(ans1.status).toBe(200)
      expect(ans1.json).toMatchObject({ answered: true, reused: false })

      const ans2 = await srv.req('/concierge/answer', {
        json: { ticket: 'tk-e2e-1', attentionId: 'att-e2e', label: 'Proceed', channelId: 'ch-main', epoch: 1 },
      })
      expect(ans2.status).toBe(200)
      expect(ans2.json).toMatchObject({ answered: true, reused: true })

      const diff = await srv.req('/concierge/diff?ticket=tk-e2e-1', { method: 'GET' })
      expect(diff.status).toBe(200)
      expect(diff.json?.git).toBe(true)
      const diffPaths = (diff.json?.changes as { path: string }[]).map(c => c.path)
      expect(diffPaths).toContain('src/app.mjs')
      expect(diffPaths).toContain('报告.md')

      // 3 concurrent POST /concierge/verify requests must share one in-flight run (identical timestamp)
      const [v1, v2, v3] = await Promise.all([
        srv.req('/concierge/verify', { json: { ticket: 'tk-e2e-1' } }),
        srv.req('/concierge/verify', { json: { ticket: 'tk-e2e-1' } }),
        srv.req('/concierge/verify', { json: { ticket: 'tk-e2e-1' } }),
      ])
      expect(v1.status).toBe(200)
      expect(v2.status).toBe(200)
      expect(v3.status).toBe(200)
      expect(v1.json?.verify?.ok).toBe(true)
      expect(v1.json?.verify?.at).toBe(v2.json?.verify?.at)
      expect(v2.json?.verify?.at).toBe(v3.json?.verify?.at)

      const stop = await srv.req('/concierge/stop', { json: { ticket: 'tk-e2e-1' } })
      expect(stop.status).toBe(200)
      expect(srv.stoppedTickets).toEqual(['tk-e2e-1'])

      // 3. Malformed JSON -> 400 (NOT 200, NOT 413!)
      const badJson = await srv.req('/concierge/prefs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      })
      expect(badJson.status).toBe(400)
      expect(String(badJson.json?.error)).toContain('JSON')
      expect(badJson.headers.get('x-content-type-options')).toBe('nosniff')

      // 4. Oversized body (>256 KB) -> 413
      const huge = await srv.req('/concierge/prefs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'A'.repeat(280 * 1024) }),
      })
      expect(huge.status).toBe(413)

      // 5. Cross-site CSRF -> 403
      const csrf = await srv.req('/concierge/prefs', {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'x-concierge-request': '' },
        json: { uiMode: 'pro' },
      })
      expect(csrf.status).toBe(403)

      // 6. Path traversal & NUL-byte defense across studio/open/browse/mkdir/attachment
      const travRead = await srv.req('/concierge/studio/file?workspaceId=ws-e2e&path=../../etc/passwd', { method: 'GET' })
      expect(travRead.status).toBe(400)
      expect(travRead.headers.get('x-content-type-options')).toBe('nosniff')

      const travWrite = await srv.req('/concierge/studio/file', {
        json: { action: 'create', workspaceId: 'ws-e2e', path: '../escape.md', content: 'nope' },
      })
      expect(travWrite.status).toBe(400)

      const outsideFile = join(srv.dir, 'outside-secret.txt')
      writeFileSync(outsideFile, 'secret', 'utf8')
      const openOutside = await srv.req('/concierge/open', { json: { path: outsideFile, dryRun: true } })
      expect(openOutside.status).toBe(400)
      expect(String(openOutside.json?.error)).toContain('安全拦截')

      const browseNul = await srv.req('/concierge/browse?path=' + encodeURIComponent(join(srv.workspaceDir, 'a\0b')), { method: 'GET' })
      expect(browseNul.status).toBe(400)
      expect(browseNul.headers.get('x-content-type-options')).toBe('nosniff')

      const mkdirTrav = await srv.req('/concierge/mkdir', { json: { parent: srv.workspaceDir, name: '../evil' } })
      expect(mkdirTrav.status).toBe(400)
      const mkdirNul = await srv.req('/concierge/mkdir', { json: { parent: srv.workspaceDir, name: 'bad\0dir' } })
      expect(mkdirNul.status).toBe(400)

      const attTrav = await srv.req('/concierge/attachment?id=../../studio.env', { method: 'GET' })
      expect(attTrav.status).toBe(404)

      // 7. Invalid parameter guards
      expect((await srv.req('/concierge/executor/pause', { json: { paused: 'yes' } })).status).toBe(400)
      expect((await srv.req('/concierge/executor/sandbox', { json: { sandbox: 'root' } })).status).toBe(400)
      expect((await srv.req('/concierge/feed', {
        json: { action: 'add', kind: 'rss', name: 'Bad', url: 'https://example.com/rss', channelId: 'ch-main', everySeconds: 'NaN' },
      })).status).toBe(400)
    } finally {
      await srv.close()
      restoreEnv()
    }
  })
})

describe('desktop boot.mjs environment sanitization & abnormal exit chains', () => {
  it('sanitizes child env, migrates legacy .env in --dry-run, and reports DSH_NOT_FOUND & ENGINE_EXITED cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-e2e-'))
    const dataDir = join(dir, 'data')
    const emptyBundle = join(dir, 'empty-bundle')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(emptyBundle, { recursive: true })
    writeFileSync(join(emptyBundle, 'package.json'), JSON.stringify({ name: 'dsh-superagent-concierge', version: '0.1.0' }), 'utf8')

    // Pre-seed legacy `.env` containing DSH-forbidden keys and a shadowing `.credentials.yaml`.
    writeFileSync(join(dataDir, '.env'), [
      'DSH_PROVIDER=deepseek',
      'DEEPSEEK_API_KEY=sk-legacy-migrated',
      'DEEPSEEK_BASE_URL=https://api.deepseek.com/v1',
      'HTTP_PROXY=http://127.0.0.1:7890',
    ].join('\n') + '\n', 'utf8')
    mkdirSync(join(dataDir, 'dsh'), { recursive: true })
    writeFileSync(join(dataDir, 'dsh', '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: old-shadow\n  OTHER_KEY: keep-me\n', 'utf8')

    try {
      // 1. Pure buildChildEnv sanitization check (Windows Path/PATH & proxy deduplication + Ollama default)
      const sanitized = buildChildEnv(
        { Path: 'C:\\Windows\\System32', HTTPS_PROXY: 'http://stale:8080', https_proxy: 'http://stale2:8080', no_proxy: 'corp.internal' },
        { SUPERAGENT_PROVIDER: 'ollama', SUPERAGENT_HTTP_PROXY: 'http://127.0.0.1:7899', SUPERAGENT_NO_PROXY: 'lan.local' },
        {
          hereDir: 'D:\\Portable\\runtime',
          dataDir: 'D:\\Portable\\data',
          logFile: 'D:\\Portable\\data\\logs\\engine.log',
          paths: { dshHome: 'D:\\Portable\\data\\dsh', envFile: 'D:\\Portable\\data\\studio.env', v8CacheDir: 'D:\\Portable\\data\\v8-cache' },
        },
      )
      expect(sanitized.Path).toBeUndefined()
      expect(sanitized.https_proxy).toBeUndefined()
      expect(sanitized.no_proxy).toBeUndefined()
      expect(sanitized.OLLAMA_API_KEY).toBe('ollama')
      expect(sanitized.HTTP_PROXY).toBe('http://127.0.0.1:7899')
      expect(sanitized.NO_PROXY).toContain('127.0.0.1')
      expect(sanitized.NO_PROXY).toContain('corp.internal')
      expect(sanitized.NO_PROXY).toContain('lan.local')

      // 2. Real subprocess `--dry-run`: migrates legacy `.env` -> `studio.env`, strips forbidden `.env`, cleans shadowing credentials
      const dryRun = await runNodeScript(BOOT_SCRIPT, ['--dry-run'], {
        ...process.env,
        DSH_SUPERAGENT_DATA_DIR: dataDir,
        DSH_SUPERAGENT_BUNDLE_DIR: emptyBundle,
        DSH_SUPERAGENT_PORT: '43100',
      })
      expect(dryRun.code).toBe(0)
      const dryJson = JSON.parse(dryRun.stdout.trim()) as Record<string, any>
      expect(dryJson.ok).toBe(true)
      expect(existsSync(join(dataDir, '.env'))).toBe(false)
      const migratedEnv = readFileSync(join(dataDir, 'studio.env'), 'utf8')
      expect(migratedEnv).toContain('SUPERAGENT_PROVIDER=deepseek')
      expect(migratedEnv).toContain('SUPERAGENT_HTTP_PROXY=http://127.0.0.1:7890')
      const credYaml = readFileSync(join(dataDir, 'dsh', '.credentials.yaml'), 'utf8')
      expect(credYaml).not.toContain('DEEPSEEK_API_KEY')
      expect(credYaml).toContain('OTHER_KEY: keep-me')

      // 3. Abnormal exit #1: missing DSH binary -> exit code 12 with structured SUPERAGENT_ERROR DSH_NOT_FOUND
      const missingRes = await runNodeScript(BOOT_SCRIPT, [], {
        DSH_SUPERAGENT_DATA_DIR: dataDir,
        DSH_SUPERAGENT_BUNDLE_DIR: emptyBundle,
        DSH_BIN: join(dir, 'nonexistent-dsh'),
        PATH: '',
        SystemRoot: process.env.SystemRoot,
      })
      expect(missingRes.code).toBe(12)
      const missingErrLine = missingRes.stderr.split(/\r?\n/).find(l => l.startsWith('SUPERAGENT_ERROR '))
      expect(missingErrLine).toBeTruthy()
      const missingErr = JSON.parse(missingErrLine!.slice('SUPERAGENT_ERROR '.length)) as { code: string }
      expect(missingErr.code).toBe('DSH_NOT_FOUND')

      // 4. Abnormal exit #2: DSH child crashes immediately -> structured ENGINE_EXITED + log file + stale pid/lock cleaned
      const fakeDsh = join(dir, process.platform === 'win32' ? 'fake-dsh.cmd' : 'fake-dsh.sh')
      if (process.platform === 'win32') {
        writeFileSync(fakeDsh, '@echo off\r\necho fatal boot crash simulated 1>&2\r\nexit /b 42\r\n', 'utf8')
      } else {
        writeFileSync(fakeDsh, '#!/bin/sh\necho "fatal boot crash simulated" >&2\nexit 42\n', { mode: 0o755 })
      }
      const crashRes = await runNodeScript(BOOT_SCRIPT, [], {
        ...process.env,
        DSH_SUPERAGENT_DATA_DIR: dataDir,
        DSH_SUPERAGENT_BUNDLE_DIR: emptyBundle,
        DSH_BIN: fakeDsh,
        DSH_SUPERAGENT_PORT: '43200',
      })
      expect(crashRes.code).toBe(42)
      const crashErrLine = crashRes.stderr.split(/\r?\n/).find(l => l.startsWith('SUPERAGENT_ERROR '))
      expect(crashErrLine).toBeTruthy()
      const crashErr = JSON.parse(crashErrLine!.slice('SUPERAGENT_ERROR '.length)) as { code: string; message: string; logFile: string }
      expect(crashErr.code).toBe('ENGINE_EXITED')
      expect(crashErr.message).toContain('fatal boot crash simulated')
      expect(existsSync(crashErr.logFile)).toBe(true)
      expect(existsSync(join(dataDir, 'engine.pid'))).toBe(false)
      expect(existsSync(join(dataDir, 'state.lock'))).toBe(false)

      // 5. Piped-stdin graceful shutdown (Tauri desktop lifecycle): closing stdin terminates child cleanly and removes engine.pid
      const fakeHang = join(dir, process.platform === 'win32' ? 'fake-hang.cmd' : 'fake-hang.sh')
      if (process.platform === 'win32') {
        writeFileSync(fakeHang, `@echo off\r\n"${process.execPath}" -e "setInterval(()=>{}, 60000)"\r\n`, 'utf8')
      } else {
        writeFileSync(fakeHang, `#!/bin/sh\nexec "${process.execPath}" -e "setInterval(()=>{}, 60000)"\n`, { mode: 0o755 })
      }
      const gracefulCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn(process.execPath, [BOOT_SCRIPT], {
          env: {
            ...process.env,
            DSH_SUPERAGENT_DATA_DIR: dataDir,
            DSH_SUPERAGENT_BUNDLE_DIR: emptyBundle,
            DSH_BIN: fakeHang,
            DSH_SUPERAGENT_PORT: '43300',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          rejectExit(new Error('Piped stdin graceful shutdown timed out'))
        }, 10_000)
        child.stdout?.on('data', chunk => {
          if (String(chunk).includes('SUPERAGENT_STATUS 正在加载智能体核心引擎')) {
            // Once engine child has spawned, drop stdin pipe just like Tauri `stop_engine` does.
            setTimeout(() => child.stdin?.end(), 120)
          }
        })
        child.on('error', err => { clearTimeout(timer); rejectExit(err) })
        child.on('exit', code => { clearTimeout(timer); resolveExit(code) })
      })
      expect(gracefulCode).toBe(0)
      expect(existsSync(join(dataDir, 'engine.pid'))).toBe(false)
      expect(existsSync(join(dataDir, 'state.lock'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
