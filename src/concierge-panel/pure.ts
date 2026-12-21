/** Pure helpers for the Concierge host: native open specs, hunk reversal, stream folding, schedules, feeds, and inbox reading. */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cronNext } from '../infra/cron.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import type { Feed, LivePulse, Role, Schedule, Sent, Step, UnifiedHunk } from './types.ts'

/**
 * Encodes a Windows path for `explorer.exe` so commas, equals signs, spaces, and non-ASCII characters survive
 * Explorer's own command-line parser (same contract as `@deepseek-ai/dsh-native-command`).
 */
export function windowsExplorerTarget(windowsPath: string): string {
  return pathToFileURL(windowsPath, { windows: true }).href
    .replace(/(?:%[89A-F][0-9A-F])+/gi, escaped => decodeURIComponent(escaped))
    .replaceAll(',', '%2C')
    .replaceAll('=', '%3D')
}

/** Builds the platform-specific native opener command + args + Windows GUI visibility flag. */
export function nativeOpenSpec(
  canonicalPath: string,
  options: { reveal?: boolean; isDir?: boolean; platform?: NodeJS.Platform } = {},
): { cmd: string; args: string[]; windowsHide: boolean } {
  const plat = options.platform ?? process.platform
  const reveal = Boolean(options.reveal && !options.isDir)
  if (plat === 'win32') {
    const target = windowsExplorerTarget(canonicalPath)
    return { cmd: 'explorer.exe', args: reveal ? ['/select,', target] : [target], windowsHide: false }
  }
  if (plat === 'darwin') {
    return { cmd: 'open', args: reveal ? ['-R', canonicalPath] : [canonicalPath], windowsHide: true }
  }
  return { cmd: 'xdg-open', args: [reveal ? dirname(canonicalPath) : canonicalPath], windowsHide: true }
}

/**
 * Reverse-applies unified diff hunks to restore a text file to its pre-edit content.
 * Verifies every context (` `) and added (`+`) line against `currentText` so manual edits made after the
 * agent finished are never silently overwritten.
 */
export function reverseApplyUnifiedHunks(
  currentText: string,
  hunks: readonly UnifiedHunk[],
): { ok: true; restored: string } | { ok: false; reason: string } {
  if (!hunks.length) return { ok: true, restored: currentText }
  const useCrlf = currentText.includes('\r\n')
  const normalized = currentText.replace(/\r\n/g, '\n')
  const hadTrailingNl = normalized.endsWith('\n')
  const srcLines = normalized === '' ? [] : (hadTrailingNl ? normalized.slice(0, -1).split('\n') : normalized.split('\n'))

  // Sort hunks by newStart descending so splicing from bottom to top keeps earlier line indices exact.
  const ordered = [...hunks].sort((a, b) => (b.newStart ?? 0) - (a.newStart ?? 0))
  const out = [...srcLines]
  let sawNoNewlineOnOld = false
  let sawNoNewlineOnNew = false
  let touchedEnd = false
  for (const hunk of ordered) {
    const rawLines = Array.isArray(hunk.lines) ? hunk.lines : []
    const expectedNew: string[] = []
    const restoredOld: string[] = []
    let noNewlineOnNew = false
    let noNewlineOnOld = false
    let lastKind: ' ' | '+' | '-' | '' = ''
    for (const line of rawLines) {
      if (line.startsWith('\\')) {
        if (lastKind === '+') noNewlineOnNew = true
        else if (lastKind === '-') noNewlineOnOld = true
        else if (lastKind === ' ') { noNewlineOnNew = true; noNewlineOnOld = true }
        continue
      }
      const tag = line[0]
      const body = line.slice(1)
      if (tag === ' ') {
        expectedNew.push(body)
        restoredOld.push(body)
        lastKind = ' '
      } else if (tag === '+') {
        expectedNew.push(body)
        lastKind = '+'
      } else if (tag === '-') {
        restoredOld.push(body)
        lastKind = '-'
      }
    }
    const startIdx = hunk.newLines === 0
      ? Math.max(0, Math.min(out.length, hunk.newStart))
      : Math.max(0, hunk.newStart - 1)
    if (startIdx + expectedNew.length > out.length) {
      return { ok: false, reason: '文件内容在任务结束后已被手动修改，已跳过覆盖以防丢失你的改动' }
    }
    for (let i = 0; i < expectedNew.length; i++) {
      if (out[startIdx + i] !== expectedNew[i]) {
        return { ok: false, reason: '文件内容在任务结束后已被手动修改，已跳过覆盖以防丢失你的改动' }
      }
    }
    if (startIdx + expectedNew.length === out.length) {
      touchedEnd = true
      if (noNewlineOnOld) sawNoNewlineOnOld = true
      if (noNewlineOnNew) sawNoNewlineOnNew = true
    }
    out.splice(startIdx, expectedNew.length, ...restoredOld)
  }

  let joined = out.join('\n')
  const shouldEndWithNl = out.length > 0 && (
    sawNoNewlineOnOld
      ? false
      : (sawNoNewlineOnNew && touchedEnd ? true : (hadTrailingNl || currentText === ''))
  )
  if (shouldEndWithNl) joined += '\n'
  if (useCrlf) joined = joined.replace(/\n/g, '\r\n')
  return { ok: true, restored: joined }
}

