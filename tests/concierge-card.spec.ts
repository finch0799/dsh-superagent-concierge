/**
 * What a ticket card on the Concierge page shows, run against the real `assets/concierge.html`: a card is read while
 * scanning, so it carries the ticket's title, what the worker is doing, and the question when one waits for a person —
 * and the audit detail (id, rounds, queued time) stays in the drawer instead.
 *
 * The page's functions are not exported, so the script is evaluated in a jsdom document and its functions read off the
 * global scope, the way the browser runs them.
 */
// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

const page = readFileSync(join(import.meta.dirname, '..', 'assets', 'concierge.html'), 'utf8')

/** The page's script body: the last `<script>` block, which holds the panel's own functions. */
function panelScript(): string {
  const blocks = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!)
  const block = blocks.find((body) => body.includes('function card('))
  expect(block, 'the page no longer defines card()').toBeDefined()
  return block!
}

type Api = {
  card: (ticket: Record<string, unknown>) => string
  waitLabel: (ticket: Record<string, unknown>) => string
}

let api: Api

beforeAll(() => {
  // The script ends by wiring listeners and starting a poll loop; only its pure functions are called here, so it is cut
  // where the first listener is attached (after every function it defines).
  const body = panelScript().split('fbCrumbs.addEventListener')[0]!
  // Elements are looked up at load time, so every lookup answers a stub that accepts any call.
  const stub: Record<string, unknown> = new Proxy({}, {
    get: (_target, key) => key === 'classList' || key === 'style' || key === 'dataset'
      ? stub
      : typeof key === 'string' && key in { value: 1, textContent: 1, innerHTML: 1, scrollTop: 1 } ? '' : () => stub,
    set: () => true,
  })
  const document = { getElementById: () => stub, addEventListener: () => undefined, querySelector: () => null } as unknown as Document
  const factory = new Function('window', 'document', 'EventSource', 'fetch',
    `${body}\nreturn { card, waitLabel }`)
  api = factory({ addEventListener: () => undefined }, document, class {}, () => Promise.reject(new Error('no server'))) as Api
})

/** A ticket as the panel's state holds one. */
const ticket = (fields: Record<string, unknown> = {}) => ({
  id: 'ticket-abcdef123456', title: '修登录跳转', stage: 'working', createdAt: new Date(Date.now() - 90_000).toISOString(),
  updatedAt: new Date().toISOString(), steps: [], assignments: [], channels: [], inputs: [], undelivered: [],
  ...fields,
})

describe('a card', () => {
  it('carries the question when one waits for a person, so scanning the stream answers "what am I asked"', () => {
    const html = api.card(ticket({ stage: 'person/answer', attention: '用哪个分支发布？' }))
    expect(html).toContain('用哪个分支发布？')
    expect(html).toContain('card-ask')
  })

  it('keeps the id and the round count out of the card, where they were noise', () => {
    const html = api.card(ticket({ rounds: 3 }))
    // The id still rides on the buttons and the card itself — they are what a click carries — but nothing shows it.
    const text = html.replace(/<[^>]*>/g, '')
    expect(text).not.toContain('ticket-a')
    expect(text).not.toContain('3 轮')
  })

  it('offers the worker’s suggested answers as buttons, so a decision costs a click', () => {
    const html = api.card(ticket({ stage: 'person/answer', attention: '走哪条？', attentionId: 'att-1',
      attentionOptions: [{ label: '改成 onclick' }, { label: '等 WebKit 修', recommended: true }] }))
    expect(html).toContain('data-answer="ticket-abcdef123456"')
    expect(html).toContain('data-attention="att-1"')
    expect(html).toContain('data-label="改成 onclick"')
    expect(html).toContain('推荐')
  })

  it('carries the question identity on every option, so a stale card cannot answer a replaced question', () => {
    const html = api.card(ticket({ stage: 'person/answer', attention: '走哪条？', attentionId: 'att-9',
      attentionOptions: [{ label: 'A' }, { label: 'B' }] }))
    expect((html.match(/data-attention="att-9"/g) ?? []).length).toBe(2)
  })

  it('offers no buttons for an open question', () => {
    const html = api.card(ticket({ stage: 'person/answer', attention: '用哪个分支？', attentionId: 'att-2' }))
    expect(html).not.toContain('data-answer=')
  })

  it('shows the live steps instead of a summary while it works', () => {
    const html = api.card(ticket({ summary: '摘要文字', live: [{ at: new Date().toISOString(), tool: 'Edit', detail: 'a.ts' }] }))
    expect(html).toContain('Edit')
    expect(html).not.toContain('摘要文字')
  })
})

describe('the time a card reports', () => {
  it('does not count while a ticket waits for an answer', () => {
    // A clock still ticking reads as "still working", which is the opposite of what this stage means.
    expect(api.waitLabel(ticket({ stage: 'person/answer', updatedAt: new Date(Date.now() - 60_000).toISOString() })))
      .toBe('在等你回答 · 1 分')
    expect(api.card(ticket({ stage: 'person/answer' }))).toContain('在等你回答')
  })

  it('says only that an answer is wanted when it has waited a moment', () => {
    expect(api.waitLabel(ticket({ stage: 'person/answer', updatedAt: new Date().toISOString() }))).toBe('在等你回答')
  })

  it('leaves a working ticket to the usual clock', () => {
    expect(api.waitLabel(ticket({ stage: 'working' }))).toBe('')
  })
})
