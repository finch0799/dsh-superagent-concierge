/** What one generation leaves the next: a deterministic note, never a model's summary.
 *
 * The note is built from stored facts only — a ticket's title, its stage, its last report — because a summary the model wrote
 * can be wrong about the very thing the next generation will act on, and nothing downstream can tell. It is also capped: a
 * hand-off that overflows the budget is trimmed by priority, never dropped whole, since a truncated note still names the
 * tickets in flight.
 *
 * Kept apart from the panel so the ordering rule (in flight > agreements > history) is one testable function.
 */
import { ticketStage } from './core/stage.ts'
import type { Ticket } from './core/model.ts'

/** What one ticket contributes to the note. */
export interface HandoffTicket {
  /** The ticket's id, so the next generation can read it instead of guessing from a title. */
  id?: string
  title: string
  /** The stage a person would name, such as `working` or `person/review`. */
  stage: string
  /** The last report's summary, already one line. */
  outcome?: string
  /** What a person is being asked, when the ticket is waiting on one: the question the next generation must not lose. */
  question?: string
  /** Whether the ticket is still in flight: it will report into the next generation. */
  open: boolean
  /** An agreement, which has no id or stage: it renders as one plain line. */
  agreement?: true
}

/** What the previous generation leaves behind. */
export interface HandoffInput {
  /** The generation that just closed. */
  epoch: number
  /** The tickets it accepted, in any order. */
  tickets: readonly HandoffTicket[]
  /** Agreements a person made that are not a ticket, such as "keep the tone short". */
  agreements?: readonly string[]
  /** One line of policy the next generation has to keep in mind. */
  policy?: string
}

/**
 * The most characters a hand-off may take. A note is injected as one message in a Session that starts empty, and everything
 * after it competes with its tickets' reports, so 2000 characters — about a thousand tokens — is the point where a note still
 * fits a generation's first turns without becoming the reason it runs out.
 */
export const HANDOFF_LIMIT = 2000

/** One line of a ticket, whether it is still in flight or already done. When `withDetail` is false, keeps id, title and stage so the next generation can still call `orchestrator_read`. */
function line(ticket: HandoffTicket, withDetail = true): string {
  // The id is what `orchestrator_read` takes; a title alone cannot be looked up, so it goes first.
  const named = `${ticket.id ? `${ticket.id} ` : ''}${ticket.title.replace(/\s+/g, ' ').trim().slice(0, 80)}`
  const asked = withDetail && ticket.question ? `；在等回答：${ticket.question.replace(/\s+/g, ' ').trim().slice(0, 120)}` : ''
  const why = withDetail && ticket.outcome ? `：${ticket.outcome.replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''
  return `- ${named}（${ticket.stage}）${asked}${why}`
}

/**
 * Drafts the note from stored tickets: what is open, what each was doing, and what the closed ones ended with. Deterministic —
 * the same tickets always read the same — so a person can edit it before archiving and know what the next generation gets.
 */
export function draftHandoff(tickets: readonly Ticket[], epoch: number): string {
  return handoffNote({ epoch, tickets: tickets.map(ticket => {
    const stage = ticketStage(ticket)
    const summary = ticket.assignments.at(-1)?.report?.summary
    // `action` only exists on the person and queued stages; naming it as `stage/action` is what a person reads in the panel.
    const named = 'action' in stage && stage.action ? `${stage.stage}/${stage.action}` : stage.stage
    const question = ticket.attention?.question
    return { id: ticket.id, title: ticket.title, stage: named, open: !ticket.ended,
      ...summary ? { outcome: summary } : {}, ...question ? { question } : {} }
  }) })
}

/**
 * Builds the note, trimmed to `limit` characters by priority: what is still in flight first, then the agreements, then what
 * already finished. Trimming drops whole lines from the least important end, and a section whose lines were all dropped is
 * dropped with its heading, so the note never says "nothing in flight" when it merely ran out of room.
 *
 * The order a caller passes decides what survives a trim, and it should be most-important-first: the sections' lines are
 * dropped from the back.
 */
export function handoffNote(input: HandoffInput, limit = HANDOFF_LIMIT): string {
  const open = input.tickets.filter(ticket => ticket.open)
  const done = input.tickets.filter(ticket => !ticket.open)
  // Every section keeps its tickets, not its text, so trimming decides from the tickets rather than from a rendered string. A
  // ticket is shortened once — keeping its id, title and stage — before any ticket is dropped.
  const sections: { heading: string; tickets: HandoffTicket[]; shortened: boolean }[] = [
    // In flight first: an id, a stage, and what a person is being asked is what the next generation cannot recover elsewhere.
    { heading: '仍在途（会向这一轮回报）：', tickets: open, shortened: false },
    { heading: '约定：', tickets: (input.agreements ?? []).map(item => ({ title: item, stage: '', open: true, agreement: true })), shortened: false },
    { heading: '本代已完成：', tickets: done, shortened: false },
  ]
  const head = `第 ${input.epoch} 轮留下的交接摘要。这是上一轮亲手写下的事实，不是推测；需要细节时用 orchestrator_read 查票。`
  const policy = input.policy?.replace(/\s+/g, ' ').trim().slice(0, 400)
  const build = (): string => [head, ...(policy ? [policy] : []), ...sections.filter(section => section.tickets.length)
    .flatMap(section => [section.heading, ...section.tickets.map(ticket => section.heading === '约定：'
      ? `- ${ticket.title.replace(/\s+/g, ' ').trim()}`
      : line(ticket, !section.shortened))])].join('\n')
  let text = build()
  if (text.length <= limit) return text
  // Pass 1: shed detail before substance. Take the outcome and the question off, newest-last section first, keeping every
  // ticket's id and stage: a ticket whose summary was dropped is still one the next generation can read.
  for (const section of [...sections].reverse()) {
    if (section.heading === '约定：' || section.shortened) continue
    section.shortened = true
    text = build()
    if (text.length <= limit) return text
  }
  // Pass 2: drop whole tickets from the least important end, and an emptied section with its heading.
  for (const section of [...sections].reverse()) {
    while (section.tickets.length && text.length > limit) {
      section.tickets.pop()
      text = build()
    }
    if (text.length <= limit) return text
  }
  // A limit below the header's own length is a caller's mistake, but the caller still gets something inside it rather than a
  // note that overflows the budget it named.
  return text.length <= limit ? text : text.slice(0, limit)
}