/** Valid reasoning effort levels accepted by DSH `llm-pi-ai` and `agent-default-model`. */
export const VALID_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export const LIVE_THINKING_MAX = 2400
const LIVE_DRAFT_MAX = 1200
const LIVE_TOOLS_MAX = 8

export function tailClamp(text: string, max: number): string {
  if (text.length <= max) return text
  const sliced = text.slice(-max)
  const nl = sliced.indexOf('\n')
  return nl > 0 && nl < 120 ? sliced.slice(nl + 1) : sliced
}

export function latestLineSnippet(text: string, max = 140): string {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  return last.replace(/\s+/g, ' ').slice(0, max)
}

export function toolDetailFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const o = args as Record<string, unknown>
  const raw = o.path ?? o.file_path ?? o.pattern ?? o.command ?? o.url ?? o.query ?? o.title ?? o.resource ?? o.kind ?? ''
  return String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 56)
}

/**
 * Folds one DSH `agent/assistant-stream` frame (`start` | `chunk` | `end`) into a bounded `LivePulse` snapshot.
 * Pure helper so streaming accumulation and truncation can be unit-tested deterministically.
 */
export function applyAssistantStreamFrame(
  prev: LivePulse | undefined,
  target: { scope: 'master' | 'worker'; ticketId?: string },
  frame: Record<string, unknown>,
  toolLabels: Record<string, string>,
  nowMs = Date.now(),
): LivePulse | null {
  const ftype = String(frame?.type ?? '')
  const isMaster = target.scope === 'master'
  const baseStartedAt = prev?.status === 'running' && prev.startedAt ? prev.startedAt : nowMs
  const prevTools = prev?.status === 'running' && Array.isArray(prev.tools) ? prev.tools.map(t => ({ ...t })) : []

  if (ftype === 'start') {
    const carriedThinking = prev?.status === 'running' && prev.thinking ? prev.thinking : ''
    return {
      scope: target.scope,
      ...(target.ticketId ? { ticketId: target.ticketId } : {}),
      status: 'running',
      phase: 'thinking',
      action: isMaster ? '助手正在思考…' : '模型思考中…',
      snippet: prev?.status === 'running' ? (prev.snippet ?? '') : '',
      thinking: carriedThinking,
      draft: '',
      tools: prevTools.map(t => ({ ...t, done: true })),
      startedAt: baseStartedAt,
      updatedAt: nowMs,
    }
  }

  if (ftype === 'end') {
    if (!prev || prev.status !== 'running') return null
    return {
      ...prev,
      updatedAt: nowMs,
    }
  }

  if (ftype !== 'chunk') return null
  const chunk = (frame.chunk && typeof frame.chunk === 'object' ? frame.chunk : null) as Record<string, unknown> | null
  if (!chunk) return null
  const ctype = String(chunk.type ?? '')

  const next: LivePulse = {
    scope: target.scope,
    ...(target.ticketId ? { ticketId: target.ticketId } : {}),
    status: 'running',
    phase: prev?.phase ?? 'thinking',
    action: prev?.action || (isMaster ? '助手正在思考…' : '模型思考中…'),
    snippet: prev?.snippet ?? '',
    thinking: prev?.status === 'running' ? (prev.thinking ?? '') : '',
    draft: prev?.status === 'running' ? (prev.draft ?? '') : '',
    tools: prevTools,
    startedAt: baseStartedAt,
    updatedAt: nowMs,
  }

  if (ctype === 'block-start') {
    const bt = String(chunk.blockType ?? '')
    if (bt === 'reasoning') {
      next.phase = 'thinking'
      next.action = isMaster ? '助手正在思考…' : '正在深度思考…'
      if (next.thinking && !next.thinking.endsWith('\n\n')) next.thinking = tailClamp(next.thinking + '\n\n', LIVE_THINKING_MAX)
      return next
    }
    if (bt === 'text') {
      next.phase = 'answering'
      next.action = isMaster ? '助手正在组织回复…' : '正在输出回复…'
      return next
    }
    if (bt === 'tool-call') {
      next.phase = 'tool'
      next.action = isMaster ? '助手正在调用工具…' : '正在准备调用工具…'
      return next
    }
    return null
  }

  if (ctype === 'reasoning-delta') {
    const delta = typeof chunk.text === 'string' ? chunk.text : ''
    if (!delta) return null
    next.thinking = tailClamp((next.thinking ?? '') + delta, LIVE_THINKING_MAX)
    next.phase = 'thinking'
    next.action = isMaster ? '助手正在深度思考…' : '正在深度思考…'
    const line = latestLineSnippet(next.thinking)
    if (line) next.snippet = line
    return next
  }

  if (ctype === 'text-delta') {
    const delta = typeof chunk.text === 'string' ? chunk.text : ''
    if (!delta) return null
    next.draft = tailClamp((next.draft ?? '') + delta, LIVE_DRAFT_MAX)
    next.phase = 'answering'
    next.action = isMaster ? '助手正在组织回复…' : '正在输出回复…'
    const line = latestLineSnippet(next.draft)
    if (line) next.snippet = line
    return next
  }

  if (ctype === 'tool-call-delta') {
    const name = typeof chunk.name === 'string' ? chunk.name.trim() : ''
    const id = typeof chunk.id === 'string' ? chunk.id : ''
    if (!name && !id) return null
    next.phase = 'tool'
    const tools = next.tools ?? []
    let hit = id ? tools.find(t => t.id === id) : undefined
    if (!hit && name) {
      const label = toolLabels[name] || `正在调用 ${name}`
      hit = { ...(id ? { id } : {}), name, label, done: false }
      tools.push(hit)
      while (tools.length > LIVE_TOOLS_MAX) tools.shift()
      next.action = label
    } else if (hit && name && !hit.name) {
      hit.name = name
      hit.label = toolLabels[name] || `正在调用 ${name}`
      next.action = hit.label
    } else if (hit) {
      next.action = hit.detail ? `${hit.label}：${hit.detail}` : hit.label
    }
    next.tools = tools
    return next
  }

  if (ctype === 'block-end') {
    const block = (chunk.block && typeof chunk.block === 'object' ? chunk.block : null) as Record<string, unknown> | null
    if (block && (block.type === 'tool-call' || block.type === 'toolCall' || block.type === 'tool_use')) {
      const name = String(block.name ?? '').trim()
      const id = typeof block.id === 'string' ? block.id : ''
      const detail = toolDetailFromArgs(block.input ?? block.arguments)
      const label = toolLabels[name] || (name ? `正在调用 ${name}` : '正在调用工具')
      const tools = next.tools ?? []
      let hit = id ? tools.find(t => t.id === id) : tools.findLast(t => t.name === name && !t.done)
      if (!hit && name) {
        hit = { ...(id ? { id } : {}), name, label, done: false }
        tools.push(hit)
        while (tools.length > LIVE_TOOLS_MAX) tools.shift()
      }
      if (hit) {
        if (detail) hit.detail = detail
        next.action = detail ? `${hit.label}：${detail}` : hit.label
      }
      next.tools = tools
      next.phase = 'tool'
      return next
    }
    return null
  }

  return null
}

