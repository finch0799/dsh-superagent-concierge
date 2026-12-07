/** How large a Session's context is, projected from its own event stream without asking a model or reading its file.
 *
 * The one thing this module exists to get right is the unit. A provider's `input_tokens` may or may not include cached prompt
 * tokens, and reading the field name is not enough to tell — so this module never branches on a provider. DSH's `TokenUsage`
 * guarantees its counters are disjoint (`inputTokens` is the uncached prompt only, with `cacheReadTokens`/`cacheWriteTokens`
 * beside it), so one addition serves every route:
 *
 *   prompt = inputTokens + cacheReadTokens + cacheWriteTokens
 *
 * The second thing it gets right is which step to read. One turn may run several steps; summing them multiplies the same
 * prompt by the number of steps, and reading only the last one loses the output. So the anchor is one step's prompt plus its
 * output, and everything after that anchor is added as an estimate — never the steps' usage added together.
 *
 * Kept dependency-free so every rule above is a test on a small object rather than a Session.
 */

/** One ordered event as the projection reads it: enough to place it, and the payload it may carry. */
export interface MeterEvent { readonly type: string; readonly seq: number; readonly time: number; readonly data: unknown; readonly surfaceOp?: unknown }

/** The disjoint counters DSH reports for one model call. Values are untrusted when they come from a log. */
export interface MeterUsage { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }

/** How much to trust a reading: a real model call, an estimate from the last one, or a Session that has not run yet. */
export type MeterConfidence = 'measured' | 'estimated' | 'post-compaction' | 'cold'

/** What a Session's context looks like now. */
export interface ContextReading {
  /** Prompt tokens the next request is expected to carry, cached part included. */
  promptTokens: number
  /** The step's own output, which the next request also carries back. */
  outputTokens: number
  /** `promptTokens + outputTokens`: what the window has to hold before the next reply starts. */
  usedTokens: number
  /** Events and pending characters seen after the anchor, folded into `usedTokens` as an estimate. */
  pendingChars: number
  /** Compactions that replaced surface nodes after the anchor; each one makes the estimate weaker. */
  compactions: number
  confidence: MeterConfidence
  /** The Session's own sequence number for the anchor, so a caller can tell two readings apart. */
  anchorSeq?: number
}

/** What one Session's meter keeps. */
interface MeterState {
  seq: number
  /** The anchor: the prompt and output of the last step that reported usage. */
  promptTokens: number
  outputTokens: number
  anchorSeq?: number
  /** Characters of committed surface events after the anchor. */
  pendingChars: number
  /**
   * Characters handed to the Session that have not become events yet, by the message id they were handed under. Keyed rather
   * than summed so the same message is not counted twice: a delivery retried under one id, or one that becomes an event a
   * moment later, replaces its own entry instead of adding another.
   */
  pending: Map<string, number>
  /** Tokens compactions and prunes removed after the anchor, which the anchor's prompt still contains. */
  shadowedTokens: number
  /** Compactions/prunes since the last measured anchor; resets on the next measured step so confidence returns to `measured`. */
  compactionsSinceAnchor: number
  /** Cumulative lossy `compaction/summary` cycles across the whole Session, never reset on `assistant/message`. */
  totalCompactions: number
  /** The last prediction compared with what the model actually reported, for calibration. */
  lastPredicted?: { predicted: number; measured: number; at: string }
  /** How many readings in a row were off by more than `DRIFT`; a run of them means the estimate is wrong, not noisy. */
  drift: number
}

/** A reading more than this far from the measurement counts as drift rather than noise. */
export const DRIFT = 0.1

/**
 * Characters per token, deliberately conservative. A mixed Chinese-and-code prompt carries fewer characters per token than
 * English prose, so dividing by 2 over-estimates rather than under-estimates — the direction a budget should err in.
 */
const CHARS_PER_TOKEN = 2

/** Counts the characters a message contributes, whichever shape it has. */
function charsOf(data: Record<string, unknown>): number {
  const message = data.message ?? data
  const record = message !== null && typeof message === 'object' ? message as Record<string, unknown> : undefined
  if (!record) return 0
  const content = record.content
  if (typeof record.text === 'string') return record.text.length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    const part = block !== null && typeof block === 'object' ? block as Record<string, unknown> : undefined
    if (!part) continue
    if (typeof part.text === 'string') total += part.text.length
    // A tool call's arguments and a tool result's payload are what make a transcript large; counting only prose hides it.
    else if (typeof part.arguments === 'string') total += part.arguments.length
    else if (typeof part.data === 'string') total += part.data.length
    else total += JSON.stringify(part).length
  }
  return total
}

