/**
 * What archiving a generation decides before anything is written: which tickets hold it back, and what the hand-off says. These
 * were the panel's two answers that could disagree with each other — the preview shown and the text injected — so they live in
 * functions that read stored facts rather than in the closure that reads files.
 */
import { describe, expect, it } from 'vitest'
import { archivePreview, handoffFor, inFlight } from '../src/concierge-archive.ts'
import { HANDOFF_LIMIT } from '../src/concierge-handoff.ts'
import { readGenerations, type GenerationStore } from '../src/concierge-epoch.ts'
import type { Ticket } from '../src/core/model.ts'

/** A ticket with only the fields this module reads. */
const ticket = (id: string, fields: Partial<Ticket> = {}): Ticket => ({
  id, title: id, decisionId: 'd', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
    actor: { source: 'chat', id: 'op' }, scope: id }, channels: [], assignments: [], inputs: [], undelivered: [],
  createdAt: '2026-01-15T00:00:00.000Z', updatedAt: '', origin: { triggerId: 't', triggerIds: ['t'] }, ...fields,
} as Ticket)

/** A ticket whose address names the generation it was opened in. */
const opened = (id: string, epoch: number | undefined, conversation = 'ch-main', fields: Partial<Ticket> = {}): Ticket =>
  ticket(id, { channels: [{ source: 'chat', thread: `chat:${conversation}:t`, address: {
    conversation, thread: 't', ...epoch !== undefined ? { epoch: String(epoch) } : {} } }], ...fields })

const store: GenerationStore = {
  workspaces: [{ id: 'ws-main', name: 'main', currentEpoch: 2, epochs: [{ epoch: 1, archivedAt: '2026-01-01T00:00:00.000Z' }] }],
  channels: [
    { id: 'ch-main', workspaceId: 'ws-main', kind: 'group', name: '全员群' },
    { id: 'ch-dm', workspaceId: 'ws-main', kind: 'dm', name: '私聊' },
  ],
}
const generations = readGenerations(store)

describe('which tickets hold an archive back', () => {
  it('counts a ticket a worker is computing for', () => {
    // A running assignment with no report yet: the stage a rotation would strand.
    expect(inFlight([opened('a', 1, 'ch-main', { assignments: [{ id: 'x', state: 'running', createdAt: '' }] })])
      .map(item => item.id)).toEqual(['a'])
  })

  it('lets a ticket waiting for a person through, which the old `!ended` rule refused', () => {
    // This is the case that made an archive impossible for hours: a ticket sitting in review is not computing.
    const reviewing = opened('b', 1, 'ch-main', { assignments: [{ id: 'x', state: 'ended', createdAt: '',
      report: { state: 'ready', summary: 'done', at: '' } }] })
    const answering = opened('c', 1, 'ch-main', { attention: { id: 'a1', question: 'which branch?' } })
    expect(inFlight([reviewing, answering])).toEqual([])
  })

  it('does not count an ended ticket', () => {
    expect(inFlight([opened('d', 1, 'ch-main', { ended: { at: '', by: 'executor', outcome: 'completed' } })])).toEqual([])
  })

  it('counts a ticket whose launch is still queued, and lets an idle one through', () => {
    // No assignment yet: the stage says working/queued, which a rotation would strand.
    const queued = opened('queued', 1)
    // A report of `waiting` with its turn over: nothing to strand, so it must not hold the archive.
    const idle = opened('idle', 1, 'ch-main', { assignments: [{ id: 'x', state: 'ended', createdAt: '',
      report: { state: 'waiting', summary: 'waiting for input', at: '' } }] })
    expect(inFlight([queued, idle]).map(item => item.id)).toEqual(['queued'])
  })
})

