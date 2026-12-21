/**
 * Security and isolation guards for the Concierge panel and command probes:
 * same-origin / CSRF protection on `/concierge/*`, strict hex colour validation against style-attribute XSS,
 * sanitized environment for command probes, and `/concierge/answer` sender/thread/epoch enforcement.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPanel, safeColor, sameSiteConcierge } from '../src/concierge-panel.ts'
import { runProbe } from '../src/concierge-probe.ts'

type RouteHandler = (req: unknown, res: unknown) => void | Promise<void>

function harness(sender = 'finch') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-sec-'))
  const dropDir = join(dir, 'drop')
  const routes = new Map<string, RouteHandler>()
  const tickets: unknown[] = []
  const ctx = new Context()
  ctx.reflect.provide('webServer', {
    port: 3082,
    register: ({ path, handler }: { path: string; handler: RouteHandler }) => {
      routes.set(path, handler)
      return () => { routes.delete(path) }
    },
  })
  ctx.reflect.provide('orchestrator', {
    machine: { stateDir: dir },
    store: { tickets: { list: () => tickets } },
    epoch: 1,
    archiving: false,
  })
  applyPanel(ctx, { dropDir, conversation: 'ch-main', sender })
  const call = async (path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const handler = routes.get(path)
    if (!handler) throw new Error(`Route not registered: ${path}`)
    const req = Object.assign(new EventEmitter(), {
      method: opts.method ?? 'GET',
      url: path,
      headers: opts.headers ?? {},
    })
    let status = 200
    let headers: Record<string, string> = {}
    let out = ''
    const res = {
      writeHead: (code: number, h: Record<string, string> = {}) => { status = code; headers = h },
      end: (chunk = '') => { out += chunk },
    }
    const done = Promise.resolve(handler(req, res))
    if (opts.method === 'POST') {
      if (opts.body !== undefined) req.emit('data', Buffer.from(opts.body))
      req.emit('end')
    }
    await done
    return { status, headers, body: out ? JSON.parse(out) as Record<string, unknown> : undefined }
  }
  return { dir, dropDir, tickets, call, dispose: async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) } }
}

describe('sameSiteConcierge', () => {
  it('blocks cross-site browser requests and browser POSTs without x-concierge-request', () => {
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', origin: 'https://evil.example', 'content-type': 'application/json' }, true)).toBe(false)
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', 'sec-fetch-site': 'cross-site' }, false)).toBe(false)
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', origin: 'http://127.0.0.1:3082', 'content-type': 'text/plain' }, true)).toBe(false)
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', origin: 'http://127.0.0.1:3082', 'content-type': 'application/json' }, true)).toBe(false)
  })

  it('allows same-origin browser requests with x-concierge-request (including LAN IP) and local curl JSON POSTs', () => {
    expect(sameSiteConcierge({
      host: '192.168.1.50:3082',
      origin: 'http://192.168.1.50:3082',
      'sec-fetch-site': 'same-origin',
      'x-concierge-request': '1',
      'content-type': 'application/json',
    }, true)).toBe(true)
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', 'content-type': 'application/json' }, true)).toBe(true)
    expect(sameSiteConcierge({ host: '127.0.0.1:3082', 'sec-fetch-site': 'same-origin' }, false)).toBe(true)
  })
})

describe('safeColor', () => {
  it('accepts valid hex colours and rejects HTML/CSS injection payloads', () => {
    expect(safeColor('#4e8cf5')).toBe('#4e8cf5')
    expect(safeColor(' #abc ')).toBe('#abc')
    expect(safeColor('red" onmouseover="alert(1)')).toBe('#4e8cf5')
    expect(safeColor('#fff;background:url(javascript:alert(1))')).toBe('#4e8cf5')
    expect(safeColor(undefined)).toBe('#4e8cf5')
  })
})

describe('Concierge panel route guards and answer handling', () => {
  it('rejects cross-site POST to /concierge/feed with 403 and oversized payloads with 413', async () => {
    const h = harness()
    try {
      const csrf = await h.call('/concierge/feed', {
        method: 'POST',
        headers: { host: '127.0.0.1:3082', origin: 'https://attacker.example', 'content-type': 'text/plain' },
        body: JSON.stringify({ action: 'add', kind: 'probe', name: 'p', channelId: 'ch-main', probes: [{ type: 'command', command: 'id' }] }),
      })
      expect(csrf.status).toBe(403)

      const huge = await h.call('/concierge/store', {
        method: 'POST',
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        body: 'x'.repeat(300 * 1024),
      })
      expect(huge.status).toBe(413)
    } finally { await h.dispose() }
  })

  it('sanitizes role.color on /concierge/store save', async () => {
    const h = harness()
    try {
      const save = await h.call('/concierge/store', {
        method: 'POST',
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({
          roles: [{ id: 'dev', name: 'Dev', color: 'red" onclick="alert(1)', prompt: 'ok' }],
        }),
      })
      expect(save.status).toBe(200)
      const persisted = JSON.parse(readFileSync(join(h.dir, 'concierge-store.json'), 'utf8')) as { roles: { color: string }[] }
      expect(persisted.roles[0]?.color).toBe('#4e8cf5')
    } finally { await h.dispose() }
  })

  it('uses configured sender, ticket conversation, and epoch validation on /concierge/answer', async () => {
    const h = harness('finch')
    try {
      h.tickets.push({
        id: 't-1',
        title: 'Choose DB',
        channels: [{ source: 'chat', thread: 'chat:ch-main:panel-abc', address: { conversation: 'ch-main', thread: 'panel-abc' } }],
        attention: { id: 'att-1', question: 'Which DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
        assignments: [],
      })
      // Wrong/archived epoch must be refused.
      const wrongEpoch = await h.call('/concierge/answer', {
        method: 'POST',
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 't-1', attentionId: 'att-1', label: 'SQLite', channelId: 'ch-other', epoch: 2 }),
      })
      expect(wrongEpoch.status).toBe(400)

      // Valid answer must use ticket's own conversation (not mismatched channelId) and deployment sender ('finch').
      const ok = await h.call('/concierge/answer', {
        method: 'POST',
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 't-1', attentionId: 'att-1', label: 'SQLite', channelId: 'ch-other', epoch: 1 }),
      })
      expect(ok.status).toBe(200)
      const lines = readFileSync(join(h.dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatchObject({ from: 'finch', conversation: 'ch-main', thread: 'panel-abc', epoch: 1 })
    } finally { await h.dispose() }
  })
})

describe('runProbe command environment sanitization', () => {
  it('does not leak secret environment variables to shell probes', async () => {
    process.env.DSH_TEST_SECRET_TOKEN = 'super-secret-value'
    try {
      const command = process.platform === 'win32'
        ? 'if defined DSH_TEST_SECRET_TOKEN (echo tok=%DSH_TEST_SECRET_TOKEN%) else (echo tok=empty)'
        : 'echo "tok=${DSH_TEST_SECRET_TOKEN:-empty}"'
      const result = await runProbe({ id: 'env-check', type: 'command', command })
      expect(result.ok).toBe(true)
      expect(result.detail).toBe('tok=empty')
    } finally { delete process.env.DSH_TEST_SECRET_TOKEN }
  })
})