/** The prompt a usage record names, cached part included, from counters that are guaranteed disjoint. */
export function promptTokens(usage: MeterUsage | undefined): number | undefined {
  if (!usage) return undefined
  const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens].map(value =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  const total = parts.reduce((sum, value) => sum + value, 0)
  // A record whose counters are all absent carries no measurement, which is not the same as a measured zero.
  const present = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
    .some(value => typeof value === 'number' && Number.isFinite(value))
  return present ? total : undefined
}

/** A fresh meter state, so every path that touches one starts from the same shape. */
const empty = (): MeterState => ({ seq: -1, promptTokens: 0, outputTokens: 0, pendingChars: 0, pending: new Map(),
  shadowedTokens: 0, compactionsSinceAnchor: 0, totalCompactions: 0, drift: 0 })

/**
 * Projects how much context each Session is carrying. `Sessions` feeds it every session event and, separately, what it hands
 * the Session before that becomes an event; a caller reads `snapshot` for a Session.
 */
export class ContextMeter {
  private readonly sessions = new Map<string, MeterState>()
  private nextAnonymousId = 0

  /** Forgets a Session, as its disposal should: a later reading starts cold rather than at a stale anchor. */
  clear(sessionId: string): void { this.sessions.delete(sessionId) }

  /** The Sessions this meter has read, for a caller that reports on all of them. */
  ids(): string[] { return [...this.sessions.keys()] }

  /** Sum of the pending deliveries, which is what the next request actually carries. */
  private pendingChars(state: MeterState): number {
    let total = 0
    for (const chars of state.pending.values()) total += chars
    return total
  }

