/** Chat Source: Trigger shape, idempotence, the Channel, and intake through the Engine. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { apply as applyChat, chatKind, chatTrigger, notifyChatInboxWritten, SOURCE } from '../src/sources/chat.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

let dir: string
const stores: Store[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chat-')) })
/**
 * Windows refuses to unlink a SQLite file while the handle is still open, which a test run reaches right after the
 * last assertion. Close what the test opened, then retry briefly, instead of failing on a teardown race.
 */
afterEach(async () => {
  for (const store of stores.splice(0)) { try { store.close() } catch { /* already closed */ } }
  for (let attempt = 0; ; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); return }
    catch (error) {
      if (attempt >= 20) throw error
      await sleep(50)
    }
  }
})

function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(dir, 'db.sqlite'))
  stores.push(store)
  const settings = SettingsSchema.parse({
    policy: { sources: { chat: { allowed: [{ id: 'finch' }] } } },
    eval: { mode: 'auto' },
    sources: { chat: { enabled: true, config: { dropDir: dir, pollSeconds: 1 } } },
  })
  store.saveSettings(settings)
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(chatKind)
  const deployment = testDeployment({ github: undefined })
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const context = sourceContextOf(parts, chatKind)
  return { ...parts, ...context, store, engine, receive, executor }
}

