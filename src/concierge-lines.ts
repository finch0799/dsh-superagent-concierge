/** The two JSONL files a chat and dsh-superagent exchange, and the lines they hold.
 *
 * Kept out of `concierge.ts`, which registers tools and so pulls in the whole Executor and assessment schema: a reader that
 * only wants to parse `outbox.jsonl` must not pay for that import cycle. This module imports `node:fs`, `node:path` and
 * nothing else of this repository.
 *
 * A generation is written where it is known and left absent where it is not. Filling in the first generation for a line that
 * merely predates the field would defeat the filter that places such a line by when it was written — which is the only way a
 * reply of the second generation onward stays visible after an archive.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** One line of `inbox.jsonl`: a request the Chat Source turns into a Trigger. */
export interface Request { id: string; conversation: string; thread: string; from: string; text: string; at?: string
  /** The generation this request belongs to; absent means it predates the field, which the reader places by its time. */
  epoch?: number
  /** The member it names, when it names one, which decides the model its worker runs on. */
  role?: string
  /** The model that member chose; the panel resolves it, because the member list lives in the panel's own store. */
  roleModel?: { provider: string; model: string; reasoningEffort?: string }
  /** The Concierge workspace directory this request targets, passed into `DSH_SUPERAGENT_WORKSPACE` for `prepare`. */
  workspaceDir?: string }
/** One line of `outbox.jsonl`: something dsh-superagent said back. */
export interface Reply { id: string; conversation: string; thread: string; kind: string; ticket: string | null; text: string; at: string
  /** The generation this reply belongs to; absent means it predates the field, as for a request. */
  epoch?: number }

interface RepliesCache {
  ino: number
  size: number
  mtimeMs: number
  remainder: Buffer
  items: Reply[]
}
const MAX_CACHE_DIRS = 32
const repliesCache = new Map<string, RepliesCache>()

function parseReplyBuffer(buf: Buffer, into: Reply[]): Buffer {
  let start = 0
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start)
    if (nl < 0) break
    const line = buf.subarray(start, nl).toString('utf8').trim()
    start = nl + 1
    if (!line) continue
    try {
      const reply = JSON.parse(line) as Reply
      if (typeof reply.epoch !== 'number' || !Number.isInteger(reply.epoch) || reply.epoch < 1) delete reply.epoch
      into.push(reply)
    } catch { /* skip malformed/partial line */ }
  }
  return start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0)
}

function readRangeBytes(path: string, start: number, end: number): Buffer {
  const len = end - start
  if (len <= 0) return Buffer.alloc(0)
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(len)
    let readTotal = 0
    while (readTotal < len) {
      const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal)
      if (n <= 0) break
      readTotal += n
    }
    return buf.subarray(0, readTotal)
  } finally {
    closeSync(fd)
  }
}

function snapshotReplies(cached: RepliesCache): Reply[] {
  const out = cached.items.slice()
  if (cached.remainder.length) {
    const tail = cached.remainder.toString('utf8').trim()
    if (tail) {
      try {
        const last = JSON.parse(tail) as Reply
        if (typeof last.epoch !== 'number' || !Number.isInteger(last.epoch) || last.epoch < 1) delete last.epoch
        out.push(last)
      } catch { /* partial concurrent append */ }
    }
  }
  return out
}

/**
 * Reads every reply using an incremental byte-safe tail-read cache, keeping any unterminated trailing bytes as a raw
 * `Buffer` so a concurrent append splitting a multi-byte UTF-8 sequence never injects `\uFFFD` corruption.
 */
export function repliesOf(dir: string): Reply[] {
  const path = join(dir, 'outbox.jsonl')
  if (!existsSync(path)) {
    repliesCache.delete(path)
    return []
  }
  let st: ReturnType<typeof statSync>
  try { st = statSync(path) } catch { repliesCache.delete(path); return [] }
  const cached = repliesCache.get(path)
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return snapshotReplies(cached)
  }
  if (cached && st.ino !== 0 && cached.ino === st.ino && st.size > cached.size) {
    const delta = readRangeBytes(path, cached.size, st.size)
    const combined = cached.remainder.length ? Buffer.concat([cached.remainder, delta]) : delta
    cached.remainder = parseReplyBuffer(combined, cached.items)
    cached.size = cached.size + delta.length
    cached.mtimeMs = st.mtimeMs
    return snapshotReplies(cached)
  }
  const items: Reply[] = []
  const raw = readRangeBytes(path, 0, st.size)
  const remainder = parseReplyBuffer(raw, items)
  if (repliesCache.size >= MAX_CACHE_DIRS) {
    const oldest = repliesCache.keys().next().value
    if (oldest) repliesCache.delete(oldest)
  }
  const entry: RepliesCache = { ino: st.ino, size: raw.length, mtimeMs: st.mtimeMs, remainder, items }
  repliesCache.set(path, entry)
  return snapshotReplies(entry)
}

/** Appends one request in a single atomic `O_CREAT | O_APPEND` write, so the Source never reads a half line or truncates concurrent writes. */
export function dispatchTo(dir: string, request: Request): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'inbox.jsonl'), `${JSON.stringify(request)}\n`)
}