  /**
   * Records one event. A step that reported usage moves the anchor and clears the estimate; a message after the anchor adds
   * characters; a compaction takes tokens off the anchor's prompt, which still contains what it replaced.
   */
  observe(sessionId: string, event: MeterEvent): void {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return
    const state = this.sessions.get(sessionId) ?? empty()
    this.sessions.set(sessionId, state)
    // The log is append-only, so an event at or before the watermark is a replay rather than news.
    if (event.seq <= state.seq) return
    state.seq = event.seq
    const data = event.data !== null && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined
    if (!data) return
    // A replacement system message carries the whole prompt again, so counting it as an increment would double the floor.
    // DSH carries `surfaceOp` on the event envelope (`event.surfaceOp`), while some tests place it on `data`; accept both.
    // On a cold Session (`anchorSeq === undefined`), the initial system prompt is already covered by `floorChars`.
    const surfaceOp = event.surfaceOp ?? data.surfaceOp
    const isReplace = typeof surfaceOp === 'object' && surfaceOp !== null
    if (event.type === 'system/message' && (isReplace || state.anchorSeq === undefined)) return
    if (event.type === 'assistant/message') {
      if (data.interrupted) return
      const usage = data.usage !== null && typeof data.usage === 'object' ? data.usage as MeterUsage : undefined
      const prompt = promptTokens(usage)
      if (prompt === undefined || prompt <= 0) {
        // A step with no measurement of its own still added its content to the transcript, which the next request carries.
        state.pendingChars += charsOf(data)
        return
      }
      const output = typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
        ? usage.outputTokens : 0
      // Calibrate before moving the anchor: the prediction was made from the previous one, so comparing them after the move
      // would compare the measurement with itself. A step preceded by a compaction says nothing about this meter — the host's
      // compressor rewrote the transcript — so it is skipped rather than counted as drift.
      const pending = state.pendingChars + this.pendingChars(state)
      const predicted = state.promptTokens - state.shadowedTokens + state.outputTokens + pending / CHARS_PER_TOKEN
      if (state.anchorSeq !== undefined && state.compactionsSinceAnchor === 0) {
        const off = Math.abs(predicted - prompt) / prompt
        state.drift = off > DRIFT ? state.drift + 1 : 0
        state.lastPredicted = { predicted: Math.round(predicted), measured: prompt, at: new Date(event.time).toISOString() }
      }
      state.promptTokens = prompt
      state.outputTokens = output
      state.anchorSeq = event.seq
      // The prompt the model just saw already contained everything sent before it, so the estimate restarts from nothing —
      // including the deliveries that have now become events rather than still pending.
      state.pendingChars = 0
      state.pending.clear()
      state.shadowedTokens = 0
      state.compactionsSinceAnchor = 0
      return
    }
    // A compaction replaces surface nodes with a summary. The anchor's prompt still contains the tokens it removed, so they are
    // subtracted; the replacement message that follows is counted as an ordinary increment, which puts the new text back
    // without this module having to guess its size.
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      const shadowed = data.shadowedTokenCount
      if (typeof shadowed === 'number' && Number.isFinite(shadowed) && shadowed > 0) state.shadowedTokens += shadowed
      state.compactionsSinceAnchor++
      if (event.type === 'compaction/summary') state.totalCompactions++
      return
    }
    if (event.type === 'compaction/start' || event.type === 'compaction/end') return
    if (event.type === 'user/message' || event.type === 'tool/result' || event.type === 'system/message'
      || event.type === 'developer/message') {
      // A message that arrived as the delivery this meter was already counting replaces its own entry rather than adding to it.
      const id = typeof data.id === 'string' ? data.id : undefined
      if (id) state.pending.delete(id)
      state.pendingChars += charsOf(data)
    }
  }

  /**
   * Records what a caller handed the Session that has not become an event yet — an injected notice, a relay, a hand-off. It
   * counts until the same message arrives as an event or the next measured step consumes it, and a retry under the same id
   * replaces the earlier figure rather than doubling it.
   */
  observePending(sessionId: string, chars: number, id?: string): void {
    if (!Number.isFinite(chars) || chars <= 0) return
    const state = this.sessions.get(sessionId) ?? empty()
    this.sessions.set(sessionId, state)
    state.pending.set(id ?? `anonymous-${++this.nextAnonymousId}`, chars)
  }

  /**
   * The Session's context now. `floorChars` is what every request carries before any history — the static prompt and tool
   * schemas — which a Session that has not run a step yet still pays; without it a fresh Session would read as empty.
   */
  snapshot(sessionId: string, floorChars = 0): ContextReading | undefined {
    const state = this.sessions.get(sessionId)
    // A Session that has written no event yet is still carrying its static prompt: the floor is the whole of its context.
    // Answering `undefined` here would hide the reading on exactly the generation that starts after an archive.
    if (!state) {
      if (floorChars <= 0) return undefined
      const usedTokens = Math.round(floorChars / CHARS_PER_TOKEN)
      return { promptTokens: usedTokens, outputTokens: 0, usedTokens, pendingChars: 0, compactions: 0, confidence: 'cold' }
    }
    const pendingChars = state.pendingChars + this.pendingChars(state)
    if (state.anchorSeq === undefined) {
      // Every request already carries the static prompt, so the floor is the base and the pending text is added to it.
      const usedTokens = Math.round((floorChars + pendingChars) / CHARS_PER_TOKEN)
      return { promptTokens: usedTokens, outputTokens: 0, usedTokens, pendingChars,
        compactions: state.totalCompactions, confidence: 'cold' }
    }
    const estimated = Math.round(pendingChars / CHARS_PER_TOKEN)
    // What compactions removed still sits in the anchor's prompt, so it comes off; the floor is the lowest the reading can
    // honestly be, since every request pays it whatever happened to the transcript.
    const promptTokens = Math.max(Math.round(floorChars / CHARS_PER_TOKEN), state.promptTokens - state.shadowedTokens + estimated)
    const confidence: MeterConfidence = state.compactionsSinceAnchor > 0 ? 'post-compaction' : pendingChars > 0 ? 'estimated' : 'measured'
    return { promptTokens, outputTokens: state.outputTokens, usedTokens: promptTokens + state.outputTokens, pendingChars,
      compactions: state.totalCompactions, confidence, anchorSeq: state.anchorSeq }
  }

  /** The last comparison of a prediction with a measurement, and how many in a row were far off. */
  calibration(sessionId: string): { drift: number; last?: { predicted: number; measured: number; at: string } } | undefined {
    const state = this.sessions.get(sessionId)
    return state ? { drift: state.drift, ...state.lastPredicted ? { last: state.lastPredicted } : {} } : undefined
  }
}
