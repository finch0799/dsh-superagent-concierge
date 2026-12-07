/**
 * The generation a message belongs to, as the panel resolves it: which conversation values name a channel, which generation
 * was open when a line was written, and whether it belongs to the one being looked at. Written against the pure helpers so a
 * rule about aliases is one assertion rather than a whole store file.
 */
import { describe, expect, it } from 'vitest'
import { conversationAliases, generationAt, generationOf, generationsOf, inGeneration, readGenerations,
  type GenerationStore } from '../src/concierge-epoch.ts'

/** A store with two workspaces: one group and one direct message in the first, a group in the second. */
const store = (overrides: Partial<GenerationStore> = {}): GenerationStore => ({
  workspaces: [
    { id: 'ws-main', name: 'main', currentEpoch: 3,
      epochs: [{ epoch: 1, archivedAt: '2026-01-01T00:00:00.000Z' }, { epoch: 2, archivedAt: '2026-02-01T00:00:00.000Z' }] },
    { id: 'ws-docs', name: 'docs' },
  ],
  channels: [
    { id: 'ch-main', workspaceId: 'ws-main', kind: 'group', name: '全员群' },
    { id: 'ch-dm', workspaceId: 'ws-main', kind: 'dm', name: '私聊' },
    { id: 'ch-docs', workspaceId: 'ws-docs', kind: 'group', name: '文档组' },
  ],
  ...overrides,
})

describe('conversation aliases', () => {
  it('names a channel by id, by its id without the prefix, and by its own name', () => {
    // Order follows what is unambiguous first: the derived id, then the name it actually carries.
    expect(conversationAliases(store())['ch-main']).toEqual(['main', '全员群'])
  })

  it('gives the workspace name to its first group only, so a direct message does not claim that history', () => {
    const aliases = conversationAliases(store())
    expect(aliases['ch-main']).toContain('main')
    expect(aliases['ch-dm']).not.toContain('main')
  })

  it('does not let a channel name hijack another channel id or stripped id', () => {
    const colliding: GenerationStore = {
      workspaces: [
        { id: 'ws-a', name: 'A', currentEpoch: 3 },
        { id: 'ws-b', name: 'B', currentEpoch: 1 },
      ],
      channels: [
        { id: 'ch-ops', workspaceId: 'ws-a', kind: 'group', name: '运维组' },
        { id: 'ch-other', workspaceId: 'ws-b', kind: 'group', name: 'ops' },
      ],
    }
    const aliases = conversationAliases(colliding)
    expect(aliases['ch-ops']).toContain('ops')
    expect(aliases['ch-other']).not.toContain('ops')
    const gens = generationsOf(colliding)
    expect(gens.get('ops')).toBe(3)
    expect(gens.get('ch-ops')).toBe(3)
    expect(gens.get('ch-other')).toBe(1)
  })
})

describe('the generation of a conversation', () => {
  it('resolves every alias of a channel to its workspace\'s current generation', () => {
    const generations = generationsOf(store())
    expect(generations.get('ch-main')).toBe(3)
    expect(generations.get('全员群')).toBe(3)
    // An old message that stored the workspace name as its conversation belongs to the same generation as the channel it
    // went to.
    expect(generations.get('main')).toBe(3)
  })

  it('reads a workspace without a generation as the first, so data written before archiving needs no migration', () => {
    expect(generationsOf(store()).get('ch-docs')).toBe(1)
  })

  it('leaves a conversation no channel claims out, which the callers read as the first generation', () => {
    expect(generationsOf(store()).has('someone-else')).toBe(false)
  })
})

describe('the generation a line without one was written in', () => {
  const archives = [{ epoch: 1, archivedAt: '2026-01-01T00:00:00.000Z' }, { epoch: 2, archivedAt: '2026-02-01T00:00:00.000Z' }]

  it('is the first before any archive closed, and one more for each closing before the line', () => {
    expect(generationAt(archives, '2025-12-31T23:59:59.000Z')).toBe(1)
    expect(generationAt(archives, '2026-01-15T00:00:00.000Z')).toBe(2)
    expect(generationAt(archives, '2026-03-01T00:00:00.000Z')).toBe(3)
  })

  it('counts a closing at the same instant as before the line, so a reply written as the archive commits is not lost', () => {
    expect(generationAt(archives, '2026-02-01T00:00:00.000Z')).toBe(3)
  })

  it('reads a line with no usable time as the first, which is what a hand-written test line is', () => {
    expect(generationAt(archives, undefined)).toBe(1)
    expect(generationAt(archives, 'not a time')).toBe(1)
    expect(generationAt(undefined, '2026-03-01T00:00:00.000Z')).toBe(1)
  })
})

describe('whether a line belongs to the generation being looked at', () => {
  const generations = readGenerations(store())

  it('keeps the current generation\'s lines and drops an archived one\'s, in the current view', () => {
    expect(inGeneration({ conversation: 'ch-main', epoch: 3 }, null, generations)).toBe(true)
    expect(inGeneration({ conversation: 'ch-main', epoch: 2 }, null, generations)).toBe(false)
  })

  it('places a line that carries no generation by when it was written, so a reply of a later generation is not dropped', () => {
    // This is the shape of every reply written between archiving existing and the field being threaded through: the current
    // view has to keep it, and a view of the generation it was written in has to find it.
    const line = { conversation: 'ch-main', at: '2026-01-15T00:00:00.000Z' }
    expect(generationOf(line, generations)).toBe(2)
    expect(inGeneration(line, null, generations)).toBe(false)
    expect(inGeneration(line, 2, generations)).toBe(true)
  })

  it('reads a line with neither a generation nor a time as the first, which is what every line before archiving is', () => {
    expect(inGeneration({ conversation: 'ch-main' }, 1, generations)).toBe(true)
    expect(inGeneration({ conversation: 'ch-main' }, null, generations)).toBe(false)
  })

  it('shows an archived generation by itself when one is named', () => {
    expect(inGeneration({ conversation: 'ch-main', epoch: 2 }, 2, generations)).toBe(true)
    expect(inGeneration({ conversation: 'ch-main', epoch: 3 }, 2, generations)).toBe(false)
    // An archived generation is a filter on its own, whatever the conversation now resolves to.
    expect(inGeneration({ conversation: 'unknown-channel', epoch: 2 }, 2, generations)).toBe(true)
  })

  it('files a conversation it cannot resolve by that conversation\'s own generation, not by a global one', () => {
    // Two workspaces on different generations: a line for the second is measured against the second, not the first.
    expect(inGeneration({ conversation: 'ch-docs', epoch: 1 }, null, generations)).toBe(true)
    expect(inGeneration({ conversation: 'ch-docs', epoch: 3 }, null, generations)).toBe(false)
  })
})
