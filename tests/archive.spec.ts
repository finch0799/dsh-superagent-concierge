/**
 * P1 acceptance for archiving a generation: the id that start-up resumes, the failure that changes nothing, and the
 * generation a new message lands in. Written against the parts of `Runtime` and the store that the panel calls, without
 * booting HTTP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Runtime } from '../src/app/runtime.ts'
import { KV } from '../src/kv.ts'
import { testMachine } from './fixtures/deployment.ts'

let directory: string
let runtime: Runtime | undefined

/** What `decorate` registered on a stand-in Agent, so a rotation can be checked for decorating the new Session. */
interface Recorded { sections: number; tools: string[]; restricts: unknown[]; guards: number }

/**
 * A stand-in Agent: `ensure` reads its id and session, `decorate` needs a prompt, skills and tools scope to register in, and
 * delivery and shutdown read its inbox and `cancel`. Where a notice lands is the one thing the rotation assertions watch.
 */
const agentFor = (id: string, recorded: Map<string, Recorded>) => {
  const own: Recorded = { sections: 0, tools: [], restricts: [], guards: 0 }
  recorded.set(id, own)
  const agentCtx = new Context()
  agentCtx.reflect.provide('systemPrompt', { section: () => { own.sections++; return () => {} } })
  agentCtx.reflect.provide('skills', { register: () => () => {} })
  // Every tool the preset has: `decorate` restricts to a subset of these, and nothing here reaches a model.
  const inherited = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill', 'grep', 'web_search']
  agentCtx.reflect.provide('tools', {
    register: (tool: { name: string }) => { own.tools.push(tool.name); return () => {} },
    get: (name: string) => inherited.includes(name) ? { name } : undefined,
    restrict: (rule: unknown) => { own.restricts.push(rule); return () => {} },
    guard: () => { own.guards++; return () => {} },
  })
  /** What was injected into this Session, in order: a hand-off note is the one thing a rotation writes. */
  const injected: string[] = []
  return {
    id, ctx: agentCtx, injected, status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    inject: (message: { content: { text?: string }[] }) => { injected.push(message.content[0]?.text ?? '') },
    cancel: () => {},
    whenIdle: async () => {},
    session: { header: { parentSession: undefined }, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
  }
}

/** What each stand-in Session was decorated with, by Session id, for the rotation assertions. */
let recorded: Map<string, Recorded>
/** The stand-in Agents by Session id: delivery checks that the registry still holds the one it was handed. */
let living: Map<string, ReturnType<typeof agentFor>>

/** The services a `Runtime` reads while starting, as `runtime.spec.ts` stubs them: none reaches a Source or a model. */
function services() {
  const controller = {
    // One agent per id, reused: `Sessions` keys its bindings by the agent object, and delivery compares it with the registry.
    resolveAgent: vi.fn(async (id: string) => {
      const agent = living.get(id) ?? agentFor(id, recorded)
      living.set(id, agent)
      return { agent }
    }),
    create: vi.fn(async () => ({})),
    rename: vi.fn(async () => ({})),
    modelCatalog: vi.fn(() => ({ default: undefined, routableProviders: [], groups: [], failures: [] })),
  }
  const agents = {
    get: vi.fn((id: string) => living.get(id)), list: vi.fn(() => []), on: vi.fn(() => () => {}),
  }
  return {
    agents, sessionController: controller,
    sessionPersistence: { flush: vi.fn(async () => {}), open: vi.fn(async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} })) },
    workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => {} },
    subprocess: { spawn: vi.fn() }, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) },
    webServer: { host: '127.0.0.1', port: 3082, register: () => () => {} },
    jobs: { service: { spawn: vi.fn(), list: vi.fn(() => []), on: vi.fn(() => () => {}) } },
  }
}

