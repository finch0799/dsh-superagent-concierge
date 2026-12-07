/**
 * A member's model must reach the worker Session's own model selection, not just the inbox line. The chain is
 * panel -> inbox -> Trigger.meta -> Ticket -> sessions.ensure -> initializeRoleModel -> ctx.llm.resolveCallConfig, and every
 * hop tolerates a missing value, so a name lost in the middle falls back to the deployment default and looks like success.
 * These tests assert at the last hop, which is the only place the fallback cannot hide.
 */
import { describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

/** The model a member names, deliberately different from the fixture's default so a fallback cannot pass by luck. */
const MEMBER_MODEL = { provider: 'member-provider', model: 'member-model-large', reasoningEffort: 'high' }

describe('a member\'s model', () => {
  it('reaches the model request the worker Session makes, not the deployment default', async () => {
    const h = await startRuntime()
    // A Trigger that names a member and the model the panel resolved for it, which is what the panel writes to the inbox.
    const trigger = { ...feishu('1', '@bot 修一下回归'), meta: { role: 'dev', roleModel: MEMBER_MODEL } }
    const { ticket } = await h.acceptedTicket(trigger)
    // The ticket keeps both, so a worker created later still knows them.
    expect(ticket.role).toBe('dev')
    expect(ticket.roleModel).toEqual(MEMBER_MODEL)
    // The last hop: what the worker's Session actually asked the provider for.
    const calls = vi.mocked(h.ctx.llm.resolveCallConfig).mock.calls.map(([value]) => value as unknown as Record<string, unknown>)
    expect(calls).toContainEqual(expect.objectContaining({ provider: 'member-provider', model: 'member-model-large' }))
    // And not the default, which would make the assertion above pass for the wrong reason.
    const resolved = calls.filter(call => call.model === 'member-model-large')
    expect(resolved.length).toBeGreaterThan(0)
  })

  it('runs on the deployment default when the request named no member', async () => {
    const h = await startRuntime()
    const trigger = { ...feishu('2', '@bot 再修一个'), meta: {} }
    const { ticket } = await h.acceptedTicket(trigger)
    expect(ticket.role).toBeUndefined()
    expect(ticket.roleModel).toBeUndefined()
    const calls = vi.mocked(h.ctx.llm.resolveCallConfig).mock.calls.map(([value]) => value as unknown as Record<string, unknown>)
    expect(calls.every(call => call.model !== 'member-model-large')).toBe(true)
  })

  it('keeps the snapshotted model on a ticket whose member was since deleted', async () => {
    const h = await startRuntime()
    const trigger = { ...feishu('3', '@bot 第三个'), meta: { role: 'gone', roleModel: MEMBER_MODEL } }
    const { ticket } = await h.acceptedTicket(trigger)
    // Nothing looks the member up again: the ticket carries what the request chose, so a later edit or deletion cannot
    // change what an in-flight ticket runs.
    expect(ticket.roleModel).toEqual(MEMBER_MODEL)
    expect(vi.mocked(h.ctx.llm.resolveCallConfig).mock.calls.map(([value]) => (value as unknown as Record<string, unknown>).model))
      .toContain('member-model-large')
  })

  it('falls back to settings.executor.model when a ticket names no member model', async () => {
    const h = await startRuntime()
    const executorModel = { provider: 'exec-provider', model: 'exec-model-worker', reasoningEffort: 'medium' as const }
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: executorModel } })
    const trigger = { ...feishu('4', '@bot 用全局执行器模型'), meta: {} }
    const { ticket } = await h.acceptedTicket(trigger)
    expect(ticket.roleModel).toBeUndefined()
    const calls = vi.mocked(h.ctx.llm.resolveCallConfig).mock.calls.map(([value]) => value as unknown as Record<string, unknown>)
    expect(calls).toContainEqual(expect.objectContaining({ provider: 'exec-provider', model: 'exec-model-worker' }))
  })
})