interface SentCache {
  ino: number
  size: number
  mtimeMs: number
  remainder: Buffer
  lastAt: string
  items: Sent[]
}
const MAX_SENT_CACHE_DIRS = 32
const sentCache = new Map<string, SentCache>()

function readFileRangeBytes(path: string, start: number, end: number): Buffer {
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

function parseSentBuffer(buf: Buffer, cache: SentCache): Buffer {
  let start = 0
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start)
    if (nl < 0) break
    const line = buf.subarray(start, nl).toString('utf8').trim()
    start = nl + 1
    if (!line) continue
    let entry: Sent
    try { entry = JSON.parse(line) as Sent } catch { continue }
    if (typeof entry.epoch !== 'number' || !Number.isInteger(entry.epoch) || entry.epoch < 1) delete entry.epoch
    if (entry.at) {
      cache.lastAt = entry.at
    } else if (cache.lastAt) {
      entry.at = cache.lastAt
    } else {
      // Never backfill an earlier timestampless gen-1 line with a later gen-2 timestamp; default it to epoch 1 cleanly.
      if (entry.epoch === undefined) entry.epoch = 1
    }
    cache.items.push(entry)
  }
  return start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0)
}

function snapshotSent(cache: SentCache): Sent[] {
  const out = cache.items.slice()
  if (cache.remainder.length) {
    const tail = cache.remainder.toString('utf8').trim()
    if (tail) {
      try {
        const entry = JSON.parse(tail) as Sent
        if (typeof entry.epoch !== 'number' || !Number.isInteger(entry.epoch) || entry.epoch < 1) delete entry.epoch
        if (!entry.at && cache.lastAt) entry.at = cache.lastAt
        else if (!entry.at && entry.epoch === undefined) entry.epoch = 1
        out.push(entry)
      } catch { /* partial concurrent append */ }
    }
  }
  return out
}

