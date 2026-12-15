/**
 * Beginner-friendliness backend contracts: empty API Key guard, per-provider saved key masks,
 * clearApiKey, friendly upstream error mapping, UI prefs whitelist (uiMode/onboardingDone/closeAction),
 * startup rolling backups (7 kept, secrets excluded), and full export/restore.
 */
import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPanel } from '../src/concierge-panel.ts'

type Handler = (req: unknown, res: unknown) => void | Promise<void>

function createPanelHarness(stateDir: string) {
  const routes = new Map<string, Handler>()
  const ctx = new Context()
  ctx.reflect.provide('webServer', {
    port: 3082,
    register: ({ path, handler }: { path: string; handler: Handler }) => {
      routes.set(path, handler)
      return () => { routes.delete(path) }
    },
  })
  ctx.reflect.provide('orchestrator', {
    ready: Promise.resolve(),
    machine: { stateDir },
    health: { runtime: { state: 'ready', detail: 'OK' } },
    load: { running: 0, queued: 0 },
    store: {
      tickets: { list: () => [] },
      decisions: { byThread: () => [] },
      settings: () => ({ paused: false, executor: { maxWorkers: 3, prepare: '' } }),
    },
    settings: undefined,
    get epoch() { return 1 },
    inFlight: () => [],
  })
  const dropDir = join(stateDir, 'chat')
  mkdirSync(dropDir, { recursive: true })
  applyPanel(ctx, { dropDir, sender: 'tester', conversation: 'main' })
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const handler = routes.get(path)
    if (!handler) throw new Error(`route not registered: ${path}`)
    const req = Object.assign(new EventEmitter(), {
      method,
      url: path,
      headers: {
        host: '127.0.0.1:3082',
        'x-concierge-request': '1',
        'content-type': 'application/json',
      },
    })
    let status = 200
    let raw = ''
    const res = {
      writeHead: (code: number) => { status = code; return res },
      setHeader: () => res,
      end: (chunk?: string | Buffer) => { if (chunk) raw += String(chunk) },
    }
    const done = Promise.resolve(handler(req, res))
    if (method === 'POST') {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    }
    await done
    let parsed: unknown = null
    try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = raw }
    return { status, body: parsed as Record<string, any> }
  }
  return { ctx, call }
}

