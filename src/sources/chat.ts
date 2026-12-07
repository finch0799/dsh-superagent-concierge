/** Chat Source: a local conversation as the event stream, for deployments with no GitHub Source.
 *
 * 职责边界（重要）：
 *  - 只做传输：把一条聊天消息转成 Trigger 交给 Engine，把 Outbox 的消息写回聊天存储。
 *  - 绝不调用 ctx.tickets.bindThread()：群聊线程永远不会有"关闭"事件，一旦 follow，票会永远停在
 *    person/review 无法 completed（src/core/tickets.ts 的 followsDone 会一直返回 undefined）。
 *  - 绝不自己推送完成通知：所有对外消息都走 Outbox，保持统一审计与去重。
 *
 * 实验版：没有 HTTP 服务，消息来自 JSONL 文件，回复写到另一个 JSONL 文件。
 * 生产版应把 readNew() 换成 webServer 路由 + SSE。 */
import { z } from 'zod'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import type { SourceKind } from './kind.ts'
import { health, type SourceContext } from './host.ts'

export const SOURCE = 'chat'

const ChatConfigSchema = z.object({
  /** Directory holding `inbox.jsonl` (user messages) and `outbox.jsonl` (agent replies). */
  dropDir: z.string().default(''),
  /** Polling interval in seconds; also the delay before a new message is picked up. */
  pollSeconds: z.number().int().min(1).max(300).default(2),
}).strict()
export type ChatConfig = z.infer<typeof ChatConfigSchema>

/** One line of `inbox.jsonl`: a person wrote something in a conversation. */
const InboxSchema = z.looseObject({
  id: z.string().min(1),
  conversation: z.string().min(1).default('main'),
  thread: z.string().min(1).default('main'),
  from: z.string().min(1).default('operator'),
  text: z.string(),
  at: z.string().optional(),
  /** The generation the person wrote this in; absent means the first, which covers everything written before archiving. */
  epoch: z.number().int().min(1).optional(),
})
type InboxMessage = z.infer<typeof InboxSchema>

/** Builds the Trigger of one chat message. A conversation's thread key is stable, so a follow-up lands on the same Ticket.
 * The reply address carries the conversation directory, because a Source Channel receives only the command runner, not the
 * Source's configuration. */
export function chatTrigger(message: InboxMessage, dir = ''): Trigger {
  const thread = `${message.conversation}:${message.thread}`
  return {
    id: key('chat', message.conversation, message.thread, message.id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: message.from },
    human: true,
    // Every message in this Source addresses the agent: a person writes here only to ask it for work.
    addressed: 'mention',
    at: message.at ?? new Date().toISOString(),
    text: message.text,
    // The generation rides in the address as well as in `meta`: the Channel reads the address back when it writes the reply,
    // so an acknowledgement of a message written in the current generation is not filed under the first one. A message that
    // names none leaves the field out rather than writing `1`: filling in the first generation would short-circuit the rule
    // that places such a line by when it was written, which is what keeps an old line in the generation it belongs to.
    channel: { source: SOURCE, thread: threadKey({ source: SOURCE, id: thread }),
      address: { conversation: message.conversation, thread: message.thread, ...dir ? { dir } : {},
        ...message.epoch !== undefined ? { epoch: String(message.epoch) } : {} } },
    // `meta` carries the fields the panel wrote beyond the message itself: the member a request names, the model that member
    // chose, its workspace directory, and the generation it belongs to. The Executor reads them back from here.
    meta: { conversation: message.conversation, thread: message.thread, messageId: message.id, epoch: message.epoch ?? 1,
      ...(message as { role?: unknown }).role ? { role: (message as { role?: string }).role } : {},
      ...(message as { roleModel?: unknown }).roleModel ? { roleModel: (message as { roleModel?: unknown }).roleModel } : {},
      ...(message as { workspaceDir?: unknown }).workspaceDir ? { workspaceDir: (message as { workspaceDir?: string }).workspaceDir } : {} },
  }
}

