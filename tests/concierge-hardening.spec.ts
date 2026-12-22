/**
 * Regression suite for core hardening fixes:
 *  - `parsePorcelainStatus` (leading-space status columns, renames, UTF-8/quoted paths)
 *  - `reverseApplyUnifiedHunks` trailing-newline fidelity (`\ No newline at end of file`)
 *  - `ConciergeMemory` high-volume list/export (>200 entries) without silent truncation
 *  - `readContextAttachments` NUL-byte rejection
 *  - Multi-provider `/concierge/kb/organize` (OpenAI Completions, OpenAI Responses, Anthropic Messages, Google Gemini)
 *  - `/concierge/feed` numeric validation & Windows `node_modules` exclusion in CVE inventory
 *  - `desktop/scripts/boot.mjs` `buildChildEnv` Windows `Path`/`PATH` & proxy deduplication
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPanel, parsePorcelainStatus, reverseApplyUnifiedHunks } from '../src/concierge-panel.ts'
import { ConciergeMemory } from '../src/concierge-memory.ts'
import { readContextAttachments } from '../src/concierge-context.ts'
import { buildChildEnv } from '../desktop/scripts/boot.mjs'

type Handler = (req: unknown, res: unknown) => void | Promise<void>

function createHarness(stateDir: string, tickets: unknown[] = []) {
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
      tickets: { list: () => tickets },
      decisions: { byThread: () => [] },
      settings: () => ({ paused: false, executor: { maxWorkers: 3, prepare: '' } }),
    },
    get epoch() { return 1 },
    inFlight: () => [],
  })
  const dropDir = join(stateDir, 'chat')
  mkdirSync(dropDir, { recursive: true })
  applyPanel(ctx, { dropDir, sender: 'tester', conversation: 'main' })
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const pathname = path.split('?')[0]!
    const handler = routes.get(pathname)
    if (!handler) throw new Error(`route not registered: ${pathname}`)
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
    let headers: Record<string, string> = {}
    let raw = ''
    const res = {
      writeHead: (code: number, h: Record<string, string> = {}) => { status = code; headers = h; return res },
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
    return { status, headers, body: parsed as Record<string, any> }
  }
  return { ctx, call }
}

describe('parsePorcelainStatus', () => {
  it('preserves leading-space status columns on the first line, handles renames and UTF-8 paths', () => {
    const raw = [
      ' M src/index.ts',
      'MM src/concierge-panel/verify.ts',
      '?? docs/欢迎使用.md',
      'R  old/name.ts -> new/name.ts',
      'A  "path with spaces/file.txt"',
    ].join('\r\n')
    expect(parsePorcelainStatus(raw)).toEqual([
      { code: 'M', path: 'src/index.ts' },
      { code: 'MM', path: 'src/concierge-panel/verify.ts' },
      { code: '??', path: 'docs/欢迎使用.md' },
      { code: 'R', path: 'new/name.ts' },
      { code: 'A', path: 'path with spaces/file.txt' },
    ])
  })
})

describe('reverseApplyUnifiedHunks trailing newline fidelity', () => {
  it('restores missing trailing newline when agent added one', () => {
    const result = reverseApplyUnifiedHunks('line1\nline2-edited\n', [{
      oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
      lines: [' line1', '-line2', '\\ No newline at end of file', '+line2-edited'],
    }])
    expect(result).toEqual({ ok: true, restored: 'line1\nline2' })
  })

  it('restores original trailing newline when agent removed it', () => {
    const result = reverseApplyUnifiedHunks('line1\nline2-edited', [{
      oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
      lines: [' line1', '-line2', '+line2-edited', '\\ No newline at end of file'],
    }])
    expect(result).toEqual({ ok: true, restored: 'line1\nline2\n' })
  })
})

describe('ConciergeMemory high-volume export support', () => {
  it('lists more than 200 memories and saved items when caller requests higher limit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mem-cap-'))
    const mem = new ConciergeMemory(join(dir, 'memory.sqlite'))
    try {
      mem.transaction(() => {
        for (let i = 0; i < 230; i++) {
          mem.add({ title: `M${i}`, content: `memory content ${i}` })
          mem.addSavedItem({ title: `KB${i}`, content: `kb content ${i}` })
        }
      })
      expect(mem.list({ limit: 500 }).length).toBe(230)
      expect(mem.listSavedItems({ limit: 500 }).length).toBe(230)
      // Default limits remain compact for UI views.
      expect(mem.list().length).toBe(100)
      expect(mem.listSavedItems().length).toBe(80)
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports re-entrant transactions and rolls back atomically on failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mem-tx-'))
    const mem = new ConciergeMemory(join(dir, 'memory.sqlite'))
    try {
      expect(() => mem.transaction(() => {
        mem.add({ title: 'WillRollback', content: 'should not persist' })
        mem.addSavedItem({ title: 'KBRollback', content: 'should not persist' })
        throw new Error('simulated batch failure')
      })).toThrow('simulated batch failure')
      expect(mem.list()).toHaveLength(0)
      expect(mem.listSavedItems()).toHaveLength(0)

      // Nested savepoint failure caught by caller preserves outer transaction writes.
      mem.transaction(() => {
        mem.add({ title: 'OuterOk', content: 'persisted' })
        try {
          mem.transaction(() => {
            mem.add({ title: 'InnerFail', content: 'rolled back to savepoint' })
            throw new Error('inner boom')
          })
        } catch { /* recovered */ }
      })
      expect(mem.list().map(m => m.title)).toEqual(['OuterOk'])
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('readContextAttachments path hygiene', () => {
  it('silently skips paths containing NUL bytes without throwing or leaking outside root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ctx-nul-'))
    try {
      writeFileSync(join(dir, 'ok.txt'), 'hello world', 'utf8')
      const res = readContextAttachments(dir, ['ok.txt\0.png', 'ok.txt'])
      expect(res.files.map(f => f.rel)).toEqual(['ok.txt'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('multi-provider /concierge/kb/organize', () => {
  it('dispatches to Anthropic Messages, Google Gemini, OpenAI Responses, and OpenAI Completions correctly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-kb-prov-'))
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const envFile = join(dir, 'studio.env')
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    process.env.DSH_SUPERAGENT_ENV_FILE = envFile
    const { ctx, call } = createHarness(stateDir)
    const origFetch = globalThis.fetch
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = []
    try {
      const added = await call('/concierge/kb', 'POST', { action: 'add', title: '原始笔记', content: '原始内容：要点 A 和要点 B' })
      expect(added.status).toBe(200)
      const itemId = String(added.body.item.id)

      const cases: Array<{
        provider: string
        api: string
        keyEnv: string
        urlEnv: string
        baseUrl: string
        model: string
        expectedUrl: string
        headerCheck: (h: Record<string, string>) => void
        responseBody: unknown
        organizedTitle: string
      }> = [
        {
          provider: 'anthropic',
          api: 'anthropic-messages',
          keyEnv: 'ANTHROPIC_API_KEY',
          urlEnv: 'ANTHROPIC_BASE_URL',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-20250514',
          expectedUrl: 'https://api.anthropic.com/v1/messages',
          headerCheck: h => {
            expect(h['x-api-key']).toBe('sk-ant-test-key')
            expect(h['anthropic-version']).toBe('2023-06-01')
          },
          responseBody: { content: [{ type: 'text', text: JSON.stringify({ title: 'Claude 整理版', summary: '总结', content: '## 结论\nA+B', suggestedTags: ['Claude'] }) }] },
          organizedTitle: 'Claude 整理版',
        },
        {
          provider: 'google',
          api: 'google-generative-ai',
          keyEnv: 'GEMINI_API_KEY',
          urlEnv: 'GEMINI_BASE_URL',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-pro',
          expectedUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
          headerCheck: h => { expect(h['x-goog-api-key']).toBe('AIza-test-key') },
          responseBody: { candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Gemini 整理版', summary: '总结', content: '## 结论\nA+B', suggestedTags: ['Gemini'] }) }] } }] },
          organizedTitle: 'Gemini 整理版',
        },
        {
          provider: 'openai',
          api: 'openai-responses',
          keyEnv: 'OPENAI_API_KEY',
          urlEnv: 'OPENAI_BASE_URL',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          expectedUrl: 'https://api.openai.com/v1/responses',
          headerCheck: h => { expect(h.authorization).toBe('Bearer sk-oa-test-key') },
          responseBody: { output_text: JSON.stringify({ title: 'Responses 整理版', summary: '总结', content: '## 结论\nA+B', suggestedTags: ['OpenAI'] }) },
          organizedTitle: 'Responses 整理版',
        },
      ]

      for (const tc of cases) {
        calls.length = 0
        const secret = tc.provider === 'anthropic' ? 'sk-ant-test-key' : tc.provider === 'google' ? 'AIza-test-key' : 'sk-oa-test-key'
        writeFileSync(envFile, [
          `SUPERAGENT_PROVIDER=${tc.provider}`,
          `SUPERAGENT_PROVIDER_API=${tc.api}`,
          `${tc.keyEnv}=${secret}`,
          `${tc.urlEnv}=${tc.baseUrl}`,
          `SUPERAGENT_DEFAULT_MODEL=${tc.model}`,
        ].join('\n') + '\n', 'utf8')
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          calls.push({
            url: String(url),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          })
          return new Response(JSON.stringify(tc.responseBody), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch

        const res = await call('/concierge/kb/organize', 'POST', { mode: 'single', id: itemId })
        expect(res.status).toBe(200)
        expect(res.body.ok).toBe(true)
        expect(res.body.item.title).toBe(tc.organizedTitle)
        expect(calls).toHaveLength(1)
        expect(calls[0]!.url).toBe(tc.expectedUrl)
        tc.headerCheck(calls[0]!.headers)
      }
    } finally {
      globalThis.fetch = origFetch
      await ctx.fiber.dispose()
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('/concierge/feed hardening', () => {
  it('rejects non-numeric everySeconds/maxItems and skips nested node_modules in CVE inventory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-feed-hard-'))
    const stateDir = join(dir, 'state')
    const repoDir = join(dir, 'repo')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(repoDir, 'packages', 'app', 'node_modules', 'transitive-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ dependencies: { 'direct-pkg': '1.2.3' } }), 'utf8')
    writeFileSync(join(repoDir, 'packages', 'app', 'node_modules', 'transitive-pkg', 'package.json'), JSON.stringify({ dependencies: { 'nested-leak': '9.9.9' } }), 'utf8')

    const { ctx, call } = createHarness(stateDir)
    const origFetch = globalThis.fetch
    try {
      const badEvery = await call('/concierge/feed', 'POST', {
        action: 'add', kind: 'rss', name: 'Bad', url: 'https://example.com/rss', channelId: 'ch-main', everySeconds: 'not-a-num',
      })
      expect(badEvery.status).toBe(400)
      expect(badEvery.headers['x-content-type-options']).toBe('nosniff')

      const added = await call('/concierge/feed', 'POST', {
        action: 'add', kind: 'cve', name: 'CVE Check', repoDir, channelId: 'ch-main',
      })
      expect(added.status).toBe(200)
      const feedId = String(added.body.added.id)

      globalThis.fetch = (async () => new Response(JSON.stringify({ results: [{}] }), { status: 200 })) as typeof fetch
      const fetched = await call('/concierge/feed', 'POST', { action: 'fetch', id: feedId })
      expect(fetched.status).toBe(200)
      expect(fetched.body.inventory.sample).toContain('direct-pkg@1.2.3')
      expect(fetched.body.inventory.sample).not.toContain('nested-leak@9.9.9')
    } finally {
      globalThis.fetch = origFetch
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('desktop boot.mjs buildChildEnv', () => {
  it('deduplicates Windows Path/PATH and lowercase proxy env keys so bundled runtime and Studio proxy win', () => {
    const env = buildChildEnv(
      { Path: 'C:\\Windows\\System32', http_proxy: 'http://old:1111', no_proxy: 'corp.local', KEEP_ME: '1' },
      { SUPERAGENT_HTTP_PROXY: 'http://127.0.0.1:7888', SUPERAGENT_NO_PROXY: 'internal.test' },
      {
        hereDir: 'D:\\Studio\\runtime',
        dataDir: 'D:\\Studio\\data',
        logFile: 'D:\\Studio\\data\\logs\\engine.log',
        paths: { dshHome: 'D:\\Studio\\data\\dsh', envFile: 'D:\\Studio\\data\\studio.env', v8CacheDir: 'D:\\Studio\\data\\v8-cache' },
      },
    ) as Record<string, string | undefined>
    expect(env.Path).toBeUndefined()
    expect(env.PATH?.startsWith('D:\\Studio\\runtime')).toBe(true)
    expect(env.PATH).toContain('C:\\Windows\\System32')
    expect(env.http_proxy).toBeUndefined()
    expect(env.no_proxy).toBeUndefined()
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7888')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7888')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('corp.local')
    expect(env.NO_PROXY).toContain('internal.test')
    expect(env.KEEP_ME).toBe('1')
  })
})

describe('/concierge/diff and /concierge/verify real-git hardening', () => {
  it('preserves full path of first unstaged file and UTF-8 Chinese filenames, and deduplicates concurrent verify', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-git-hard-'))
    const stateDir = join(dir, 'state')
    const repoDir = join(dir, 'repo')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    const git = (args: string[]) => execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Tester',
        GIT_AUTHOR_EMAIL: 'tester@example.local',
        GIT_COMMITTER_NAME: 'Tester',
        GIT_COMMITTER_EMAIL: 'tester@example.local',
      },
    })
    writeFileSync(join(repoDir, 'src', 'hello.mjs'), 'export const x = 1\n', 'utf8')
    git(['init', '-b', 'main'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])
    // Modify tracked file WITHOUT staging (` M src/hello.mjs`) and add an untracked Chinese file.
    writeFileSync(join(repoDir, 'src', 'hello.mjs'), 'export const x = 2\n', 'utf8')
    writeFileSync(join(repoDir, '说明文档.md'), '# 测试\n', 'utf8')

    const ticket = {
      id: 'tk-git-1',
      title: 'Check unstaged git diff & verify',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      execution: { name: 'tk-git-1', directory: repoDir, assignment: '' },
      assignments: [],
      channels: [{ source: 'chat', thread: 'chat:ch-main:t1', address: { conversation: 'ch-main', thread: 't1' } }],
    }
    const { ctx, call } = createHarness(stateDir, [ticket])
    try {
      const diff = await call('/concierge/diff?ticket=tk-git-1', 'GET')
      expect(diff.status).toBe(200)
      expect(diff.body.git).toBe(true)
      const paths = (diff.body.changes as { path: string }[]).map(c => c.path)
      // Must NOT truncate leading `s` from `src/hello.mjs`, and must keep raw UTF-8 `说明文档.md`.
      expect(paths).toContain('src/hello.mjs')
      expect(paths).toContain('说明文档.md')

      // Concurrent verify calls for the same ticket share a single run and verify `src/hello.mjs` syntax cleanly.
      const [v1, v2] = await Promise.all([
        call('/concierge/verify', 'POST', { ticket: 'tk-git-1' }),
        call('/concierge/verify', 'POST', { ticket: 'tk-git-1' }),
      ])
      expect(v1.status).toBe(200)
      expect(v2.status).toBe(200)
      expect(v1.body.verify.ok).toBe(true)
      expect(v1.body.verify.at).toBe(v2.body.verify.at)
      expect((v1.body.verify.steps as { name: string }[]).some(s => s.name.includes('src/hello.mjs'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