const ENV_KEYS = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'SILICONFLOW_API_KEY', 'CUSTOM_API_KEY', 'OLLAMA_API_KEY'] as const
function clearProviderEnv(): () => void {
  const saved = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('concierge onboarding hardening', () => {
  it('blocks empty non-Ollama API Keys, tracks per-provider masks, clears one provider, and maps errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-ux-env-'))
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const envFile = join(dir, 'studio.env')
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_SUPERAGENT_ENV_FILE = envFile
    process.env.DSH_HOME = join(dir, 'dsh-home')
    const restoreEnv = clearProviderEnv()
    const { ctx, call } = createPanelHarness(stateDir)
    try {
      const dsKey = ['sk', 'deepseek', 'test', 'key', '0001'].join('-')
      const oaKey = ['sk', 'openai', 'test', 'key', '0002'].join('-')
      // 1. Empty key for a provider without a saved key must be rejected (no fake success).
      const empty = await call('/concierge/onboarding', 'POST', { provider: 'deepseek', apiKey: '' })
      expect(empty.status).toBe(400)
      expect(String(empty.body.error)).toContain('API Key')
      expect(existsSync(envFile)).toBe(false)

      // 2. Saving a real key succeeds and returns a masked per-provider map (never the raw secret).
      const saveDs = await call('/concierge/onboarding', 'POST', {
        provider: 'deepseek', apiKey: dsKey, model: 'deepseek-chat',
      })
      expect(saveDs.status).toBe(200)
      expect(saveDs.body).toMatchObject({ ok: true, configured: true, provider: 'deepseek' })
      expect(saveDs.body.savedKeyMasks.deepseek).toContain('••••')
      expect(saveDs.body.savedKeyMasks.deepseek).not.toBe(dsKey)
      expect(saveDs.body.savedKeyMasks.deepseek).not.toContain(dsKey)

      // 3. Switching providers with another key keeps both masked slots visible.
      const saveOa = await call('/concierge/onboarding', 'POST', {
        provider: 'openai', apiKey: oaKey, model: 'gpt-4o',
      })
      expect(saveOa.status).toBe(200)
      const getAfter = await call('/concierge/onboarding', 'GET')
      expect(getAfter.body.savedKeyMasks.deepseek).toContain('••••')
      expect(getAfter.body.savedKeyMasks.openai).toContain('••••')
      expect(getAfter.body.savedKeyMasks.deepseek).not.toBe(getAfter.body.savedKeyMasks.openai)

      // 4. Empty key is allowed when that provider already has a saved key.
      const reuse = await call('/concierge/onboarding', 'POST', { provider: 'deepseek', apiKey: '' })
      expect(reuse.status).toBe(200)
      expect(reuse.body.configured).toBe(true)
      expect(readFileSync(envFile, 'utf8')).toContain('DEEPSEEK_API_KEY=' + dsKey)

      // 5. clearApiKey removes only the selected provider's key.
      const cleared = await call('/concierge/onboarding', 'POST', { provider: 'deepseek', clearApiKey: true })
      expect(cleared.status).toBe(200)
      expect(cleared.body).toMatchObject({ ok: true, cleared: true, configured: false })
      expect(cleared.body.savedKeyMasks.deepseek).toBe('')
      expect(cleared.body.savedKeyMasks.openai).toContain('••••')
      const envText = readFileSync(envFile, 'utf8')
      expect(envText).not.toContain('DEEPSEEK_API_KEY=')
      expect(envText).toContain('OPENAI_API_KEY=' + oaKey)

      // 6. Ollama remains keyless.
      const ollama = await call('/concierge/onboarding', 'POST', { provider: 'ollama', apiKey: '' })
      expect(ollama.status).toBe(200)
      expect(ollama.body.configured).toBe(true)

      // 7. Upstream HTTP errors and network failures become actionable Chinese details.
      const origFetch = globalThis.fetch
      const statusCases: Array<[number, string]> = [
        [401, '无效'],
        [402, '余额不足'],
        [403, '无权'],
        [404, 'Base URL'],
        [429, '频繁'],
      ]
      try {
        for (const [status, expected] of statusCases) {
          globalThis.fetch = (async () => new Response('upstream error', { status })) as typeof fetch
          const res = await call('/concierge/onboarding/test', 'POST', {
            provider: 'openai', apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1',
          })
          expect(res.status).toBe(200)
          expect(res.body.ok).toBe(false)
          expect(String(res.body.detail)).toContain(expected)
        }
        globalThis.fetch = (async () => {
          const err = new Error('The operation was aborted due to timeout')
          err.name = 'TimeoutError'
          throw err
        }) as typeof fetch
        const timeout = await call('/concierge/onboarding/test', 'POST', {
          provider: 'openai', apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1',
        })
        expect(timeout.body.ok).toBe(false)
        expect(String(timeout.body.detail)).toContain('超时')

        globalThis.fetch = (async () => {
          const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' })
          throw err
        }) as typeof fetch
        const refused = await call('/concierge/onboarding/test', 'POST', {
          provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1',
        })
        expect(refused.body.ok).toBe(false)
        expect(String(refused.body.detail)).toContain('拒绝')
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      await ctx.fiber.dispose()
      restoreEnv()
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists uiMode, onboardingDone, closeAction and narrowWarnDismissed through /concierge/prefs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-ux-prefs-'))
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const { ctx, call } = createPanelHarness(stateDir)
    try {
      const saved = await call('/concierge/prefs', 'POST', {
        uiMode: 'pro', onboardingDone: true, closeAction: 'tray', narrowWarnDismissed: true, evilKey: 'x',
      })
      expect(saved.status).toBe(200)
      expect(saved.body.prefs).toMatchObject({ uiMode: 'pro', onboardingDone: true, closeAction: 'tray', narrowWarnDismissed: true })
      expect(saved.body.prefs.evilKey).toBeUndefined()
      const read = await call('/concierge/prefs', 'GET')
      expect(read.body.prefs).toMatchObject({ uiMode: 'pro', onboardingDone: true, closeAction: 'tray', narrowWarnDismissed: true })

      const normalized = await call('/concierge/prefs', 'POST', { uiMode: 'weird', closeAction: 'weird' })
      expect(normalized.body.prefs.uiMode).toBe('simple')
      expect(normalized.body.prefs.closeAction).toBe('auto')
      const read2 = await call('/concierge/prefs', 'GET')
      expect(read2.body.prefs.uiMode).toBe('simple')
      expect(read2.body.prefs.closeAction).toBe('auto')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('concierge local backups and full export/restore', () => {
  it('creates a startup rolling backup, keeps only 7 auto snapshots, excludes secrets, and exports/restores data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-ux-backup-'))
    const dataDir = join(dir, 'data')
    const stateDir = join(dataDir, 'state')
    const backupsDir = join(dataDir, 'backups')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(backupsDir, { recursive: true })
    const prevDataDir = process.env.DSH_SUPERAGENT_DATA_DIR
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    process.env.DSH_SUPERAGENT_DATA_DIR = dataDir
    process.env.DSH_SUPERAGENT_ENV_FILE = join(dir, 'studio.env')
    const studioSecret = ['sk', 'studio', 'secret', '0001'].join('-')
    writeFileSync(join(dir, 'studio.env'), `DEEPSEEK_API_KEY=${studioSecret}\n`, 'utf8')
    writeFileSync(join(dataDir, 'studio.env'), `DEEPSEEK_API_KEY=${studioSecret}\n`, 'utf8')
    writeFileSync(join(stateDir, 'studio.env'), `DEEPSEEK_API_KEY=${studioSecret}\n`, 'utf8')
    writeFileSync(join(stateDir, '.env'), `DEEPSEEK_API_KEY=${studioSecret}\n`, 'utf8')
    writeFileSync(join(stateDir, 'credentials.yaml'), `apiKey: ${studioSecret}\n`, 'utf8')
    writeFileSync(join(stateDir, 'concierge-store.json'), JSON.stringify({
      workspaces: [{ id: 'ws-1', name: '测试工作区', dir: join(dir, 'ws-1'), currentEpoch: 1 }],
      channels: [{ id: 'ch-main', workspaceId: 'ws-1', kind: 'group', name: '通用助手', roleIds: ['r-1'] }],
      roles: [{ id: 'r-1', name: '通用助手', color: '#6366f1', prompt: 'desc' }],
    }, null, 2))
    writeFileSync(join(stateDir, 'concierge-prefs.json'), JSON.stringify({ uiMode: 'simple', closeAction: 'auto' }, null, 2))
    writeFileSync(join(stateDir, 'concierge-intent.md'), '全局规则：回答保持简洁。\n', 'utf8')
    // Pre-seed 8 stale auto snapshots; the startup backup adds one and prunes back to 7.
    const stale = new Date('2000-01-01T00:00:00.000Z')
    for (let i = 1; i <= 8; i++) {
      const d = join(backupsDir, `auto-20000101-000000-${i}`)
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'concierge-store.json'), '{}', 'utf8')
      utimesSync(d, stale, stale)
    }

    const { ctx, call } = createPanelHarness(stateDir)
    let ctxB: Context | null = null
    try {
      const autoDirs = readdirSync(backupsDir).filter(name => name.startsWith('auto-'))
      expect(autoDirs.length).toBe(7)
      const info = await call('/concierge/backup/info', 'GET')
      expect(info.status).toBe(200)
      expect(info.body.dataDir).toBe(dataDir)
      expect(info.body.maxAutoBackups).toBe(7)
      expect(info.body.backups.length).toBeGreaterThanOrEqual(7)
      const latest = info.body.backups[0] as { kind: string; name: string; files: string[] }
      expect(latest.kind).toBe('auto')
      expect(latest.files).toContain('concierge-store.json')
      expect(latest.files).toContain('concierge-memory.sqlite')
      expect(latest.files).toContain('concierge-intent.md')
      expect(latest.files.some(f => /studio\.env|(^|[\\/])\.env$|credentials/i.test(f))).toBe(false)
      for (const file of latest.files) {
        const raw = readFileSync(join(backupsDir, latest.name, file))
        expect(raw.toString('utf8')).not.toContain(studioSecret)
      }

      // Seed knowledge base + long-term memory, then export everything.
      const kbAdd = await call('/concierge/kb', 'POST', { action: 'add', title: '知识条目甲', content: '这是知识库内容' })
      expect(kbAdd.status).toBe(200)
      const memAdd = await call('/concierge/memory-kb', 'POST', { action: 'add', title: '记忆条目乙', category: 'preference', content: '用户喜欢简洁回答' })
      expect(memAdd.status).toBe(200)
      const exported = await call('/concierge/backup/export', 'GET')
      expect(exported.status).toBe(200)
      const payload = exported.body as Record<string, any>
      expect(payload.kind).toBe('superagent-full-backup')
      expect(payload.store.workspaces.some((w: any) => w.id === 'ws-1')).toBe(true)
      expect(payload.store.roles.some((r: any) => r.id === 'r-1')).toBe(true)
      expect(payload.kbItems.some((i: any) => i.title === '知识条目甲')).toBe(true)
      expect(payload.memories.some((m: any) => m.title === '记忆条目乙')).toBe(true)
      expect(payload.intent).toContain('全局规则')
      expect(JSON.stringify(payload)).not.toContain(studioSecret)
      expect(JSON.stringify(payload)).not.toContain('apiKey')

      const manual = await call('/concierge/backup/snapshot', 'POST', {})
      expect(manual.status).toBe(200)
      expect(manual.body.ok).toBe(true)
      expect(manual.body.snapshot.kind).toBe('manual')
      expect(existsSync(join(backupsDir, manual.body.snapshot.name))).toBe(true)

      // Restore into a brand-new empty data dir: merges data and creates a pre-restore safety backup.
      const dirB = join(dir, 'target')
      const dataDirB = join(dirB, 'data')
      const stateDirB = join(dataDirB, 'state')
      mkdirSync(stateDirB, { recursive: true })
      process.env.DSH_SUPERAGENT_DATA_DIR = dataDirB
      writeFileSync(join(stateDirB, 'concierge-store.json'), JSON.stringify({
        workspaces: [{ id: 'ws-other', name: '另一个工作区', dir: join(dirB, 'other'), currentEpoch: 1 }],
        channels: [{ id: 'ch-other', workspaceId: 'ws-other', kind: 'group', name: '通用助手', roleIds: [] }],
        roles: [],
      }, null, 2))
      const panelB = createPanelHarness(stateDirB)
      ctxB = panelB.ctx
      const restored = await panelB.call('/concierge/backup/restore', 'POST', payload)
      expect(restored.status).toBe(200)
      expect(restored.body.ok).toBe(true)
      expect(restored.body.preBackup?.kind).toBe('pre-restore')
      expect(restored.body.restored).toMatchObject({ workspaces: 1, roles: 1, kbItems: 1, memories: 1, intent: true })
      expect(existsSync(join(dataDirB, 'backups', restored.body.preBackup.name))).toBe(true)
      const kbList = await panelB.call('/concierge/kb', 'GET')
      expect(kbList.body.items.some((i: any) => i.title === '知识条目甲')).toBe(true)
      const memList = await panelB.call('/concierge/memory-kb', 'GET')
      expect(memList.body.items.some((m: any) => m.title === '记忆条目乙')).toBe(true)
      expect(readFileSync(join(stateDirB, 'concierge-intent.md'), 'utf8')).toContain('全局规则')
      const storeB = JSON.parse(readFileSync(join(stateDirB, 'concierge-store.json'), 'utf8'))
      expect(storeB.workspaces.some((w: any) => w.id === 'ws-1')).toBe(true)
      expect(storeB.workspaces.some((w: any) => w.id === 'ws-other')).toBe(true)
      expect(storeB.roles.some((r: any) => r.id === 'r-1')).toBe(true)
    } finally {
      if (ctxB) await ctxB.fiber.dispose()
      await ctx.fiber.dispose()
      if (prevDataDir === undefined) delete process.env.DSH_SUPERAGENT_DATA_DIR
      else process.env.DSH_SUPERAGENT_DATA_DIR = prevDataDir
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
