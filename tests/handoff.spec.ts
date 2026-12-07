/**
 * The hand-off one generation leaves the next: the note is built from stored facts, capped at a budget, and trimmed by
 * priority rather than dropped whole. Written against the pure builder so the ordering rule is one assertion.
 */
import { describe, expect, it } from 'vitest'
import { draftHandoff, HANDOFF_LIMIT, handoffNote } from '../src/concierge-handoff.ts'
import type { Ticket } from '../src/core/model.ts'

/** A ticket with only the fields the note reads. */
const ticket = (title: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id: title, title, decisionId: 'd', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
    actor: { source: 'chat', id: 'op' }, scope: title },
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
  origin: { triggerId: 't', triggerIds: ['t'] }, ...overrides,
} as Ticket)

describe('the hand-off note', () => {
  it('names the tickets still in flight before the ones that finished, and says what each was doing', () => {
    const note = handoffNote({ epoch: 2, tickets: [
      { title: '已完成的活', stage: 'ended', open: false, outcome: '改好了' },
      { title: '在等评审的活', stage: 'person/review', open: true },
    ] })
    expect(note).toContain('第 2 轮')
    expect(note.indexOf('在等评审的活')).toBeLessThan(note.indexOf('已完成的活'))
    expect(note).toContain('仍在途')
    expect(note).toContain('本代已完成')
    expect(note).toContain('改好了')
  })

  it('keeps the agreements between the in-flight work and the history', () => {
    const note = handoffNote({ epoch: 1, tickets: [{ title: '在途', stage: 'working', open: true }],
      agreements: ['别动 src/core/', '按钮不要圆角'] })
    expect(note).toContain('约定')
    expect(note.indexOf('在途')).toBeLessThan(note.indexOf('别动 src/core/'))
    expect(note).toContain('按钮不要圆角')
  })

  it('drops a section with its heading rather than claiming nothing is in flight', () => {
    const note = handoffNote({ epoch: 1, tickets: [{ title: '完成的', stage: 'ended', open: false }] })
    expect(note).not.toContain('仍在途')
    expect(note).toContain('本代已完成')
  })

  it('trimmed to a budget, it drops whole lines from the end and keeps the in-flight ones', () => {
    const tickets = [
      { title: '在途的票', stage: 'working', open: true },
      ...Array.from({ length: 40 }, (_, index) => ({ title: `已完成的第 ${index} 张票`, stage: 'ended', open: false,
        outcome: '一些很长的结果描述'.repeat(6) })),
    ]
    const note = handoffNote({ epoch: 3, tickets }, 600)
    expect(note.length).toBeLessThanOrEqual(600)
    // What has to survive is the list of what will report into this generation, not the history.
    expect(note).toContain('在途的票')
    expect(note).not.toContain('已完成的第 39 张票')
  })

  it('shortens every finished ticket once before it drops any of them', () => {
    // Enough finished tickets that both passes run. Shortening alone must make them fit: dropping a ticket per pass, as an
    // earlier version did, would halve the list here even though the whole list fits once the summaries are gone.
    const tickets = [
      { id: 't-open', title: '在途的票', stage: 'working', open: true },
      ...Array.from({ length: 6 }, (_, index) => ({ id: `t-${index}`, title: `票 ${index}`, stage: 'ended', open: false, outcome: '长'.repeat(150) })),
    ]
    const note = handoffNote({ epoch: 2, tickets }, 400)
    expect(note.length).toBeLessThanOrEqual(400)
    expect(note).toContain('t-open 在途的票')
    // Every finished ticket kept its id, title and stage so orchestrator_read can still look it up; none of the summaries survived.
    for (const index of [0, 1, 2, 3, 4, 5]) expect(note).toContain(`t-${index} 票 ${index}（ended）`)
    expect(note).not.toContain('长长长')
  })

  it('drops the oldest finished tickets only once shortening is not enough', () => {
    const tickets = [
      { title: '在途的票', stage: 'working', open: true },
      ...Array.from({ length: 30 }, (_, index) => ({ title: `很长很长很长的票号 ${index}`, stage: 'ended', open: false })),
    ]
    const note = handoffNote({ epoch: 2, tickets }, 300)
    expect(note.length).toBeLessThanOrEqual(300)
    expect(note).toContain('在途的票')
    expect(note).toContain('票号 0')
    expect(note).not.toContain('票号 29')
  })

  it('never exceeds the limit it was given, even when the header alone is longer', () => {
    const note = handoffNote({ epoch: 9, tickets: [{ title: 'x', stage: 'working', open: true }] }, 10)
    expect(note.length).toBeLessThanOrEqual(10)
  })

  it('always fits the default budget, however many tickets there are', () => {
    const tickets = Array.from({ length: 500 }, (_, index) => ({ title: `票 ${index}`.repeat(4), stage: 'ended', open: false,
      outcome: '结果'.repeat(80) }))
    expect(handoffNote({ epoch: 5, tickets }).length).toBeLessThanOrEqual(HANDOFF_LIMIT)
  })

  it('says a generation closed even when it left nothing', () => {
    expect(handoffNote({ epoch: 4, tickets: [] })).toContain('第 4 轮')
  })
})

describe('the draft the panel offers before archiving', () => {
  it('reads its facts from the stored tickets, naming stages and the last report', () => {
    const note = draftHandoff([ticket('修登录', { ended: { at: '', by: 'worker', outcome: 'ready' },
      assignments: [{ id: 'a', state: 'ended', createdAt: '', report: { state: 'ready', summary: '改了三点，测试全绿' } }] } as unknown as Partial<Ticket>)], 2)
    expect(note).toContain('修登录')
    expect(note).toContain('改了三点，测试全绿')
    expect(note).toContain('本代已完成')
  })

  it('counts an open ticket as in flight, whatever stage it is waiting in', () => {
    const note = draftHandoff([ticket('等答复', { attention: { question: '用哪个分支？', askedAt: '' } } as unknown as Partial<Ticket>)], 1)
    expect(note).toContain('仍在途')
    expect(note).toContain('等答复')
    expect(note).toContain('person/answer')
  })
})