export function sentOf(dir: string): Sent[] {
  const path = join(dir, 'inbox.jsonl')
  if (!existsSync(path)) {
    sentCache.delete(path)
    return []
  }
  let st: ReturnType<typeof statSync>
  try { st = statSync(path) } catch { sentCache.delete(path); return [] }
  const cached = sentCache.get(path)
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return snapshotSent(cached)
  }
  if (cached && st.ino !== 0 && cached.ino === st.ino && st.size > cached.size) {
    const delta = readFileRangeBytes(path, cached.size, st.size)
    const combined = cached.remainder.length ? Buffer.concat([cached.remainder, delta]) : delta
    cached.remainder = parseSentBuffer(combined, cached)
    cached.size = cached.size + delta.length
    cached.mtimeMs = st.mtimeMs
    return snapshotSent(cached)
  }
  const raw = readFileRangeBytes(path, 0, st.size)
  const entry: SentCache = { ino: st.ino, size: raw.length, mtimeMs: st.mtimeMs, remainder: Buffer.alloc(0), lastAt: '', items: [] }
  entry.remainder = parseSentBuffer(raw, entry)
  if (sentCache.size >= MAX_SENT_CACHE_DIRS) {
    const oldest = sentCache.keys().next().value
    if (oldest) sentCache.delete(oldest)
  }
  sentCache.set(path, entry)
  return snapshotSent(entry)
}

export function stepsOf(ticket: Ticket): Step[] {
  const steps: Step[] = [{ at: ticket.createdAt, kind: 'created', text: '已接单', round: 0 }]
  for (const [index, assignment] of (ticket.assignments as Assignment[]).entries()) {
    // 只有 startedAt 才是真的开跑；pending 的 assignment 的 createdAt 只是进队时间，别把排队说成执行。
    if (assignment.startedAt) {
      steps.push({ at: assignment.startedAt, kind: 'started', round: index + 1,
        text: assignment.report ? '执行器启动（已收到报告）' : '执行器启动' })
    } else if (assignment.state === 'pending') {
      steps.push({ at: assignment.createdAt, kind: 'queued', round: index + 1, text: '排队等执行槽位' })
    }
    const report = assignment.report
    if (report) steps.push({ at: report.at, kind: report.state, text: report.summary, round: index + 1 })
  }
  if (ticket.attention) steps.push({ at: ticket.updatedAt, kind: 'question', text: ticket.attention.question, round: 0 })
  if (ticket.delivery) steps.push({ at: ticket.delivery.at, kind: 'delivery', text: ticket.delivery.error, round: 0 })
  if (ticket.ended) steps.push({ at: ticket.ended.at, kind: 'ended', round: 0,
    text: ticket.ended.reason ? `结束：${ticket.ended.outcome}（${ticket.ended.reason}）` : `结束：${ticket.ended.outcome}` })
  return steps.sort((left, right) => String(left.at).localeCompare(String(right.at)))
}

