/**
 * The readers that turn `inbox.jsonl` and `outbox.jsonl` into lines, and what they leave alone. A reader that filled in the
 * first generation for a missing one would defeat the filter that places such a line by its time, which is the only way a
 * reply of the second generation onward stays visible.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchTo, repliesOf } from '../src/concierge-lines.ts'
import { generationOf, inGeneration, readGenerations, type GenerationStore } from '../src/concierge-epoch.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'concierge-lines-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** A reply line as the file holds it. */
const reply = (id: string, fields: Record<string, unknown> = {}) => appendFileSync(join(dir, 'outbox.jsonl'),
  `${JSON.stringify({ id, conversation: 'ch-main', thread: 't', kind: 'reply', ticket: null, text: id, at: '2026-01-15T00:00:00.000Z', ...fields })}\n`)

describe('repliesOf', () => {
  it('leaves a line with no generation without one, so the filter can place it by its time', () => {
    reply('a')
    expect(repliesOf(dir)[0]).not.toHaveProperty('epoch')
  })

  it('drops a value that cannot be a generation rather than keeping it', () => {
    reply('a', { epoch: 0 })
    reply('b', { epoch: -1 })
    reply('c', { epoch: 1.5 })
    reply('d', { epoch: '2' })
    expect(repliesOf(dir).map(line => line.epoch)).toEqual([undefined, undefined, undefined, undefined])
  })

  it('keeps a usable generation as it stands', () => {
    reply('a', { epoch: 3 })
    expect(repliesOf(dir)[0]!.epoch).toBe(3)
  })

  it('skips a line a concurrent append cut in half', () => {
    reply('a')
    appendFileSync(join(dir, 'outbox.jsonl'), '{"id":"half"')
    expect(repliesOf(dir).map(line => line.id)).toEqual(['a'])
  })
})

describe('a line that carries no generation, read against the store', () => {
  const store: GenerationStore = {
    workspaces: [{ id: 'ws-main', name: 'main', currentEpoch: 2,
      epochs: [{ epoch: 1, archivedAt: '2026-01-01T00:00:00.000Z' }] }],
    channels: [{ id: 'ch-main', workspaceId: 'ws-main', kind: 'group', name: '全员群' }],
  }
  const generations = readGenerations(store)

  it('is placed by its time, so the view of the generation it was written in finds it', () => {
    // This is the shape of every reply written between archiving existing and the field being threaded through. Reading it as
    // the first generation would both hide it from the current view and invent a message in a generation it never belonged to.
    reply('late', { at: '2026-01-15T00:00:00.000Z' })
    const [line] = repliesOf(dir)
    expect(line).not.toHaveProperty('epoch')
    expect(generationOf(line!, generations)).toBe(2)
    expect(inGeneration(line!, null, generations)).toBe(true)
    expect(inGeneration(line!, 1, generations)).toBe(false)
  })

  it('is placed in the first generation when it was written before any archive', () => {
    reply('early', { at: '2025-12-31T23:59:00.000Z' })
    const [line] = repliesOf(dir)
    expect(generationOf(line!, generations)).toBe(1)
    expect(inGeneration(line!, 1, generations)).toBe(true)
  })

  it('a current reply therefore survives the current view, which is the regression this guards', () => {
    reply('current', { epoch: 2 })
    reply('legacy', { at: '2026-01-15T00:00:00.000Z' })
    reply('archived', { at: '2025-12-31T00:00:00.000Z' })
    expect(repliesOf(dir).filter(line => inGeneration(line, null, generations)).map(line => line.id)).toEqual(['current', 'legacy'])
  })
})

describe('dispatchTo', () => {
  it('writes the generation it is given, so a dispatched request is not filed as the first', () => {
    dispatchTo(dir, { id: 'r1', conversation: 'ch-main', thread: 't', from: 'op', text: 'x', epoch: 4 })
    expect(repliesOf(dir)).toEqual([])
    const line = readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim()
    expect(JSON.parse(line)).toMatchObject({ id: 'r1', epoch: 4 })
  })
})

describe('the ticket a hand-off names', () => {
  it('carries the id a reader can look up, and the question a person is being asked', async () => {
    const { draftHandoff } = await import('../src/concierge-handoff.ts')
    const note = draftHandoff([{ id: 'ticket-abc', title: '修登录', attention: { question: '用哪个分支？' },
      ended: undefined, assignments: [], channels: [], createdAt: '', updatedAt: '', decisionId: 'd',
      mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'chat', id: 'op' }, scope: 's' },
      inputs: [], undelivered: [], origin: { triggerId: 't', triggerIds: ['t'] } } as never], 1)
    expect(note).toContain('ticket-abc')
    expect(note).toContain('用哪个分支？')
  })
})