export const chatKind: SourceKind<ChatConfig> = {
  kind: SOURCE,
  title: { zh: '聊天', en: 'Chat' },
  description: { zh: '把本地对话目录里的消息当作请求来源。', en: 'Treats messages in a local conversation directory as the source of requests.' },
  schema: ChatConfigSchema,
  fields: [
    { key: 'dropDir', type: 'text', label: { zh: '对话目录', en: 'Conversation directory' },
      hint: { zh: '放 inbox.jsonl 的绝对路径；回复写到同目录的 outbox.jsonl。', en: 'Absolute path holding inbox.jsonl; replies go to outbox.jsonl beside it.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 1, max: 300,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: [SOURCE],
  /** Every message this Source produces is addressed to the agent, so it always listens. */
  scope: () => ({ listened: true, observed: false, row: 'main' }),
  channel: {
    async send(host, message: OutboundMessage): Promise<'sent' | 'gone'> {
      const dir = message.channel.address.dir
      if (!dir) throw new Error('The Chat Source names no conversation directory')
      const conversation = message.channel.address.conversation ?? 'main'
      const thread = message.channel.address.thread ?? 'main'
      // A reply belongs to the generation open when it is written, not the one its request arrived in: a ticket may wait for a
      // person across an archive, and its result has to reach the conversation that is open now. The address's own generation
      // is the fallback for a host that has none, and a line written before archiving existed has neither.
      const epoch = host.generation?.() ?? (Number(message.channel.address.epoch) || 1)
      const line = JSON.stringify({ id: message.id, conversation, thread, kind: message.kind, ticket: message.ticketId ?? null,
        text: message.text, at: new Date().toISOString(), epoch })
      appendFileSync(join(dir, 'outbox.jsonl'), `${line}\n`)
      return 'sent'
    },
    link: (address) => ({ url: '', label: { zh: `对话 ${address.conversation ?? 'main'}`, en: `Conversation ${address.conversation ?? 'main'}` } }),
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().optional() })).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许派活的人', en: 'People who may ask for work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '标识', en: 'Id' } }] }],
    explicit: { zh: '在这个对话里写的每条消息都算直接请求。', en: 'Every message written in this conversation counts as a direct request.' },
  },
}

export const name = 'dsh-superagent-chat'
export const inject = ['orchestrator']

/** Reads cursor and delivered ids from a small state file so a restart does not replay messages. */
type Cursor = { read: number }
interface InboxStat { ino: number; size: number; mtimeMs: number; cursorMtimeMs: number }
const MAX_INBOX_STATS = 32
const inboxStats = new Map<string, InboxStat>()
function rememberInboxStat(inbox: string, stat: InboxStat): void {
  if (!inboxStats.has(inbox) && inboxStats.size >= MAX_INBOX_STATS) {
    const oldest = inboxStats.keys().next().value
    if (oldest) inboxStats.delete(oldest)
  }
  inboxStats.set(inbox, stat)
}

const chatWakeups = new Set<() => void>()

/** Wakes any active Chat Source poll loop immediately so newly appended `inbox.jsonl` messages are picked up without waiting for `pollSeconds`. */
export function notifyChatInboxWritten(): void {
  for (const wake of [...chatWakeups]) wake()
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(chatKind), 'chat: source kind')
  ctx.effect(() => {
    const host = ctx.orchestrator.context(chatKind)
    let stopped = false
    let wakePending = false
    let wakeResolver: (() => void) | null = null
    const signal = new AbortController()
    const wake = () => {
      wakePending = true
      if (wakeResolver) {
        const resolve = wakeResolver
        wakeResolver = null
        resolve()
      }
    }
    chatWakeups.add(wake)
    void (async () => {
      await host.ready.catch(() => {})
      while (!stopped && !signal.signal.aborted) {
        wakePending = false
        await round(host)
        if (stopped || signal.signal.aborted) break
        if (wakePending) continue
        const delayMs = (host.config<ChatConfig>(SOURCE)?.pollSeconds ?? 2) * 1000
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer)
            signal.signal.removeEventListener('abort', finish)
            if (wakeResolver === finish) wakeResolver = null
            resolve()
          }
          const timer = setTimeout(finish, delayMs)
          wakeResolver = finish
          signal.signal.addEventListener('abort', finish, { once: true })
          if (wakePending) finish()
        })
      }
    })()
    return () => {
      stopped = true
      chatWakeups.delete(wake)
      signal.abort()
    }
  }, 'chat: poll loop')
}