export const DEFAULT_ROLES: Role[] = [
  { id: 'dev', name: '开发者', color: '#4e8cf5', prompt: '你是开发者。只按任务卡范围内改代码，改完自报改了哪些文件、跑了什么验证、还有什么没把握。' },
  { id: 'ops', name: '运维', color: '#f5734e', prompt: '你是运维。只读排查优先，涉及重启、删除、覆盖生产的一律先说明再要确认。' },
  { id: 'review', name: '审计', color: '#8b5cf6', prompt: '你是审计者。只读，逐条给 PASS/BLOCK，BLOCK 必须带文件与行号。' },
]

/**
 * When a feed is next due. `cron` wins over `everySeconds`; both count from the last run, so the due check and what the
 * panel shows are the same number.
 */
export const feedNextAt = (feed: Feed): number => {
  if (feed.cron) return cronNext(feed.cron, feed.lastAt ? Date.parse(feed.lastAt) : Date.now() - 60_000)
  const every = Math.max(300, feed.everySeconds ?? 1800) * 1000
  const last = feed.lastAt ? Date.parse(feed.lastAt) : NaN
  return isNaN(last) ? Date.now() : last + every
}
export const feedDue = (feed: Feed): boolean => feedNextAt(feed) <= Date.now()
/** A cron expression that has been read once, so a typo fails the request instead of becoming a feed that never polls. */
export const cronChecked = (expression: string): string => { cronNext(expression); return expression.trim() }

/** Validates `"HH:MM"` with 0 <= HH <= 23 and 0 <= MM <= 59. */
export function parseDailyAt(value: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined
  return { hour, minute }
}

/**
 * Computes the next scheduled fire timestamp (ms) for a Schedule.
 * For `dailyAt`, anchors on `lastAt ?? createdAt` so once today's scheduled minute arrives (`next <= now`),
 * `nextAt <= now` actually becomes true and the scheduler fires instead of skipping straight to tomorrow.
 */
export function scheduleNextAt(schedule: Pick<Schedule, 'cron' | 'dailyAt' | 'everySeconds' | 'lastAt' | 'createdAt'>, now = Date.now()): number {
  if (schedule.cron) {
    const parsedLast = schedule.lastAt ? Date.parse(schedule.lastAt) : NaN
    const from = Number.isFinite(parsedLast) ? parsedLast : now - 60_000
    return cronNext(schedule.cron, from)
  }
  if (schedule.dailyAt) {
    const parsed = parseDailyAt(schedule.dailyAt)
    if (parsed) {
      const lastMs = schedule.lastAt ? Date.parse(schedule.lastAt) : NaN
      const createdMs = schedule.createdAt ? Date.parse(schedule.createdAt) : NaN
      const anchor = Number.isFinite(lastMs) ? lastMs : (Number.isFinite(createdMs) ? createdMs : NaN)
      if (Number.isFinite(anchor)) {
        const next = new Date(anchor)
        next.setHours(parsed.hour, parsed.minute, 0, 0)
        if (next.getTime() <= anchor) next.setDate(next.getDate() + 1)
        return next.getTime()
      }
      // Legacy dailyAt without lastAt/createdAt: if today's minute just arrived within the last 60s, fire now; else tomorrow.
      const today = new Date(now)
      today.setHours(parsed.hour, parsed.minute, 0, 0)
      if (today.getTime() <= now && now - today.getTime() < 60_000) return today.getTime()
      if (today.getTime() <= now) today.setDate(today.getDate() + 1)
      return today.getTime()
    }
  }
  const every = Math.max(30, schedule.everySeconds ?? 0) * 1000
  const last = schedule.lastAt ? Date.parse(schedule.lastAt) : NaN
  return Number.isFinite(last) ? last + every : now
}

/** Validates a persisted role colour to a strict hex code so it can never break out of a CSS/HTML attribute. */
export function safeColor(value: unknown, fallback = '#4e8cf5'): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value.trim()) ? value.trim() : fallback
}

/**
 * Parses `git status --porcelain` stdout without stripping leading status columns (` M file.ts`),
 * handling renames (`old -> new`) and quoted paths cleanly across Windows and POSIX.
 */
export function parsePorcelainStatus(raw: string): { code: string; path: string }[] {
  if (!raw) return []
  const out: { code: string; path: string }[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue
    const code = line.slice(0, 2).trim()
    let filePath = line.slice(3).trim()
    if (!filePath) continue
    // Rename / copy entries have the form `old -> new`; keep the destination path.
    const arrow = filePath.indexOf(' -> ')
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim()
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1)
    }
    if (filePath) out.push({ code, path: filePath })
  }
  return out
}