describe('chat Trigger', () => {
  it('derives a stable id, names the conversation thread, and counts as addressed', () => {
    const one = chatTrigger({ id: 'm1', conversation: 'main', thread: 'main', from: 'finch', text: 'build it', at: '2026-01-01T00:00:00.000Z' }, dir)
    expect(one).toMatchObject({
      source: SOURCE,
      human: true,
      addressed: 'mention',
      actor: { source: SOURCE, id: 'finch' },
      threads: [{ source: SOURCE, id: 'main:main' }],
      text: 'build it',
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(one.channel?.address).toMatchObject({ conversation: 'main', thread: 'main', dir })
    // The same message always yields the same id: a replay after a restart stores nothing twice.
    expect(chatTrigger({ id: 'm1', conversation: 'main', thread: 'main', from: 'finch', text: 'build it', at: '2026-01-01T00:00:00.000Z' }, dir).id).toBe(one.id)
    expect(chatTrigger({ id: 'm2', conversation: 'main', thread: 'main', from: 'finch', text: 'build it' }, dir).id).not.toBe(one.id)
    expect(chatTrigger({ id: 'm1', conversation: 'other', thread: 'main', from: 'finch', text: 'build it' }, dir).id).not.toBe(one.id)
  })
  it('carries the generation the person wrote in, in meta and in the address a reply reads back', () => {
    const line = { id: 'm1', conversation: 'main', thread: 'main', from: 'finch', text: 'build it', epoch: 3 }
    const trigger = chatTrigger(line, dir)
    expect(trigger.meta).toMatchObject({ epoch: 3 })
    // The Channel writes the reply from the address, so the generation has to survive there too; every address value is text.
    expect(trigger.channel?.address).toMatchObject({ conversation: 'main', thread: 'main', dir, epoch: '3' })
  })
  it('leaves the generation out of the address for a message that names none, so its time decides', () => {
    const trigger = chatTrigger({ id: 'm1', conversation: 'main', thread: 'main', from: 'finch', text: 'build it' }, dir)
    // `meta` still says the first, which is what the Executor reads. The address leaves it out: filling in `1` there would
    // short-circuit the rule that places an old line by when it was written.
    expect(trigger.meta).toMatchObject({ epoch: 1 })
    expect(trigger.channel?.address).not.toHaveProperty('epoch')
  })
  it('separates two threads of one conversation', () => {
    const a = chatTrigger({ id: 'm1', conversation: 'main', thread: 'one', from: 'finch', text: 'x' }, dir)
    const b = chatTrigger({ id: 'm1', conversation: 'main', thread: 'two', from: 'finch', text: 'x' }, dir)
    expect(a.threads[0]!.id).toBe('main:one')
    expect(b.threads[0]!.id).toBe('main:two')
    expect(a.id).not.toBe(b.id)
  })
})

describe('chat kind contract', () => {
  it('listens to every message it produces and reports only its own health entry', () => {
    expect(chatKind.scope!({ meta: {} }, { dropDir: dir, pollSeconds: 1 })).toEqual({ listened: true, observed: false, row: 'main' })
    expect(chatKind.health).toEqual([SOURCE])
    expect(chatKind.kind).toBe(SOURCE)
  })
  it('validates its configuration, filling defaults and refusing unknown keys', () => {
    expect(chatKind.schema.parse({})).toEqual({ dropDir: '', pollSeconds: 2 })
    expect(chatKind.schema.safeParse({ dropDir: dir, extra: 1 }).success).toBe(false)
    expect(chatKind.schema.safeParse({ pollSeconds: 0 }).success).toBe(false)
  })
})

describe('chat Channel', () => {
  it('is reached by the delivery path with the generation, not only when a test calls it directly', async () => {
    const h = host()
    // The chain a real reply takes: Outbox → SourceRegistry → the kind's Channel. A test that calls `send` itself proves nothing
    // about it — that is exactly how a generation stopped at the registry once and stayed invisible.
    const delivered = await h.sources.send({ id: 'via-outbox', kind: 'reply', text: 'done',
      channel: { source: SOURCE, thread: 'chat:main:main', address: { conversation: 'main', thread: 'main', dir, epoch: '1' } } },
    h.commands, () => 4)
    expect(delivered).toBe('sent')
    expect(JSON.parse(readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim())).toMatchObject({ id: 'via-outbox', epoch: 4 })
  })
  it('appends one line per reply to outbox.jsonl, carrying the ticket and kind', async () => {
    const h = host()
    const outcome = await chatKind.channel!.send(h as never, {
      id: 'stable-1', channel: { source: SOURCE, thread: 'chat:main:main',
        address: { conversation: 'main', thread: 'main', dir } }, text: 'done', kind: 'reply', ticketId: 'ticket-1',
    })
    expect(outcome).toBe('sent')
    const written = JSON.parse(readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim())
    expect(written).toMatchObject({ id: 'stable-1', conversation: 'main', thread: 'main', kind: 'reply', ticket: 'ticket-1', text: 'done' })
    // A reply written before archiving existed, or for an address that names none, belongs to the first generation.
    expect(written).toMatchObject({ epoch: 1 })
  })
  it('files a reply under the generation open now, so a ticket that outlived its own generation still reports', async () => {
    const h = host()
    // A ticket accepted in the first generation finishes after an archive. Its request's address still names generation 1, so
    // filing by the address would put the result into a frozen generation the person cannot see.
    await chatKind.channel!.send({ commands: h.commands, generation: () => 3 } as never, {
      id: 'stable-3', channel: { source: SOURCE, thread: 'chat:main:main',
        address: { conversation: 'main', thread: 'main', dir, epoch: '1' } }, text: 'done', kind: 'reply',
    })
    expect(JSON.parse(readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim())).toMatchObject({ id: 'stable-3', epoch: 3 })
  })
  it('files a reply by the address when the host has no generation of its own', async () => {
    const h = host()
    await chatKind.channel!.send({ commands: h.commands } as never, {
      id: 'stable-4', channel: { source: SOURCE, thread: 'chat:main:main',
        address: { conversation: 'main', thread: 'main', dir, epoch: '2' } }, text: 'done', kind: 'reply',
    })
    expect(JSON.parse(readFileSync(join(dir, 'outbox.jsonl'), 'utf8').trim())).toMatchObject({ id: 'stable-4', epoch: 2 })
  })
  it('refuses to send when the address names no conversation directory', async () => {
    const h = host()
    await expect(chatKind.channel!.send(h as never, {
      id: 'x', channel: { source: SOURCE, thread: 'chat:main:main', address: { conversation: 'main', thread: 'main' } }, text: 't', kind: 'reply',
    })).rejects.toThrow()
  })
})

describe('chat intake through the Engine', () => {
  it('stores a person message once and evaluates it as an explicit request', async () => {
    const h = host()
    const trigger = chatTrigger({ id: 'm1', conversation: 'main', thread: 'main', from: 'finch', text: 'build it', at: '2026-01-01T00:00:00.000Z' }, dir)
    expect(await h.receive(trigger)).toBe('stored')
    expect(await h.receive(trigger)).toBe('duplicate')
    expect(h.engine.candidate(trigger.id)?.strength).toBe('explicit')
  })
  it('refuses a sender the Policy does not list', async () => {
    const h = host()
    const trigger = chatTrigger({ id: 'm9', conversation: 'main', thread: 'main', from: 'stranger', text: 'do work' }, dir)
    expect(await h.receive(trigger)).toBe('stored')
    // The gate refuses at decide time, not at intake.
    expect(() => h.engine.decide(trigger.id, { kind: 'accept', title: 'x', scope: 'x', reason: { code: 'explicitRouted' } })).toThrow()
  })
})

describe('a follow-up on the same thread', () => {
  it('reaches the same Ticket instead of opening a second one', async () => {
    const h = host()
    const first = chatTrigger({ id: 'a1', conversation: 'main', thread: 'work', from: 'finch', text: 'make a file' }, dir)
    await h.receive(first)
    const decision = h.engine.decide(first.id, { kind: 'accept', title: 'Make a file', scope: 'make a file', reason: { code: 'explicitRouted' } })
    const ticketId = (decision as { ticketId?: string }).ticketId!
    expect(ticketId).toBeTruthy()
    const second = chatTrigger({ id: 'a2', conversation: 'main', thread: 'work', from: 'finch', text: 'name it hello.txt' }, dir)
    await h.receive(second)
    const tickets = h.store.tickets.list()
    expect(tickets).toHaveLength(1)
    expect(tickets[0]!.id).toBe(ticketId)
    expect(tickets[0]!.inputs.some(input => input.kind === 'trigger' && (input as { triggerId?: string }).triggerId === second.id)).toBe(true)
  })
})

describe('chat instant wakeup', () => {
  it('picks up a new inbox line immediately when notifyChatInboxWritten() fires even under a 60s pollSeconds', async () => {
    const h = host()
    const slowSettings = SettingsSchema.parse({
      policy: { sources: { chat: { allowed: [{ id: 'finch' }] } } },
      eval: { mode: 'auto' },
      sources: { chat: { enabled: true, config: { dropDir: dir, pollSeconds: 60 } } },
    })
    h.store.saveSettings(slowSettings)
    const disposers: (() => void)[] = []
    const fakeCtx = {
      effect(fn: () => (() => void) | void) {
        const off = fn()
        if (typeof off === 'function') disposers.push(off)
      },
      orchestrator: {
        sources: { register: () => () => {} },
        context: () => h,
      },
    }
    applyChat(fakeCtx as never)
    try {
      // Allow the initial cold poll to finish and enter the 60s sleep.
      await sleep(40)
      const started = Date.now()
      appendFileSync(join(dir, 'inbox.jsonl'), JSON.stringify({
        id: 'wake-1', conversation: 'main', thread: 'fast', from: 'finch', text: 'instant wakeup test',
      }) + '\n')
      notifyChatInboxWritten()
      for (let i = 0; i < 30 && h.receive.mock.calls.length === 0; i++) await sleep(15)
      expect(h.receive).toHaveBeenCalledTimes(1)
      expect(Date.now() - started).toBeLessThan(1500)
    } finally {
      for (const off of disposers) off()
    }
  })
})
