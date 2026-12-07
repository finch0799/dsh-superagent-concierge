/** The Concierge bridge: tools that hand clarified work from a chat to dsh-superagent.
 *
 * The bridge writes the same `inbox.jsonl` the Chat Source polls and reads its `outbox.jsonl`, so a failed hand-off is one
 * `tail` away and either half restarts alone. Moving the transport to an HTTP endpoint later changes only this module.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { tool, type Tool } from './app/tools/tool.ts'
import { dispatchTo, repliesOf } from './concierge-lines.ts'
export { repliesOf, dispatchTo } from './concierge-lines.ts'
export type { Reply, Request } from './concierge-lines.ts'

const Scope = z.string().trim().min(1).max(4000)

/**
 * The two tools the Concierge calls; separated from `apply` so a test can register them on a bare registry.
 * @param generation - Reads the generation open now, so a request the Concierge dispatches is filed under the generation the
 * person is talking in rather than the first one. Absent, every request it writes is the first generation, which is right only
 * before anything was ever archived.
 */
export function conciergeTools(dropDir: string, sender: string, generation?: () => number): Tool[] {
  const epoch = (): number => generation?.() ?? 1
  return [
    tool({
      name: 'dispatch_task',
      description: 'Hand a fully agreed task to the background agent, which opens a Ticket and runs it in its own Session and '
        + 'directory. Call this only after the person said yes to the three-line restatement: the Ticket scope is fixed when it is '
        + "created, so the scope must carry everything the worker needs. Returns the thread that task's replies will name.",
      schema: z.object({
        conversation: z.string().min(1).describe('The conversation this task belongs to; reuse the one the person is talking in.'),
        scope: Scope.describe('The complete agreed work as one paragraph: what to do, where, and how to check it is done.'),
        title: z.string().trim().min(1).max(60).optional().describe('A short title for the task list; defaults to the start of the scope.'),
      }).strict(),
      execute: async args => {
        const id = randomUUID()
        const thread = `task-${id.slice(0, 8)}`
        dispatchTo(dropDir, { id, conversation: args.conversation, thread, from: sender, text: args.scope, at: new Date().toISOString(),
          epoch: epoch() })
        return { thread, request: id, title: args.title ?? args.scope.slice(0, 60) }
      },
    }),
    tool({
      name: 'task_replies',
      description: 'Read what the background agent said back about a conversation\'s tasks: its acknowledgement, a worker\'s question, '
        + 'or the final result. Reading never consumes a reply, so the same call twice returns the same list.',
      schema: z.object({
        conversation: z.string().min(1).describe('Only replies of this conversation are returned.'),
        since: z.string().optional().describe('Only replies at or after this ISO timestamp.'),
        limit: z.number().int().min(1).max(200).default(50).describe('Return at most this many, keeping the newest.'),
      }).strict(),
      execute: async args => {
        // Only the generation now open: an archived generation's replies are history, and reporting them as a task's progress
        // would describe work that belongs to a conversation nobody is in any more.
        const sinceMs = args.since === undefined ? undefined : Date.parse(args.since)
        const afterSince = (at: string): boolean => {
          if (args.since === undefined) return true
          const replyMs = Date.parse(at)
          if (sinceMs !== undefined && !Number.isNaN(sinceMs) && !Number.isNaN(replyMs)) return replyMs >= sinceMs
          return at >= args.since
        }
        const all = repliesOf(dropDir)
          .filter(reply => reply.conversation === args.conversation)
          .filter(reply => afterSince(reply.at))
          // A line predating the `epoch` field belongs to the first generation and must not leak into gen 2+.
          .filter(reply => (reply.epoch ?? 1) === epoch())
          .slice(-args.limit)
        return { replies: all.map(({ at, kind, thread, ticket, text }) => ({ at, kind, thread, text, ...ticket ? { ticket } : {} })) }
      },
    }),
  ]
}

export const name = 'dsh-superagent-concierge'

export interface ConciergeConfig {
  /** Directory the Chat Source polls; the bridge writes `inbox.jsonl` here and reads `outbox.jsonl`. */
  dropDir: string
  /** The identity requests are attributed to, which the Source's Policy lists as allowed. */
  sender: string
}

/** Registers both tools, plus the section that tells the Concierge how to use them. */
export function apply(ctx: Context, config: ConciergeConfig): void {
  // A request this bridge writes belongs to the generation the runtime is on now; without that it would land in the first.
  const generation = (): number => ctx.orchestrator?.epoch ?? 1
  for (const definition of conciergeTools(config.dropDir, config.sender, generation)) {
    if (ctx.tools.get(definition.name)) continue
    ctx.tools.register({
      name: definition.name,
      description: definition.description,
      parameters: z.toJSONSchema(definition.schema),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
      },
      execute: (args, execution) => definition.execute(definition.schema.parse(args), execution.signal),
    })
  }
  ctx.systemPrompt.section({
    name: 'tool:concierge',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    // Scope away from orchestrator and worker sessions so `CONCIERGE_GUIDE` never leaks into workers (which lack `complete: true`).
    text: context => {
      const id = (context as { sessionId?: string; agent?: { id?: string } })?.sessionId
        ?? (context as { agent?: { id?: string } })?.agent?.id
        ?? ''
      const masterId = (ctx.orchestrator as { masterId?: string } | undefined)?.masterId
      if (id && (id === masterId || id.startsWith('orchestrator-') || id.startsWith('worker-'))) return ''
      return CONCIERGE_GUIDE
    },
  })
}

/** What the Concierge reads: hand work over only after the person agreed, and report replies unchanged. */
export const CONCIERGE_GUIDE = `You talk with one person and hand agreed work to a background agent.

Never dispatch work the person has not agreed to. While a request is unclear, ask about one thing at a time in plain words, until you can state the work in three lines:
- what to do, and where;
- what must not change;
- how you will both know it is done.

Restate those three lines and wait for the person's yes. Only then call dispatch_task, passing the restated work as one complete paragraph: the background agent cannot ask you later what you meant, so anything you leave out is lost.

After dispatching, say in one sentence what will be done, and end your turn instead of waiting. Call task_replies when the person asks for progress, and report what it returns without rewriting it. A question inside a reply is the worker asking the person something: pass it on unchanged, and dispatch nothing for it.

Keep this conversation short. Do not paste file contents or long command output here.`