/** One polling round: take in the messages the cursor has not covered, then advance it. */
async function round(ctx: SourceContext): Promise<void> {
  const config = ctx.config<ChatConfig>(SOURCE)
  if (!config) { ctx.report(SOURCE, health('paused', 'sourceOff')); return }
  if (!config.dropDir) { ctx.report(SOURCE, { state: 'paused', detail: 'The Chat Source names no conversation directory', at: new Date().toISOString() }); return }
  try {
    const dir = config.dropDir
    mkdirSync(dir, { recursive: true })
    const inbox = join(dir, 'inbox.jsonl')
    // Never truncate `inbox.jsonl` on cold start: a concurrent `dispatchTo` may have just appended the first line.
    if (!existsSync(inbox)) {
      ctx.report(SOURCE, { state: 'ready', detail: 'Listening', at: new Date().toISOString() })
      return
    }
    const cursorFile = join(dir, '.cursor.json')
    const inboxStat = statSync(inbox)
    const cursorStatMtime = existsSync(cursorFile) ? statSync(cursorFile).mtimeMs : -1
    const prev = inboxStats.get(inbox)
    if (prev && prev.ino === inboxStat.ino && prev.size === inboxStat.size && prev.mtimeMs === inboxStat.mtimeMs && prev.cursorMtimeMs === cursorStatMtime) {
      ctx.report(SOURCE, { state: 'ready', detail: 'Listening', at: new Date().toISOString() })
      return
    }
    let cursor: Cursor = { read: 0 }
    if (existsSync(cursorFile)) {
      try {
        const parsed = JSON.parse(readFileSync(cursorFile, 'utf8')) as Partial<Cursor>
        if (typeof parsed.read === 'number' && Number.isInteger(parsed.read) && parsed.read >= 0) cursor = { read: parsed.read }
      } catch {
        // Corrupt cursor falls back to 0; Trigger IDs are idempotent so replays store nothing twice.
        cursor = { read: 0 }
      }
    }
    const raw = readFileSync(inbox, 'utf8')
    // Only consume newline-terminated lines so a concurrent mid-flush append of a large JSONL line is never permanently skipped.
    const lastNl = raw.lastIndexOf('\n')
    const completeText = lastNl >= 0 ? raw.slice(0, lastNl + 1) : ''
    const lines = completeText ? completeText.split(/\r?\n/).filter(Boolean) : []
    // The file may be truncated or replaced while the service runs; a cursor past its end must not hide new messages.
    const start = cursor.read > lines.length ? 0 : cursor.read
    let scanned = 0
    let taken = 0
    for (const line of lines.slice(start)) {
      scanned++
      let message: InboxMessage
      try { message = InboxSchema.parse(JSON.parse(line)) } catch { continue }
      // Stable id from the message id: a replay after a restart stores nothing twice.
      await ctx.receive(chatTrigger(message, config.dropDir))
      taken++
    }
    if (scanned > 0) {
      const temp = `${cursorFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
      writeFileSync(temp, JSON.stringify({ read: start + scanned }))
      let renamed = false
      for (let attempt = 0; attempt < 5; attempt++) {
        try { renameSync(temp, cursorFile); renamed = true; break }
        catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY') && attempt < 4) {
            await new Promise(r => setTimeout(r, 25 * (attempt + 1)))
            continue
          }
          break
        }
      }
      if (!renamed) {
        // Fallback when Windows briefly holds `.cursor.json`: write directly so cursor still advances, and remove orphan tmp.
        try { writeFileSync(cursorFile, JSON.stringify({ read: start + scanned })) } catch {}
        try { const { unlinkSync } = await import('node:fs'); unlinkSync(temp) } catch {}
      }
      const afterCursorMtime = existsSync(cursorFile) ? statSync(cursorFile).mtimeMs : -1
      rememberInboxStat(inbox, { ino: inboxStat.ino, size: inboxStat.size, mtimeMs: inboxStat.mtimeMs, cursorMtimeMs: afterCursorMtime })
      ctx.report(SOURCE, { state: 'ready', detail: taken ? `${taken} messages taken in` : 'Listening', at: new Date().toISOString() })
    } else {
      rememberInboxStat(inbox, { ino: inboxStat.ino, size: inboxStat.size, mtimeMs: inboxStat.mtimeMs, cursorMtimeMs: cursorStatMtime })
      ctx.report(SOURCE, { state: 'ready', detail: 'Listening', at: new Date().toISOString() })
    }
  } catch (error) {
    ctx.report(SOURCE, { state: 'error', detail: `The Chat Source failed to read: ${String(error)}`, at: new Date().toISOString() })
  }
}
