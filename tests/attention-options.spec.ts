/**
 * Suggested answers on a question for a person: what the engine accepts, and when a new question replaces the old one. The
 * choices are part of the question's identity, so a stale card cannot answer a question that has been replaced.
 *
 * The fixture mirrors `core-engine.spec.ts`: a real Engine over in-memory repositories, with an Executor stand-in that lets
 * the test start assignments the way a real one would.
 */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, runningAssignment } from '../src/core/index.ts'
import type { Assessor, Assignment, Candidate, Executor, OutboundMessage, Policy, Ticket, Trigger } from '../src/core/index.ts'

const member = { source: 'chat', id: 'alice' }
const trigger = (id: string): Trigger => ({ id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true,
  at: `2026-09-23T00:00:${id.padStart(2, '0')}Z`, text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {} })

function harness() {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const launches: [Ticket, Assignment][] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
  const executor: Executor = { start: vi.fn((ticket: Ticket, assignment: Assignment) => { launches.push([ticket, assignment]) }),
    deliver: vi.fn(), stop: vi.fn() }
  const outbox: OutboundMessage[] = []
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => true }
  const engine = new Engine({ repo, policy: () => policy, assessor, executor,
    scope: { scope: () => ({ listened: true, observed: false }) },
    outbox: { send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
      status: id => outbox.some(item => item.id === id) ? 'pending' : undefined, withdraw: () => {} },
    now: () => '2026-09-23T00:01:00.000Z' })
  const settle = () => { for (const [ticket, assignment] of launches.splice(0)) engine.assignmentStarted(ticket.id, assignment.id) }
  return { engine, repo, requests, settle }
}

/** An engine with one accepted, running ticket. */
function running() {
  const h = harness()
  h.engine.receive(trigger('1')); h.engine.evaluateDue()
  const candidate = h.requests.at(-1)!
  h.engine.decide(candidate.triggers[0]!.id, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested',
    acknowledgement: 'ok', evalId: candidate.evalId })
  h.settle()
  const ticket = h.repo.tickets.list().find(item => runningAssignment(item))!
  return { ...h, ticketId: ticket.id }
}

const options = [{ label: '改成 onclick' }, { label: '等 WebKit 修', recommended: true as const }]

describe('suggested answers', () => {
  it('keeps the choices on the question, so a card can offer them', () => {
    const { engine, ticketId } = running()
    const updated = engine.report(ticketId, { state: 'progress', summary: '两条路都试过', question: '走哪条？', options })
    expect(updated.attention).toMatchObject({ question: '走哪条？', options })
  })

  it('refuses choices without a question', () => {
    const { engine, ticketId } = running()
    expect(() => engine.report(ticketId, { state: 'progress', summary: 'x', options })).toThrow(UserError)
  })

  it('refuses a choice nobody could pick between', () => {
    const { engine, ticketId } = running()
    expect(() => engine.report(ticketId, { state: 'progress', summary: 'x', question: '走哪条？', options: [{ label: '只有一条' }] }))
      .toThrow(UserError)
  })

  it('refuses two recommended answers', () => {
    const { engine, ticketId } = running()
    const two = [{ label: 'A', recommended: true as const }, { label: 'B', recommended: true as const }]
    expect(() => engine.report(ticketId, { state: 'progress', summary: 'x', question: '走哪条？', options: two })).toThrow(UserError)
  })

  it('gives a question with different choices a new id, so a stale card cannot answer the old one', () => {
    const { engine, ticketId } = running()
    const first = engine.report(ticketId, { state: 'progress', summary: 'x', question: '走哪条？', options })
    const second = engine.report(ticketId, { state: 'progress', summary: 'y', question: '走哪条？',
      options: [{ label: '换个说法' }, { label: '再换一个' }] })
    expect(second.attention!.id).not.toBe(first.attention!.id)
  })

  it('keeps the same id when the same question and choices are repeated', () => {
    const { engine, ticketId } = running()
    const first = engine.report(ticketId, { state: 'progress', summary: 'x', question: '走哪条？', options })
    const again = engine.report(ticketId, { state: 'progress', summary: 'y', question: '走哪条？', options })
    expect(again.attention!.id).toBe(first.attention!.id)
  })

  it('leaves an open question without choices as it was', () => {
    const { engine, ticketId } = running()
    const updated = engine.report(ticketId, { state: 'progress', summary: 'x', question: '用哪个分支？' })
    expect(updated.attention).not.toHaveProperty('options')
  })
})
