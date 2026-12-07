/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { ticketStage } from '../core/stage.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketOfSession, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { executorLoad } from './views/tickets.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, type ContextReport } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Thrown when archiving would rotate the main Session while Executors still have work in flight. The caller shows it and
 * leaves the generation alone: a rotation now would strand reports bound for the Session that was just closed.
 */
export class ArchiveBusy extends Error {
  constructor(readonly running: number, readonly queued: number) {
    super(`Archive refused: ${running} ticket(s) running and ${queued} queued; wait for them or stop them first`)
    this.name = 'ArchiveBusy'
  }
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  private masterIdValue: string
  /**
   * The main Session's id. Archiving a generation rotates it, so callers read it through this getter rather than holding a
   * copy: a cached id keeps delivering reports and candidate cards to the Session that was just frozen.
   */
  get masterId(): string { return this.masterIdValue }
  /** The generation new messages and tickets belong to; archiving one increments it. */
  get epoch(): number { return this.epochValue }
  private epochValue = 1
  /** True while an archive runs: only one may, because each creates a Session before moving the generation. */
  private rotating = false
  /** The active rotation promise, awaited during shutdown so teardown cannot close SQLite mid-archive. */
  private rotation?: Promise<unknown>
  /**
   * True while an archive runs, so a caller about to write a message can refuse rather than land in a generation that is
   * being closed: reading the generation and writing the message are two steps, and archiving between them is a race.
   */
  get archiving(): boolean { return this.rotating }
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private http?: (() => void) & { drain(): Promise<void> }
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => {
      this.runtimeHealth.set({ state: 'error', detail: error.message })
      this.closingFlag = true
      this.stopped.abort()
      void this.stop().catch(() => {})
    }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const github = () => setup.configured() && !!setup.deployment.github
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, github)
      // An archived generation persists its Session id, so a restart resumes the generation that was open rather than the one
      // its id formula would derive. The formula only names the first generation.
      const masterId = this.masterIdValue = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      this.epochValue = store.get(KV.runtime.epoch) ?? 1
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId: () => this.masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'),
        // Its own entry rather than a share of `models`: `Sessions` rewrites that one on every event, which would erase a
        // drift report the moment it was made.
        contextHealth: board.claim('context', { state: 'ready', detail: 'The context estimate matches what the model reports' }),
        // Read through the getter at each use, so a rotated generation reaches relaying reports and candidate cards.
        masterId: () => this.masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(this.masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        // Read at delivery: a reply is filed under the generation open when it is written.
        generation: () => this.epoch })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        // Read through the getter: a reply is filed under the generation open when it is written, which a rotation changes.
        generation: () => runtime.epoch,
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /**
   * How much work a rotation would strand, read the way `rotateGeneration` reads it: a worker actually computing
   * (`running`) and a launch still waiting for a worker slot (`queued`). A ticket waiting for a person is neither, which is
   * why the panel shows this rather than counting every open ticket.
   */
  get load(): { running: number; queued: number } {
    const running = this.executor.activeCount()
    return { running, queued: executorLoad(this.store, running).queued }
  }
  /**
   * The tickets a rotation would refuse over, by the executor's own rule. A caller that must refuse before trying reads this,
   * so it cannot promise that an archive will work and then be told otherwise by `rotateGeneration`.
   */
  inFlight(): Ticket[] {
    // A worker holding a slot: its turn runs, or its jobs and subagents do after the turn ended, or it waits out a backoff.
    const held = this.executor.activeTickets()
    const seen = new Set(held.map(ticket => ticket.id))
    // A launch that has not got a slot yet has no worker to inspect, so its stage is the only witness it exists.
    const queued = this.store.tickets.open().filter(ticket => {
      if (ticket.ended || seen.has(ticket.id)) return false
      const stage = ticketStage(ticket)
      return stage.stage === 'working' && stage.action === 'queued'
    })
    return [...held, ...queued]
  }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  /** The model catalog the panel shows: the deployment default and every route a provider offers. Reading it is async. */
  models(): Promise<unknown> { return this.ctx.sessionController.modelCatalog() }
  /**
   * Close the current generation and open the next: a fresh main Session with an empty context, while the old one stays on
   * disk, readable and never written to again. This is the one place that pays for the pollution a long-running Session
   * accumulates — executors already get a Session per ticket, so only this one has a generation to rotate.
   *
   * Create before switching, so a failure leaves nothing to undo: the new Session is built first (an orphan directory is
   * harmless and its id is reusable), the hand-off note is injected into it, and only then are the stored id and generation
   * moved in one write. Nothing is written to the old Session after this returns.
   *
   * @param handoff - What the closing generation leaves the next one, as text it may reject; `undefined` injects nothing.
   * @returns the ids of the Session that was closed and the one that replaces it, and the generation now open.
   * @throws `ArchiveBusy` when work is in flight; the caller shows it rather than forcing the switch.
   */
  async rotateGeneration(handoff?: { text: string; requestId?: string }): Promise<{ previousMasterId: string; masterId: string; epoch: number }> {
    if (this.closingFlag) throw new Error('Archive refused: dsh-superagent is stopping')
    // Two archives at once would each create a Session and then race to write the generation, leaving one id stored and
    // another running. The check and the switch move together, so a second caller waits and then sees the moved generation.
    if (this.rotating) throw new Error('Archive refused: another archive is already running')
    this.rotating = true
    const run = this.rotate(handoff)
    this.rotation = run
    try {
      return await run
    } finally {
      this.rotating = false
      if (this.rotation === run) this.rotation = undefined
    }
  }
  /** Whether the current main Session is mid-turn, which `rotateGeneration()` refuses to archive over. */
  mainSessionBusy(): boolean {
    return this.ctx.agents.get(this.masterIdValue as SessionId)?.status === 'running'
  }
  /** Checks whether any worker, queued launch, or the current main Session itself is actively running. */
  private ensureIdleForArchive(): void {
    if (this.closingFlag) throw new Error('Archive refused: dsh-superagent is stopping')
    const running = this.executor.activeCount()
    const queued = executorLoad(this.store, running).queued
    if (running > 0 || queued > 0) throw new ArchiveBusy(running, queued)
    if (this.mainSessionBusy()) {
      throw new ArchiveBusy(1, 0)
    }
  }
  /** The archive itself, called with `rotating` held. */
  private async rotate(handoff?: { text: string; requestId?: string }): Promise<{ previousMasterId: string; masterId: string; epoch: number }> {
    // Executors depend on the current Session receiving their reports; rotating under a running turn would strand them.
    this.ensureIdleForArchive()
    const previousMasterId = this.masterIdValue
    const nextEpoch = this.epochValue + 1
    // The first generation keeps the original id so nothing written by an earlier version has to move.
    const nextMasterId = `orchestrator-${key(this.machine.stateDir)}-e${nextEpoch}`
    // Step 1: create first, so a failure here leaves the stored id, the generation and the old Session untouched.
    await this.sessions.ensure(nextMasterId, this.machine.stateDir, `dsh-superagent orchestrator (第 ${nextEpoch} 轮)`, 'orchestrator')
    // Step 2: the hand-off, injected rather than steered so it joins the next turn instead of waking one, and delivered before
    // the id moves: a failed injection must leave the closed Session the one in charge, which it does because nothing below
    // has run yet. The id is fixed rather than random so a retry of the same archive injects one message, not two. Delivery
    // itself refuses when the Session was disposed meanwhile, so a failure here is a failure of the whole archive.
    if (handoff?.text) {
      await this.sessions.prompt(nextMasterId, handoff.requestId ?? `handoff-${nextEpoch}`, handoff.text, { inject: `第 ${nextEpoch} 轮交接摘要` })
    }
    // Re-check after async Session setup/prompt: new work or shutdown may have started while we awaited above.
    this.ensureIdleForArchive()
    // Step 3: one transaction that moves the id and the generation together. Two separate writes could leave `masterId` on the
    // next Session while `epoch` still named the closed one, and the next archive would then derive the same id again.
    this.store.atomic(() => {
      this.store.set(KV.runtime.masterId, nextMasterId)
      this.store.set(KV.runtime.epoch, nextEpoch)
      // The note is stored with the generation it opens, so a restart before the next turn can deliver it again. A generation
      // that started with no note clears the record rather than storing an empty one.
      if (handoff?.text) this.store.set(KV.runtime.handoff, { epoch: nextEpoch, text: handoff.text })
      else this.store.delete(KV.runtime.handoff)
    })
    // Step 4: the in-memory pointers last, which cannot fail.
    this.masterIdValue = nextMasterId
    this.epochValue = nextEpoch
    return { previousMasterId, masterId: nextMasterId, epoch: nextEpoch }
  }

  /**
   * How large the main Session's context is now, and how much room the route leaves it. The floor is the static prompt and tool
   * schemas every request carries; without it a Session that has not run a step yet would read as empty instead of as the
   * floor it already is.
   *
   * @param sessionId - the Session to read; the main one by default, since a worker's size is bounded by its own ticket.
   */
  async contextUsage(sessionId = this.masterId): Promise<ContextReport | undefined> {
    return this.sessions.context(sessionId, this.floorChars(sessionId))
  }
  /**
   * The same reading without touching the disk, for a route that polls every second. A caller that wants the stored size as
   * well uses `contextUsage`, which reads it.
   */
  contextUsageSync(sessionId = this.masterId): ContextReport | undefined {
    return this.sessions.contextSnapshot(sessionId, this.floorChars(sessionId))
  }
  /**
   * The characters every request of `sessionId` carries before any history: its composed prompt and the tool descriptions it
   * registers. A Session that has not run a step yet still pays this, so a cold reading starts here rather than at zero.
   *
   * It is an estimate, not a measurement: the tool part is counted from the schemas as the model receives them, which is where
   * a team's added tool shows up. A worker's prompt is its own, and its budget is smaller than the main Session's, so the role
   * decides which one is counted.
   */
  private floorChars(sessionId: string): number {
    const ticketId = ticketOfSession(sessionId)
    const ticket = ticketId === undefined ? undefined : this.store.tickets.get(ticketId)
    const role = ticket ? 'worker' : 'orchestrator'
    let total = this.prompts.compose(this.prompts.current().config, role,
      ticket ? this.ticketEnvironment(ticket) : undefined).length
    const agent = this.ctx.agents.get(sessionId as SessionId)
    // Once the Session has made a request, its own header holds the tool schemas as the model actually received them — including
    // everything a preset adds, which this module cannot enumerate. That is a measurement, so nothing below has to guess.
    const header = agent?.session.requestHeader()
    if (header) {
      for (const schema of header.tools ?? []) total += JSON.stringify(schema).length
      return total
    }
    try {
      const tools = agent ? ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) : []
      for (const tool of tools) {
        // `toJSONSchema`, not `JSON.stringify`: the latter serializes Zod's internal definition, which is larger than the schema
        // the model is actually sent. A Session that has not run a step yet has no header to read, so this is only an estimate.
        total += tool.name.length + tool.description.length + JSON.stringify(z.toJSONSchema(tool.schema)).length
      }
    } catch { /* A Session not yet created contributes no tools; the prompt alone is still the floor. */ }
    return total
  }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.http = registerHttp(this.ctx, this.httpHost())
    this.disposers.push(this.http)
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    // A stop during setup leaves nothing below to do, and `shutdown()` may already have closed the store these steps read.
    if (this.closing()) return
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    if (this.closing()) return
    // A hand-off injected just before the process stopped may never have become a `user/message` event: DSH keeps an injected
    // notice in pending context, and a disposed Session discards it. The store still has the note, so deliver it again under
    // the same request id — which makes it one message whether it survived or not.
    await this.redeliverHandoff()
    if (this.closing()) return
    for (const id of this.settings.syncable()) {
      if (this.closing()) return
      await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    }
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /**
   * Delivers the generation's hand-off again if it never reached the Session's durable log. The note and the generation it
   * belongs to are stored at archive time, so a restart knows both; delivery is keyed by the generation, so a note that did
   * land becomes the same one message rather than a second.
   */
  private async redeliverHandoff(): Promise<void> {
    const handoff = this.store.get(KV.runtime.handoff)
    if (!handoff || handoff.epoch !== this.epochValue) return
    await this.sessions.prompt(this.masterId, `handoff-${this.epochValue}`, handoff.text, { inject: `第 ${this.epochValue} 轮交接摘要` })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, setup, passes } = this
    // `masterId` is read through the getter: this host outlives a rotation, so a copy taken here would go stale.
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, get masterId() { return runtime.masterId }, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      contextUsage: () => runtime.contextUsage() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    // Unregister management HTTP routes immediately so no new requests arrive during teardown.
    this.http?.()
    try {
      this.assessor.stop()
      // `initialize()` may still be running: setup writes the worker shims to disk, and a stop that returned first would leave
      // that write in flight while a caller removes the state directory (a Windows `EBUSY` on `worker-bin`), or let it apply
      // the worker environment after `restore()` below has taken it back. `stopped` is already aborted, so the probes and
      // policy syncs it waits on end now rather than hanging. It is awaited before the agents are read, because the Session
      // they belong to is created by that same initialization.
      await this.ready?.catch(() => { /* initialize() records its own failure; shutdown only waits for it. */ })
      // If initialize() registered HTTP just before noticing closingFlag, unregister again and drain in-flight requests before closing SQLite.
      this.http?.()
      await this.http?.drain()
      await this.rotation?.catch(() => { /* an in-flight archive sees closingFlag and aborts before committing. */ })
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