async function start(machine: Record<string, unknown> = {}): Promise<Runtime> {
  const ctx = new Context()
  for (const [name, service] of Object.entries(services())) ctx.reflect.provide(name, service)
  runtime = new Runtime(ctx, testMachine({ stateDir: directory, ...machine }), () => {})
  return runtime
}

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'archive-')); recorded = new Map(); living = new Map() })
/**
 * Windows refuses to remove a directory while a handle is still open, which a run reaches right after the last assertion.
 * `stop()` now waits for the initialization that writes `worker-bin`, so this retry is the second line only, for the file
 * handle Windows takes a moment to release — the same treatment `tests/chat.spec.ts` gives its SQLite file.
 */
afterEach(async () => {
  await runtime?.stop()
  runtime = undefined
  for (let attempt = 0; ; attempt++) {
    try { rmSync(directory, { recursive: true, force: true }); return }
    catch (error) {
      if (attempt >= 20) throw error
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
})

describe('archiving a generation', () => {
  it('moves the main Session to the next generation and keeps the first id where it is', async () => {
    const first = await start()
    const before = first.masterId
    expect(first.epoch).toBe(1)
    const rotated = await first.rotateGeneration()
    expect(rotated).toMatchObject({ previousMasterId: before, epoch: 2 })
    expect(rotated.masterId).not.toBe(before)
    expect(first.masterId).toBe(rotated.masterId)
    expect(first.epoch).toBe(2)
  })

  it('decorates the next generation\'s Session before it becomes the main Session', async () => {
    const first = await start()
    await first.ready
    const rotated = await first.rotateGeneration()
    // The new Session is created while the old id is still the main one. A decoration that reads the id would call it unknown,
    // leaving the generation a person talks to afterwards without a policy prompt, tools or restrictions.
    expect(recorded.get(rotated.masterId)).toMatchObject({ sections: 1 })
    expect(recorded.get(rotated.masterId)!.tools).toContain('orchestrator_route')
    expect(recorded.get(rotated.masterId)!.restricts).toHaveLength(1)
    expect(recorded.get(rotated.masterId)!.guards).toBe(1)
    // The archived Session keeps what it was given, and is not decorated a second time.
    expect(recorded.get(rotated.previousMasterId)).toMatchObject({ sections: 1 })
  })

  it('injects the hand-off into the new Session before the id moves, and changes nothing when it cannot', async () => {
    const first = await start()
    await first.ready
    const rotated = await first.rotateGeneration({ text: '第 1 轮留下的交接摘要。', requestId: 'handoff-1-2' })
    // The note lands in the Session that is about to take over, before it is the main one.
    expect(living.get(rotated.masterId)!.injected).toEqual(['第 1 轮留下的交接摘要。'])
    expect(first.masterId).toBe(rotated.masterId)
    expect(first.epoch).toBe(2)
    // The Session that was just closed received nothing more.
    expect(living.get(rotated.previousMasterId)!.injected).toEqual([])
  })

  it('leaves the generation alone when the hand-off cannot be delivered', async () => {
    const first = await start()
    await first.ready
    const previousId = first.masterId
    // A Session whose inbox refuses the notice: the archive must stop here rather than switch into a Session that never got
    // the note, because a generation that silently starts blank is the failure this step exists to remove.
    const refuse = () => { throw new Error('inbox closed') }
    const ctx = (first as unknown as { ctx: Context }).ctx
    const controller = ctx.sessionController as unknown as { resolveAgent: ReturnType<typeof vi.fn> }
    const inner = controller.resolveAgent.getMockImplementation()! as (id: string) => Promise<unknown>
    controller.resolveAgent.mockImplementation(async (id: string) => {
      const resolved = await inner(id) as { agent?: object }
      // Only the generation being created is refused; the one in charge must keep working.
      if (resolved.agent && id !== previousId) Object.assign(resolved.agent, { inject: refuse })
      return resolved
    })
    await expect(first.rotateGeneration({ text: '第 1 轮的交接摘要' })).rejects.toThrow(/inbox closed/)
    expect(first.masterId).toBe(previousId)
    expect(first.epoch).toBe(1)
  })

  it('resumes the archived id after a restart instead of deriving the first one again', async () => {
    const first = await start()
    const rotated = await first.rotateGeneration()
    // A restart must not fall back to the id formula, which would silently undo the rotation. The state directory lock is
    // released first: two live Runtimes over one directory are refused by design.
    await first.stop()
    runtime = undefined
    const reopened = await start()
    expect(reopened.masterId).toBe(rotated.masterId)
    expect(reopened.epoch).toBe(2)
  })

  it('leaves the id, the generation and the stored values untouched when the new Session cannot be created', async () => {
    const first = await start()
    const beforeId = first.masterId
    const beforeEpoch = first.epoch
    const ctx = (first as unknown as { ctx: Context }).ctx
    const controller = ctx.sessionController as unknown as {
      resolveAgent: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn>
    }
    // A new generation's Session does not exist yet, so `ensure` creates it; that creation is where a failure can happen.
    controller.resolveAgent.mockImplementation(async (id: string) => id.endsWith('-e2')
      ? { error: { code: 'session/not-found' } }
      : { agent: agentFor(id, recorded) })
    controller.create.mockRejectedValueOnce(new Error('disk full'))
    await expect(first.rotateGeneration()).rejects.toThrow(/disk full/)
    // The contract is "nothing happened": the running Session and its generation are unchanged, and a restart would read the
    // same values, because the failed attempt wrote neither.
    expect(first.masterId).toBe(beforeId)
    expect(first.epoch).toBe(beforeEpoch)
    const runtimeStore = (first as unknown as { store: { get(key: string): unknown } }).store
    expect(runtimeStore.get(KV.runtime.masterId)).toBe(beforeId)
    expect(runtimeStore.get(KV.runtime.epoch) ?? 1).toBe(beforeEpoch)
  })

  it('refuses to rotate while a ticket is still running, and says what is waiting', async () => {
    const first = await start()
    const beforeId = first.masterId
    // A running Executor depends on the current Session receiving its report.
    vi.spyOn((first as unknown as { executor: { activeCount(): number } }).executor, 'activeCount').mockReturnValue(1)
    await expect(first.rotateGeneration()).rejects.toThrow(/running/)
    expect(first.masterId).toBe(beforeId)
    expect(first.epoch).toBe(1)
  })

  it('decorates a pwsh-only Windows profile without naming bash, and rolls back bindings on decoration failure', async () => {
    const first = await start()
    const ctx = (first as unknown as { ctx: Context }).ctx
    const controller = ctx.sessionController as unknown as { resolveAgent: ReturnType<typeof vi.fn> }
    const pwshOnly = ['skill', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
    let failOnce = true
    const seenRestricts: { allow: string[] }[] = []
    const agentCtx = new Context()
    agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    agentCtx.reflect.provide('tools', {
      register: () => () => {},
      get: (name: string) => pwshOnly.includes(name) ? { name } : undefined,
      restrict: (rule: { allow: string[] }) => {
        if (rule.allow.some(name => !pwshOnly.includes(name))) throw new Error(`unknown global tool: ${rule.allow.join(',')}`)
        if (failOnce) { failOnce = false; throw new Error('transient restrict failure') }
        seenRestricts.push(rule)
        return () => {}
      },
      guard: () => () => {},
    })
    const fakeAgent = {
      id: `${first.masterId}-e2`, ctx: agentCtx, status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      inject: () => {},
      cancel: () => {},
      whenIdle: async () => {},
      session: { header: { parentSession: undefined }, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
    }
    controller.resolveAgent.mockImplementation(async (id: string) => id === fakeAgent.id
      ? { agent: fakeAgent }
      : { agent: agentFor(id, recorded) })

    // First rotation fails inside restrict(): bindings must roll back so the retry decorates instead of skipping.
    await expect(first.rotateGeneration()).rejects.toThrow(/transient restrict failure/)
    const rotated = await first.rotateGeneration()
    expect(rotated.epoch).toBe(2)
    expect(seenRestricts).toEqual([{ allow: pwshOnly }])
  })
})
