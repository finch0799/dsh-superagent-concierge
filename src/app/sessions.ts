/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import { ContextMeter, DRIFT, type ContextReading, type MeterEvent } from './context-meter.ts'

/** How many readings in a row may miss the measurement before the estimate itself is reported as wrong. */
const DRIFT_RUN = 5
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  /** The `context` health entry, which reports a Session whose context estimate keeps missing what the model reports. */
  readonly contextHealth: HealthEntry
  /**
   * The main Session's id, read at each use rather than held: archiving a generation rotates it, and a cached copy would
   * keep delivering relaying reports and candidate cards to the Session that was just frozen.
   */
  masterId(): string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  'office_render', 'office_convert', 'office_recalculate']
/** The DSH tools the main Session may use, filtered against what the active profile actually mounts (e.g. `pwsh` on bare Windows, `bash` on POSIX). */
const MASTER_TOOLS = ['skill', 'bash', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/** PowerShell / Windows wait commands (`Start-Sleep`, `sleep`, `timeout /t`). */
const PWSH_SLEEP = /(?:^|[;&|({!`\n])\s*(?:start-sleep|sleep|timeout(?:\.exe)?\s+\/t)\b/i
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash' || name === 'pwsh') {
    const sleeps = typeof args.command === 'string' && (SLEEP.test(args.command) || (name === 'pwsh' && PWSH_SLEEP.test(args.command)))
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  /** In-flight decorations so concurrent `ensure`/`agent/created` calls await completion instead of using an unrestricted agent. */
  private readonly decorating = new Map<Agent, Promise<void>>()
  private readonly retryHealth = new RetryHealth()
  /** How much context each Session carries, projected from its own events rather than asked of a model. */
  private readonly contextMeter = new ContextMeter()
  /** The Sessions whose estimate has already been reported as drifting, so one long run does not repeat the message. */
  private readonly drifted = new Set<string>()
  /** The Sessions whose stored log this process has already read, so a reload does not scan the same log twice. */
  private readonly replayed = new Set<string>()
  /** In-flight history replays so concurrent `ensure()` awaits completion and live events keep buffering until replay finishes. */
  private readonly replaying = new Map<string, Promise<void>>()
  /** Live events observed before `replayHistory()` completes, so early live events cannot bump `seq` and discard history. */
  private readonly preReplay = new Map<string, MeterEvent[]>()
  /** Host event listener disposers registered by `install()`, released on `dispose()`. */
  private readonly listeners: (() => void)[] = []
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId(), requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Clears a session's drift mark and recovers `contextHealth` once no remaining session is drifting. */
  private clearDrift(sessionId: string): void {
    if (!this.drifted.delete(sessionId)) return
    if (this.drifted.size === 0 && this.host.contextHealth.get()?.state === 'error') {
      this.host.contextHealth.set({ state: 'ready', detail: 'Context estimate is within tolerance', at: new Date().toISOString() })
    }
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    // The listeners below feed the meter; a restored Session's own history is replayed by nsure, which knows the id.
    this.listeners.push(ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
      this.contextMeter.clear(agent.id); this.replayed.delete(agent.id); this.replaying.delete(agent.id); this.preReplay.delete(agent.id); this.clearDrift(agent.id)
    }))
    this.listeners.push(ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      if (!this.replayed.has(agent.id)) {
        const buffer = this.preReplay.get(agent.id) ?? []
        buffer.push(event)
        this.preReplay.set(agent.id, buffer)
      }
      this.contextMeter.observe(agent.id, event)
      // A Session whose estimate keeps missing the measurement means the rule behind it is wrong, not that the model was noisy,
      // and every later reading is wrong the same way. It goes to its own entry: `models` is rewritten on every event below.
      const drift = this.contextMeter.calibration(agent.id)?.drift ?? 0
      if (drift >= DRIFT_RUN && !this.drifted.has(agent.id)) {
        this.drifted.add(agent.id)
        const last = this.contextMeter.calibration(agent.id)?.last
        this.host.contextHealth.set({ state: 'error', at: new Date().toISOString(),
          detail: `${agent.id}: the context estimate is off by more than ${Math.round(DRIFT * 100)}% in ${drift} readings in a row`
            + (last ? ` (last: estimated ${last.predicted}, measured ${last.measured})` : '') })
      } else if (drift === 0 && this.drifted.has(agent.id)) {
        this.clearDrift(agent.id)
      }
      this.updateModelHealth()
    }))
    this.listeners.push(ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined }))
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      this.listeners.push(child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId() ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      }))
    })
    this.listeners.push(ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    }))
  }
  /**
   * Reads a Session's stored log once so the meter starts from real measurements rather than from zero. A restored Session
   * carries a long history the live event stream will never replay, and a reading of zero for it is the one number a caller
   * must not act on. Best-effort: a log that cannot be read leaves the Session cold, and the reading says so outright.
   */
  private async replayHistory(agent: Agent): Promise<void> {
    if (this.replayed.has(agent.id)) return
    const inflight = this.replaying.get(agent.id)
    if (inflight) { await inflight; return }
    const persistence = this.ctx.get('sessionPersistence') as { open?: (id: SessionId, access: 'read') => Promise<
      (AsyncDisposable & { read: (offset?: number, length?: number) => Promise<{ events: readonly { type: string; seq: number; time: number; data: unknown }[] }> })
    > } | undefined
    if (!persistence?.open) { this.replayed.add(agent.id); return }
    let run!: Promise<void>
    run = (async () => {
      try {
        // `await using` releases the handle even on a throw: a leaked read handle holds a file open for the process's lifetime.
        const persisted: MeterEvent[] = []
        await using handle = await persistence.open!(agent.id as SessionId, 'read')
        for (let offset = 0; ; ) {
          const { events } = await handle.read(offset, 512)
          if (!events.length) break
          persisted.push(...events)
          offset += events.length
        }
        const buffered = this.preReplay.get(agent.id) ?? []
        this.preReplay.delete(agent.id)
        if (persisted.length) {
          // Re-seed from persisted history + any live events that arrived before replay completed, strictly in seq order.
          this.contextMeter.clear(agent.id)
          const combined = [...persisted, ...buffered].sort((left, right) => left.seq - right.seq)
          for (const event of combined) this.contextMeter.observe(agent.id, event)
        }
      } catch {
        this.preReplay.delete(agent.id)
      } finally {
        this.replayed.add(agent.id)
        if (this.replaying.get(agent.id) === run) this.replaying.delete(agent.id)
      }
    })()
    this.replaying.set(agent.id, run)
    await run
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', model?: { provider: string; model: string; reasoningEffort?: string } | null): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    const desiredModel = model ?? (role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    try {
      await initializeRoleModel(ctx, result.agent, desiredModel)
    } catch (error) {
      // When switching providers in Studio Onboarding, an older persisted `roleModel` or `settings.*.model` may point to
      // a removed provider: warn and gracefully fall back to the active deployment default instead of crashing every turn.
      ctx.logger.warn('dsh-superagent: configured model %s/%s unavailable for %s, falling back to default (%s)',
        desiredModel?.provider ?? '', desiredModel?.model ?? '', id, String(error))
    }
    // The role is named here rather than read from the main Session's id: an archive creates the next generation's Session
    // before it moves that id, so a lookup would call the new orchestrator an unknown Session and decorate nothing.
    await this.decorate(result.agent, role)
    // A restored Session's history never arrives as live events, so its size has to be read from its own log once.
    await this.replayHistory(result.agent)
    const sandboxPreset = role === 'worker' ? (this.host.store.settings().executor.sandbox ?? 'danger-full-access') : 'danger-full-access'
    ctx.permissionPresets.set(result.agent.session, sandboxPreset)
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    const delivered = await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
    // Count only newly delivered messages under their real message id so retries and restart redeliveries do not double-count,
    // and so the matching `user/message` event cleanly replaces this pending entry.
    if (delivered) this.contextMeter.observePending(sessionId, text.length, this.promptedId(requestId))
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; throws on resolution error so `Effects` retries rather than dropping the notice. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId() as SessionId)
    if ('error' in resolved) throw resolved.error
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    const requestId = `notice:${name}:${key(text)}`
    const delivered = await this.agentDelivery.send(resolved.agent, requestId, text, { inject: summary }, this.host.lifetime)
    if (delivered) this.contextMeter.observePending(resolved.agent.id, text.length, messageId(requestId))
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /**
   * Decorates `agent` with its role prompt, skills and tools. `role` is the role its creator names, which wins over reading the
   * main Session's id: an archive builds the next generation's Session before it moves that id, so between the two the id still
   * names the Session being archived. Without a role, as the `agent/created` listener has it, the id decides, and any other
   * Session is a subagent of a worker or of nothing this bundle manages.
   */
  private async decorate(agent: Agent, role?: 'orchestrator' | 'worker'): Promise<void> {
    const pending = this.decorating.get(agent)
    if (pending) { await pending; return }
    if (this.bindings.has(agent)) return
    const run = this.decorateAgent(agent, role)
    this.decorating.set(agent, run)
    try { await run } finally { if (this.decorating.get(agent) === run) this.decorating.delete(agent) }
  }
  private async decorateAgent(agent: Agent, role?: 'orchestrator' | 'worker'): Promise<void> {
    const host = this.host
    const master = role === undefined ? agent.id === host.masterId() : role === 'orchestrator'
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    try {
      this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
      if (agent.status === 'idle') this.retryHealth.clear(agent.id)
      this.updateModelHealth()
      // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
      binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
        const version = this.promptFor(agent, context.signal !== undefined)
        const current = ticket && host.store.tickets.get(ticket.id)
        const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
        return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
      }, ...(master ? { complete: true } : {}) }))
      // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
      const skillScope = agent.ctx.inject(['skills'], scope => {
        binding.scope = scope
        binding.skills = undefined
        this.bindSkills(binding, host.prompts.current())
      })
      binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
      await skillScope
      // Bail out if the agent was disposed while awaiting the skill scope.
      if (this.bindings.get(agent) !== binding) return
      const register = this.registerTool(agent, binding)
      for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
      if (master) {
        // Filter against the profile's mounted tools so bare Windows (`pwsh`, no `bash`) does not crash `tools.restrict()`.
        const parent = scopeParentOf(agent)
        const allow = MASTER_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
        binding.disposers.push(agent.ctx.tools.restrict({ allow }),
          agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
      } else {
        // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
        binding.disposers.push(...this.workOnly(agent, ticket!.id))
      }
    } catch (error) {
      this.release(agent)
      throw error
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const baseAllow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    // When external MCP servers are mounted via `ctx.mcpManager`, admit their namespaced `mcp__*` tools and MCP resource tools.
    const toolsSvc = agent.ctx.tools as unknown as { definitions?: (scope?: unknown) => readonly { name: string }[] }
    const mcpNames = typeof toolsSvc.definitions === 'function'
      ? toolsSvc.definitions(parent).map(d => d.name).filter(name => name.startsWith('mcp__'))
      : []
    const mcpResources = mcpNames.length
      ? ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].filter(name => agent.ctx.tools.get(name, parent))
      : []
    const allow = [...new Set([...baseAllow, ...mcpNames, ...mcpResources])]
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, tools, and host event listeners registered by `Sessions`. */
  dispose(): void {
    for (const dispose of this.listeners.splice(0).reverse()) dispose()
    this.preReplay.clear()
    for (const agent of [...this.bindings.keys()]) this.release(agent)
  }

  /**
   * How much context a Session carries now, with the window the route advertises beside it. `floorChars` is what every
   * request pays before any history — the static prompt and tool schemas — which a Session that has not run a step yet still
   * carries; without it a fresh Session would read as empty rather than as the floor it actually is.
   */
  /**
   * The reading alone: memory only, no disk access, so a per-second route may call it. `context` adds the stored artifact's
   * size, which it does not.
   */
  contextSnapshot(sessionId: string, floorChars: number): ContextReport | undefined {
    const reading = this.contextMeter.snapshot(sessionId, floorChars)
    if (!reading) return undefined
    const agent = this.ctx.agents.get(sessionId as SessionId)
    // `contextWindow` is what the route itself advertises, so a reading is always compared with the window it is sent to. A
    // Session that has not made its first request yet advertises none, and a made-up denominator would be worse than none.
    const window = agent?.session.requestContext()?.contextWindow
    const calibration = this.contextMeter.calibration(sessionId)
    return { ...reading, ...window ? { contextWindow: window, ratio: reading.usedTokens / window } : {},
      ...calibration ? { calibration } : {} }
  }
  async context(sessionId: string, floorChars: number): Promise<ContextReport | undefined> {
    const report = this.contextSnapshot(sessionId, floorChars)
    if (!report) return undefined
    // The physical size of the log is a second, independent witness: a compressor that rewrote history without changing the
    // prompt would keep the token reading flat while the file grew, and only this number shows it.
    const stat = await this.size(sessionId)
    return { ...report, ...stat ? { stored: stat } : {} }
  }
  /** The stored artifact's size and event count, when the persistence backend can report them cheaply. */
  private async size(sessionId: string): Promise<{ sizeBytes?: number; eventCount?: number } | undefined> {
    const persistence = this.ctx.get('sessionPersistence') as { stat?: (id: SessionId) => Promise<
      { sizeBytes?: number; eventCount?: number } | undefined> } | undefined
    if (!persistence?.stat) return undefined
    try {
      const snapshot = await persistence.stat(sessionId as SessionId)
      return snapshot ? { ...snapshot.sizeBytes !== undefined ? { sizeBytes: snapshot.sizeBytes } : {},
        ...snapshot.eventCount !== undefined ? { eventCount: snapshot.eventCount } : {} } : undefined
    } catch { return undefined }
  }
  /** Records characters handed to a Session that have not become events yet, so the next reading includes them. */
  pending(sessionId: string, chars: number): void { this.contextMeter.observePending(sessionId, chars) }
}

/** What a Session's context contains now, and the window it has to fit in. */
export interface ContextReport extends ContextReading { contextWindow?: number; ratio?: number
  calibration?: { drift: number; last?: { predicted: number; measured: number; at: string } }
  stored?: { sizeBytes?: number; eventCount?: number } }