describe('what a generation has to show for itself', () => {
  const sent = [
    { conversation: 'ch-main', epoch: 2, at: '2026-02-01T00:00:00.000Z' },
    { conversation: 'ch-main', epoch: 1, at: '2026-01-15T00:00:00.000Z' },
    // An old line that named the workspace instead of the channel: the alias has to resolve it.
    { conversation: 'main', epoch: 2, at: '2026-02-02T00:00:00.000Z' },
    // Another workspace's conversation is not this generation's business.
    { conversation: 'elsewhere', epoch: 2, at: '2026-02-02T00:00:00.000Z' },
  ]

  it('counts the messages of this workspace and this generation only', () => {
    // The replies are a separate sum: dropping that term has to fail one of these.
    const replies = [
      { conversation: 'ch-main', epoch: 2, at: '2026-02-01T00:00:00.000Z' },
      { conversation: 'ch-main', epoch: 1, at: '2026-01-15T00:00:00.000Z' },
    ]
    const preview = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent, replies,
      tickets: [] })
    // Two of the four sent, one of the two replies: the other generation's lines and the other conversation's line are left out.
    expect(preview.messages).toBe(3)
  })

  it('counts a message that names no generation by when it was written', () => {
    // An old line has no generation field; its own time has to place it, or it would never appear in any view.
    const legacy = [{ conversation: 'ch-main', at: '2026-01-15T00:00:00.000Z' }]
    expect(archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: legacy, replies: [], tickets: [] }).messages).toBe(1)
    expect(archivePreview({ store, workspaceId: 'ws-main', epoch: 1, generations, sent: legacy, replies: [], tickets: [] }).messages).toBe(0)
  })

  it('does not let two workspaces claim one another through a repeated default group name', () => {
    // The interface names every workspace's first group `全员群`. If that name were an alias for both, each workspace's archive
    // would count the other's history — and the one read last would own the name's archives, resetting the other's old lines to
    // the first generation.
    const two: GenerationStore = {
      workspaces: [
        { id: 'ws-main', name: 'main', currentEpoch: 1 },
        { id: 'ws-two', name: 'two', currentEpoch: 2, epochs: [{ epoch: 1, archivedAt: '2026-01-01T00:00:00.000Z' }] },
      ],
      channels: [
        { id: 'ch-main', workspaceId: 'ws-main', kind: 'group', name: '全员群' },
        { id: 'ch-two', workspaceId: 'ws-two', kind: 'group', name: '全员群' },
      ],
    }
    const shared = readGenerations(two)
    // An old line written as `全员群` belongs to one workspace only, the first that claimed the name.
    const legacy = [{ conversation: '全员群', at: '2025-12-01T00:00:00.000Z' }]
    expect(archivePreview({ store: two, workspaceId: 'ws-main', epoch: 1, generations: shared, sent: legacy, replies: [], tickets: [] }).messages).toBe(1)
    expect(archivePreview({ store: two, workspaceId: 'ws-two', epoch: 1, generations: shared, sent: legacy, replies: [], tickets: [] }).messages).toBe(0)
    // And the second workspace's archive did not wipe the first one's claim on the name.
    expect(shared.archives.get('全员群')).toEqual([])
    expect(shared.current.get('全员群')).toBe(1)
  })

  it('counts a finished ticket of this generation, and not one from an earlier one', () => {
    const preview = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: [], replies: [],
      tickets: [opened('mine', 2, 'ch-main', { ended: { at: '', by: 'executor', outcome: 'completed' } }),
        opened('older', 1, 'ch-main', { ended: { at: '', by: 'executor', outcome: 'completed' } }),
        opened('open', 2, 'ch-main')] })
    expect(preview.tickets).toBe(1)
    expect(preview.draft).toContain('mine')
    expect(preview.draft).not.toContain('older')
  })

  it('drafts a ticket whose address names no generation by when it was created', () => {
    // Such a ticket predates the field, so its opening time decides: created before the first archive closed, it belongs to the
    // first generation — and the same ticket created after it would belong to the second.
    const legacy = (at: string) => opened('legacy', undefined, 'ch-main', { createdAt: at, ended: { at, by: 'executor', outcome: 'completed' } })
    const first = archivePreview({ store, workspaceId: 'ws-main', epoch: 1, generations, sent: [], replies: [], tickets: [legacy('2025-12-01T00:00:00.000Z')] })
    expect(first.tickets).toBe(1)
    const second = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: [], replies: [], tickets: [legacy('2025-12-01T00:00:00.000Z')] })
    expect(second.tickets).toBe(0)
    // After the archive closed, the same shape belongs to the generation it was written in.
    const later = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: [], replies: [], tickets: [legacy('2026-01-15T00:00:00.000Z')] })
    expect(later.tickets).toBe(1)
  })

  it('drafts every ticket still in flight, whatever workspace it belongs to', () => {
    // One main Session receives every report in the state directory, so an in-flight ticket of another workspace still reports
    // into the generation being opened.
    const preview = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: [], replies: [],
      tickets: [opened('elsewhere-open', 2, 'other', { assignments: [{ id: 'x', state: 'running', createdAt: '' }] })] })
    expect(preview.draft).toContain('elsewhere-open')
  })

  it('counts a ticket opened before an archive and finished in the new generation under the generation it ended in', () => {
    const crossGen = opened('cross-gen', 1, 'ch-main', {
      createdAt: '2025-12-20T00:00:00.000Z',
      ended: { at: '2026-01-15T00:00:00.000Z', by: 'executor', outcome: 'completed' },
    })
    const gen2 = archivePreview({ store, workspaceId: 'ws-main', epoch: 2, generations, sent: [], replies: [], tickets: [crossGen] })
    expect(gen2.tickets).toBe(1)
    expect(gen2.draft).toContain('cross-gen')
  })
})

describe('what the archive injects', () => {
  it('uses the draft the preflight showed when the field was not submitted at all', () => {
    expect(handoffFor(undefined, 'the draft')).toEqual({ text: 'the draft' })
  })

  it('starts blank when the field was submitted empty, rather than falling back to the draft', () => {
    // The interface offers to clear the note; a fallback to the draft here would make that choice impossible to express.
    expect(handoffFor('   ', 'the draft')).toEqual({ text: '' })
  })

  it('takes what the person wrote', () => {
    expect(handoffFor('  my own note  ', 'the draft')).toEqual({ text: 'my own note' })
  })

  it('refuses a note longer than the budget, saying how long it was', () => {
    const tooLong = 'x'.repeat(HANDOFF_LIMIT + 1)
    const choice = handoffFor(tooLong, 'the draft')
    expect('refuse' in choice).toBe(true)
    expect('refuse' in choice ? choice.refuse : '').toContain(String(HANDOFF_LIMIT))
  })

  it('accepts a note exactly at the budget', () => {
    expect(handoffFor('x'.repeat(HANDOFF_LIMIT), 'the draft')).toEqual({ text: 'x'.repeat(HANDOFF_LIMIT) })
  })
})
