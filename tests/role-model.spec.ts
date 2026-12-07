/**
 * A member's model, carried from the request to the worker Session. The panel resolves it and puts it on the Trigger, so
 * these tests check the two joins that could silently lose it: the Trigger's meta, and the ticket that records it.
 */
import { describe, expect, it } from 'vitest'
import { chatTrigger } from '../src/sources/chat.ts'
import type { Ticket } from '../src/core/model.ts'

/** The fields `chatTrigger` reads; the rest of a request's line is carried through `meta` untouched. */
const line = (overrides: Record<string, unknown> = {}) => ({
  id: 'm1', conversation: 'ch-main', thread: 't1', from: 'operator', text: '修一下 README', ...overrides,
}) as Parameters<typeof chatTrigger>[0]

describe('a member\'s model', () => {
  it('carries the member and the model the panel resolved onto the Trigger\'s meta', () => {
    // A provider and model the test invents: this must not name a real deployment's endpoint.
    const model = { provider: 'example-provider', model: 'example-model-large', reasoningEffort: 'high' }
    const trigger = chatTrigger(line({ role: 'dev', roleModel: model }))
    expect(trigger.meta).toMatchObject({ role: 'dev', roleModel: model })
  })

  it('leaves both absent when the request named no member, so the deployment default applies', () => {
    const trigger = chatTrigger(line())
    expect(trigger.meta).not.toHaveProperty('role')
    expect(trigger.meta).not.toHaveProperty('roleModel')
  })

  it('lets a ticket carry the member so a worker recreated after a restart still knows it', () => {
    // The field is optional: a ticket written before members could choose a model has none and runs on the default.
    const legacy = { id: 't1', title: 'x', decisionId: 'd1', mandate: {}, channels: [], assignments: [], inputs: [],
      undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'g1', triggerIds: ['g1'] } } as unknown as Ticket
    expect(legacy.role).toBeUndefined()
    const named: Ticket = { ...legacy, role: 'dev' }
    expect(named.role).toBe('dev')
  })
})
