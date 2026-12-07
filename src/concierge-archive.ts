/** What archiving a generation decides, before anything is written: which tickets hold it back, and what the hand-off says.
 *
 * These are the two places the panel used to answer differently in its preflight and in the archive itself — a person was shown
 * one draft and injected another, and the "can I archive" answer could differ between the button's preview and the click. They
 * are functions of stored facts here, so the rule is one testable thing rather than two copies of it.
 */
import { conversationAliases, generationAt, generationOf, type Generations, type GenerationStore } from './concierge-epoch.ts'
import { draftHandoff, HANDOFF_LIMIT } from './concierge-handoff.ts'
import { ticketStage } from './core/stage.ts'
import type { Ticket } from './core/model.ts'

/** A message line as the preview counts it. */
export interface PreviewLine { conversation: string; epoch?: number; at?: string }

/**
 * The tickets a rotation would strand: the ones a worker is actually computing for. Everything else still open — waiting for a
 * person to answer, for review, blocked, or idle between turns — reads from the Store, which the next generation reads too.
 *
 * This is deliberately not `!ended`. Demanding that every conversation be over first is what made an archive impossible while
 * one ticket sat waiting for review, which is a state that lasts hours.
 */
export function inFlight(tickets: readonly Ticket[]): Ticket[] {
  return tickets.filter(ticket => !ticket.ended && ticketStage(ticket).stage === 'working')
}

/** What a workspace's generation has to show for itself. */
export interface ArchivePreview { messages: number; tickets: number; draft: string }

/**
 * Reads one generation's messages and finished tickets, and drafts the hand-off. A message counts only if its conversation
 * belongs to this workspace, under any of the names old data may have written. A finished ticket counts if it ended during
 * this generation (falling back to the generation in its address / creation time when `ended.at` is absent).
 *
 * Tickets still in flight are drafted regardless of workspace: one main Session receives every report in the state directory.
 */
export function archivePreview(input: {
  store: GenerationStore
  workspaceId: string
  epoch: number
  generations: Generations
  sent: readonly PreviewLine[]
  replies: readonly PreviewLine[]
  tickets: readonly Ticket[]
}): ArchivePreview {
  const { epoch, generations, workspaceId } = input
  const aliases = conversationAliases(input.store)
  const mine = new Set(input.store.channels.filter(channel => channel.workspaceId === workspaceId)
    .flatMap(channel => [channel.id, ...aliases[channel.id] ?? []]))
  const belongs = (line: PreviewLine): boolean =>
    mine.has(line.conversation) && generationOf(line, generations) === epoch
  const matchingAddress = (ticket: Ticket): Record<string, string> => {
    for (const channel of ticket.channels ?? []) {
      const addr = (channel.address ?? {}) as Record<string, string>
      if (addr.conversation && mine.has(addr.conversation)) return addr
    }
    return (ticket.channels?.[0]?.address ?? {}) as Record<string, string>
  }
  const opened = (addr: Record<string, string>): number | undefined => {
    const value = Number(addr.epoch)
    return Number.isInteger(value) && value >= 1 ? value : undefined
  }
  const finished = input.tickets.filter(ticket => {
    if (!ticket.ended) return false
    const addr = matchingAddress(ticket)
    const conversation = addr.conversation ?? ''
    if (!mine.has(conversation)) return false
    // A ticket opened in an earlier generation and finished after an archive belongs to the generation in which it ended.
    const endedAt = ticket.ended.at
    if (typeof endedAt === 'string' && endedAt && !Number.isNaN(Date.parse(endedAt))) {
      return generationAt(generations.archives.get(conversation), endedAt) === epoch
    }
    const ep = opened(addr)
    return generationOf({ conversation, at: ticket.createdAt, ...ep !== undefined ? { epoch: ep } : {} }, generations) === epoch
  })
  return {
    messages: input.sent.filter(belongs).length + input.replies.filter(belongs).length,
    tickets: finished.length,
    draft: draftHandoff([...finished, ...input.tickets.filter(ticket => !ticket.ended)], epoch),
  }
}

/** The most a typed hand-off may hold. It becomes the new Session's first message, so it is capped like the draft is. */
export { HANDOFF_LIMIT }

/**
 * What the archive should inject. A person who submitted an empty field asked for a generation that starts blank, so an empty
 * string means none; an absent value means "use the draft the preflight showed", which is the same text they saw.
 *
 * @returns the note to inject, or the reason the request is refused.
 */
export function handoffFor(typed: string | undefined, draft: string): { text: string } | { refuse: string } {
  const text = typed === undefined ? draft : typed.trim()
  if (text.length > HANDOFF_LIMIT) {
    return { refuse: `交接摘要太长（${text.length} 字，上限 ${HANDOFF_LIMIT}）：它要作为新会话的第一条消息，请精简` }
  }
  return { text }
}
