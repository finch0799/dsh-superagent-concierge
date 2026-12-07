/**
 * The "needs a person" group on the Concierge page: what it draws, and what it leaves behind the footer. Run against the
 * real `assets/concierge.html`, because the rule and its one caller have to agree on which tickets count as approvals.
 */
// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

const page = readFileSync(join(import.meta.dirname, '..', 'assets', 'concierge.html'), 'utf8')

type Laned = { html: string }

let render: (tickets: Record<string, unknown>[], window?: string) => string

beforeAll(() => {
  const block = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!)
    .find((body) => body.includes('function renderLanes('))!
  const body = block.split('fbCrumbs.addEventListener')[0]!
  const stub: Record<string, unknown> = new Proxy({}, {
    get: (_t, key) => key === 'classList' || key === 'style' || key === 'dataset' ? stub
      : typeof key === 'string' && key in { value: 1, textContent: 1, innerHTML: 1, scrollTop: 1 } ? '' : () => stub,
    set: () => true,
  })
  const lanes = { set innerHTML(value: string) { html = value }, get innerHTML() { return html } } as unknown as HTMLElement
  let html = ''
  const document = {
    getElementById: (id: string) => (id === 'lanes' ? lanes : stub),
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as Document
  const factory = new Function('window', 'document', 'EventSource', 'fetch',
    `${body}\nreturn (tickets, win = 'all') => { state.tickets = tickets; chId = null; lanesWindow = win; renderLanes(); return lanes.innerHTML }`)
  render = factory({ addEventListener: () => undefined }, document, class {}, () => Promise.reject(new Error('no server'))) as (tickets: Record<string, unknown>[], window?: string) => string
})

/** A ticket waiting for a person, or working. */
const wait = (id: string, stage = 'person/answer') => ({
  id, title: `任务 ${id}`, stage, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:10:00.000Z',
  steps: [], assignments: [], channels: [], inputs: [], undelivered: [],
})

describe('the group a person has to act on', () => {
  it('shows every row while the group is small enough to read', () => {
    const html = render([wait('a'), wait('b'), wait('c', 'person/review')])
    expect(html).toContain('任务 a')
    expect(html).toContain('任务 c')
    expect(html).not.toContain('全部展开')
  })

  it('folds the surplus behind a footer once the group would stop being scannable', () => {
    const html = render(Array.from({ length: 9 }, (_, i) => wait(`t${i}`)))
    expect((html.match(/<div class="lane[" ]/g) ?? []).length).toBe(5)
    expect(html).toContain('还有 4 条')
  })

  it('counts every row in the heading, folded or not', () => {
    // The heading says how much waits for a person; the folding only decides how much is on screen.
    const html = render(Array.from({ length: 9 }, (_, i) => wait(`t${i}`)))
    expect(html).toMatch(/需你介入<span class="lg-n">9<\/span>/)
  })

  it('keeps a question ahead of a finished piece of work', () => {
    const html = render([wait('reviewed', 'person/review'), wait('asked', 'person/answer')])
    expect(html.indexOf('任务 asked')).toBeLessThan(html.indexOf('任务 reviewed'))
  })

  it('stops the clock on a row waiting for an answer, as the card does', () => {
    // A row that says "等你回答" and a clock still running reads as work in progress, which is the opposite of the stage.
    const html = render([{ ...wait('asked'), updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() }])
    expect(html).toContain('已等 5 分')
    expect(html).not.toMatch(/⏱\s*\d+\s*分/)
  })

  it('says the wait once, not twice, in a line that has to fit', () => {
    // The stage name is already on the line; repeating "在等你回答" beside it wrapped the row onto two lines.
    const html = render([{ ...wait('asked'), updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() }])
    expect(html).not.toContain('在等你回答')
    expect(html).toContain('等你回答')
  })

  it('puts the longest wait first, so the oldest question cannot sink', () => {
    // A window that always shows the newest five would starve the one that has waited a week.
    const html = render([
      { ...wait('fresh'), updatedAt: new Date(Date.now() - 60_000).toISOString() },
      { ...wait('oldest'), updatedAt: new Date(Date.now() - 7 * 24 * 3600_000).toISOString() },
      { ...wait('middle'), updatedAt: new Date(Date.now() - 3600_000).toISOString() },
    ])
    expect(html.indexOf('任务 oldest')).toBeLessThan(html.indexOf('任务 middle'))
    expect(html.indexOf('任务 middle')).toBeLessThan(html.indexOf('任务 fresh'))
  })

  it('says how long a wait has lasted in whole units, never in ticking seconds', () => {
    const day = render([{ ...wait('d'), updatedAt: new Date(Date.now() - 3 * 24 * 3600_000).toISOString() }])
    expect(day).toContain('已等 3 天')
    const hour = render([{ ...wait('h'), updatedAt: new Date(Date.now() - 3 * 3600_000).toISOString() }])
    expect(hour).toContain('已等 3 小时')
  })

  it('filters tickets by ISO-8601 updatedAt/createdAt for today and 3d time windows', () => {
    const recent = { ...wait('recent'), updatedAt: new Date(Date.now() - 2 * 3600_000).toISOString() }
    const twoDaysAgo = { ...wait('twoDays'), updatedAt: new Date(Date.now() - 2 * 24 * 3600_000).toISOString() }
    const tenDaysAgo = { ...wait('old'), updatedAt: new Date(Date.now() - 10 * 24 * 3600_000).toISOString() }

    const todayHtml = render([recent, twoDaysAgo, tenDaysAgo], 'today')
    expect(todayHtml).toContain('任务 recent')
    expect(todayHtml).not.toContain('任务 twoDays')
    expect(todayHtml).not.toContain('任务 old')

    const threeDayHtml = render([recent, twoDaysAgo, tenDaysAgo], '3d')
    expect(threeDayHtml).toContain('任务 recent')
    expect(threeDayHtml).toContain('任务 twoDays')
    expect(threeDayHtml).not.toContain('任务 old')
  })
})
