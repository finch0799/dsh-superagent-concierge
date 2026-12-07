import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, installModelSelection, modelSelectionProjectionDefinition, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  let state = modelSelectionProjectionDefinition.init(session.header, undefined as never)
  const fold = () => {
    state = modelSelectionProjectionDefinition.init(session.header, undefined as never)
    for (const event of session.snapshotEvents()) state = modelSelectionProjectionDefinition.apply(state, event)
    return state
  }
  const hostDefault = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const model = new AgentModel(fold, session, hostDefault)
  const agent = { ctx, session, model } as unknown as Agent
  installModelSelection(ctx)
  const record = (selection: ModelSelection) => {
    const event = session.append('request/header', { header: { config: selection }, reason: 'initial' } as never)
    ctx.emit('session/event', session, event)
  }
  return { ctx, agent, resolve, flush, record }
}
it('keeps initial routing on the role model without saving the host default', async () => {
  const { agent, record, flush } = await fixture()
  await initializeRoleModel(agent.ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  const selected = { provider: 'worker-provider', model: 'worker-model' }
  expect(agent.model.current()).toEqual(selected)
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  expect(agent.model.current()).toEqual(selected)
})
it('lets a later explicit selection win over the initial role model', async () => {
  const { agent } = await fixture()
  await initializeRoleModel(agent.ctx, agent, { provider: 'worker', model: 'one' })
  expect(agent.model.current()).toEqual({ provider: 'worker', model: 'one' })
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  expect(agent.model.current()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' } as never)
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(agent.ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual(existing)
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { agent, resolve } = await fixture()
  await initializeRoleModel(agent.ctx, agent, null)
  expect(agent.model.current()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(agent.ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
