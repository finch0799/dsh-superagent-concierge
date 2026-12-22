/**
 * Local-first structured long-term memory engine backed by Node 22's built-in SQLite + FTS5.
 *
 * Combines three proven open-source agent memory patterns with zero external services:
 *  - Letta (MemGPT) Core Memory: `pinned` memories are always surfaced within a strict prompt budget.
 *  - Mem0 / Graphiti temporal lineage: `supersede()` replaces outdated facts without losing history, and `expiresAt`
 *    retires transient reminders cleanly.
 *  - claude-mem / SQLite FTS5: sub-millisecond BM25 full-text recall over both English tokens and CJK bigrams,
 *    blended with importance, recency decay, and workspace/channel scope boosts.
 */
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { estimateTokens } from './concierge-context.ts'

/** Valid structured memory categories. */
export const MEMORY_CATEGORIES = ['preference', 'fact', 'decision', 'lesson', 'entity'] as const
export type MemoryCategory = typeof MEMORY_CATEGORIES[number]

/** One persisted memory entry. */
export interface MemoryEntry {
  id: string
  workspaceId: string
  channelId: string
  category: MemoryCategory
  title: string
  content: string
  tags: string[]
  pinned: boolean
  importance: number
  source: string
  sourceId: string
  accessCount: number
  lastAccessedAt: string | null
  expiresAt: string | null
  supersededBy: string | null
  createdAt: string
  updatedAt: string
}

/** One recalled memory entry with its blended relevance score. */
export interface MemorySearchHit extends MemoryEntry {
  score: number
}

/** Where a curated personal knowledge base item originated. */
export type SavedItemSourceKind = 'message' | 'ticket' | 'document' | 'manual'

/** A user-curated personal knowledge base item (retained on demand with multi-tags, immune to archive/cleanup). */
export interface SavedItem {
  id: string
  title: string
  summary: string
  content: string
  rawContent: string
  tags: string[]
  sourceKind: SavedItemSourceKind
  sourceRef: string
  workspaceId: string
  workspaceName: string
  allowReference: boolean
  organized: boolean
  organizedAt: string | null
  starred: boolean
  createdAt: string
  updatedAt: string
}

/** Input payload for adding a new curated personal knowledge base item. */
export interface AddSavedItemInput {
  title?: string
  summary?: string
  content: string
  rawContent?: string
  tags?: string[]
  sourceKind?: SavedItemSourceKind
  sourceRef?: string
  workspaceId?: string
  workspaceName?: string
  allowReference?: boolean
  organized?: boolean
  starred?: boolean
}

/** Partial patch for editing a personal knowledge base item. */
export interface UpdateSavedItemInput {
  title?: string
  summary?: string
  content?: string
  tags?: string[]
  allowReference?: boolean
  starred?: boolean
  organized?: boolean
}

/** Query filters for browsing or searching the personal knowledge base. */
export interface SavedItemQuery {
  query?: string
  tags?: string[]
  workspaceId?: string
  starredOnly?: boolean
  unorganizedOnly?: boolean
  referenceableOnly?: boolean
  sourceKind?: SavedItemSourceKind
  limit?: number
}

/** Summary counts and tag histogram for the personal knowledge base. */
export interface SavedItemStats {
  total: number
  starred: number
  organized: number
  unorganized: number
  referenceable: number
  tags: { tag: string; count: number }[]
}

/** Input shape for creating a memory entry. */
export interface MemoryInput {
  workspaceId?: string
  channelId?: string
  category?: MemoryCategory
  title?: string
  content: string
  tags?: string[]
  pinned?: boolean
  importance?: number
  source?: string
  sourceId?: string
  expiresAt?: string | null
}

const CJK_STOP_BIGRAMS = new Set([
  '你好', '麻烦', '帮我', '请问', '一下', '这个', '那个', '可以', '为什', '什么', '怎么',
  '我们', '你们', '他们', '已经', '没有', '就是', '不是', '还是', '或者', '因为', '所以',
  '如果', '但是', '应该', '需要', '进行', '一个', '一些', '目前', '现在', '这里', '那里',
  '这样', '那样', '比较', '非常', '感觉', '觉得', '看看', '帮忙', '能否', '是否', '以及',
  '然后', '关于', '里面', '上面', '下面', '今天', '昨天', '明天',
])

/**
 * Produces an FTS5-friendly token string supporting BOTH English words and CJK bigrams,
 * because SQLite's built-in `unicode61` tokenizer does not segment Chinese sentences into words.
 */
export function buildSearchTokens(text: string): string {
  const clean = String(text ?? '').toLowerCase()
  const out: string[] = []
  // Keep ASCII/alphanumeric identifiers (must contain at least one alphanumeric char so pure punctuation like `---` is dropped).
  for (const m of clean.matchAll(/[a-z0-9_.-]{2,}/g)) {
    if (/[a-z0-9]/.test(m[0])) out.push(m[0])
  }
  // Emit CJK bigrams (plus single chars when run length is 1)
  for (const m of clean.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    if (run.length === 1) {
      out.push(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
    }
  }
  return [...new Set(out)].join(' ')
}

function buildFtsQuery(query: string): string {
  const all = buildSearchTokens(query).split(/\s+/).filter(Boolean)
  if (!all.length) return ''
  // Filter noisy conversational Chinese stopwords first, keeping technical English terms and meaningful bigrams.
  const filtered = all.filter(tok => !CJK_STOP_BIGRAMS.has(tok))
  const pool = filtered.length ? filtered : all
  // Reserve balanced slots for both ASCII identifiers and CJK bigrams so English error logs cannot evict all CJK terms.
  const ascii = pool.filter(tok => /^[a-z0-9_.-]+$/.test(tok)).sort((a, b) => b.length - a.length)
  const cjk = pool.filter(tok => !/^[a-z0-9_.-]+$/.test(tok))
  const pickedAscii = ascii.slice(0, 16)
  const pickedCjk = cjk.slice(0, 16)
  const remain = 32 - pickedAscii.length - pickedCjk.length
  const extra = remain > 0
    ? [...ascii.slice(16), ...cjk.slice(16)].slice(0, remain)
    : []
  const chosen = [...pickedAscii, ...pickedCjk, ...extra]
    .map(tok => `"${tok.replaceAll('"', '""')}"`)
  return chosen.join(' OR ')
}

function normalizeExpiresAt(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  const raw = String(value).trim()
  if (!raw) return null
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) throw new Error(`无效的过期时间格式：${raw}`)
  return new Date(ms).toISOString()
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&')
}

function clampImportance(value: unknown): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return 3
  return Math.min(5, Math.max(1, n))
}

function normalizeCategory(value: unknown): MemoryCategory {
  const s = String(value ?? 'fact').trim().toLowerCase()
  return (MEMORY_CATEGORIES as readonly string[]).includes(s) ? (s as MemoryCategory) : 'fact'
}

const SAVED_SOURCE_KINDS: readonly SavedItemSourceKind[] = ['message', 'ticket', 'document', 'manual']

function normalizeSourceKind(value: unknown): SavedItemSourceKind {
  const s = String(value ?? 'manual').trim().toLowerCase()
  return (SAVED_SOURCE_KINDS as readonly string[]).includes(s) ? (s as SavedItemSourceKind) : 'manual'
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const clean = String(item ?? '').trim().replace(/^#+/, '').slice(0, 24)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 12) break
  }
  return out
}

interface SavedItemRow {
  id: string
  title: string
  summary: string
  content: string
  raw_content: string
  tags_json: string
  source_kind: string
  source_ref: string
  workspace_id: string
  workspace_name: string
  allow_reference: number
  organized: number
  organized_at: string | null
  starred: number
  created_at: string
  updated_at: string
}

function rowToSavedItem(row: SavedItemRow): SavedItem {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags_json)
    if (Array.isArray(parsed)) tags = normalizeTags(parsed)
  } catch { /* ignore */ }
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    content: row.content,
    rawContent: row.raw_content,
    tags,
    sourceKind: normalizeSourceKind(row.source_kind),
    sourceRef: row.source_ref,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    allowReference: row.allow_reference === 1,
    organized: row.organized === 1,
    organizedAt: row.organized_at,
    starred: row.starred === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

interface MemoryRow {
  id: string
  workspace_id: string
  channel_id: string
  category: string
  title: string
  content: string
  tags: string
  pinned: number
  importance: number
  source: string
  source_id: string
  access_count: number
  last_accessed_at: string | null
  expires_at: string | null
  superseded_by: string | null
  created_at: string
  updated_at: string
}

function rowToEntry(row: MemoryRow): MemoryEntry {
  let tags: string[] = []
  try {
    const parsed = JSON.parse(row.tags)
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string')
  } catch { /* ignore */ }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    category: normalizeCategory(row.category),
    title: row.title,
    content: row.content,
    tags,
    pinned: row.pinned === 1,
    importance: row.importance,
    source: row.source,
    sourceId: row.source_id,
    accessCount: row.access_count,
    lastAccessedAt: row.last_accessed_at,
    expiresAt: row.expires_at,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * SQLite + FTS5 structured memory store for Concierge workspaces, channels, and prompt-time auto-recall.
 */
export class ConciergeMemory {
  private readonly db: DatabaseSync
  private readonly dbPath: string
  private closed = false
  private txDepth = 0

  constructor(dbPath: string) {
    this.dbPath = dbPath
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    try { chmodSync(dbPath, 0o600) } catch { /* best-effort on Windows */ }
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT '',
        channel_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'fact',
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        importance INTEGER NOT NULL DEFAULT 3,
        source TEXT NOT NULL DEFAULT 'manual',
        source_id TEXT NOT NULL DEFAULT '',
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT,
        expires_at TEXT,
        superseded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_active ON memories (superseded_by, pinned, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memories_source ON memories (source, source_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_ledger_unique ON memories (source, source_id) WHERE source = 'ledger' AND source_id <> '';
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        tokens
      );
      CREATE TABLE IF NOT EXISTS saved_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        raw_content TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_kind TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT NOT NULL DEFAULT '',
        workspace_id TEXT NOT NULL DEFAULT '',
        workspace_name TEXT NOT NULL DEFAULT '',
        allow_reference INTEGER NOT NULL DEFAULT 1,
        organized INTEGER NOT NULL DEFAULT 0,
        organized_at TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_saved_items_updated ON saved_items (starred, updated_at);
      CREATE INDEX IF NOT EXISTS idx_saved_items_ws ON saved_items (workspace_id, updated_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS saved_items_fts USING fts5(
        item_id UNINDEXED,
        tokens
      );
      PRAGMA user_version = 2;
    `)
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('ConciergeMemory is closed')
  }

  /** Runs a batch of memory/KB mutations inside a single atomic SQLite transaction (re-entrant via SAVEPOINT). */
  transaction<T>(fn: () => T): T {
    return this.tx(fn)
  }

  private tx<T>(fn: () => T): T {
    this.ensureOpen()
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`
      this.db.exec(`SAVEPOINT ${sp}`)
      this.txDepth++
      try {
        const result = fn()
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        return result
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
          this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        } catch { /* ignore */ }
        throw err
      } finally {
        this.txDepth--
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    } finally {
      this.txDepth = 0
    }
  }

  private indexEntry(id: string, title: string, content: string, tags: string[], category: string): void {
    const tokens = buildSearchTokens([title, content, tags.join(' '), category].join(' '))
    this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
    if (tokens) this.db.prepare('INSERT INTO memories_fts (memory_id, tokens) VALUES (?, ?)').run(id, tokens)
  }

  private insertEntry(input: MemoryInput): MemoryEntry {
    const content = String(input.content ?? '').trim().slice(0, 2000)
    if (!content) throw new Error('记忆内容不能为空')
    const id = `mem-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
    const now = new Date().toISOString()
    const category = normalizeCategory(input.category)
    const title = String(input.title ?? '').trim().slice(0, 120) || content.split(/\r?\n/)[0]!.slice(0, 48)
    const tags = Array.isArray(input.tags)
      ? [...new Set(input.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 10)
      : []
    const pinned = input.pinned ? 1 : 0
    const importance = clampImportance(input.importance ?? 3)
    const workspaceId = String(input.workspaceId ?? '').trim()
    const channelId = String(input.channelId ?? '').trim()
    const source = String(input.source ?? 'manual').trim() || 'manual'
    const sourceId = String(input.sourceId ?? '').trim()
    const expiresAt = normalizeExpiresAt(input.expiresAt)

    this.db.prepare(`
      INSERT INTO memories (
        id, workspace_id, channel_id, category, title, content, tags,
        pinned, importance, source, source_id, access_count,
        last_accessed_at, expires_at, superseded_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, ?, ?)
    `).run(id, workspaceId, channelId, category, title, content, JSON.stringify(tags),
      pinned, importance, source, sourceId, expiresAt, now, now)
    this.indexEntry(id, title, content, tags, category)
    return this.get(id)!
  }

  /** Adds a new memory entry and indexes it in FTS5 atomically. */
  add(input: MemoryInput): MemoryEntry {
    return this.tx(() => this.insertEntry(input))
  }

  /** Retrieves a single memory entry by ID. */
  get(id: string): MemoryEntry | undefined {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
    return row ? rowToEntry(row) : undefined
  }

  /** Updates fields on an existing memory entry and refreshes its FTS5 index atomically. */
  update(id: string, patch: Partial<MemoryInput>): MemoryEntry {
    return this.tx(() => {
      const existing = this.get(id)
      if (!existing) throw new Error('记忆条目不存在')
      const content = patch.content !== undefined ? String(patch.content).trim().slice(0, 2000) : existing.content
      if (!content) throw new Error('记忆内容不能为空')
      const title = patch.title !== undefined ? String(patch.title).trim().slice(0, 120) : existing.title
      const category = patch.category !== undefined ? normalizeCategory(patch.category) : existing.category
      const tags = patch.tags !== undefined
        ? [...new Set(patch.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 10)
        : existing.tags
      const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing.pinned ? 1 : 0)
      const importance = patch.importance !== undefined ? clampImportance(patch.importance) : existing.importance
      const workspaceId = patch.workspaceId !== undefined ? String(patch.workspaceId).trim() : existing.workspaceId
      const channelId = patch.channelId !== undefined ? String(patch.channelId).trim() : existing.channelId
      const expiresAt = patch.expiresAt !== undefined ? normalizeExpiresAt(patch.expiresAt) : existing.expiresAt
      const now = new Date().toISOString()

      this.db.prepare(`
        UPDATE memories
        SET workspace_id = ?, channel_id = ?, category = ?, title = ?, content = ?, tags = ?,
            pinned = ?, importance = ?, expires_at = ?, updated_at = ?
        WHERE id = ?
      `).run(workspaceId, channelId, category, title, content, JSON.stringify(tags), pinned, importance, expiresAt, now, id)
      // Never re-index an already-superseded entry into active FTS5 search.
      if (existing.supersededBy === null) {
        this.indexEntry(id, title, content, tags, category)
      }
      return this.get(id)!
    })
  }

  /**
   * Mem0/Graphiti-style supersede: creates a fresh replacement memory and marks the old one as superseded atomically,
   * preserving audit history while retiring the stale fact from active recall.
   */
  supersede(oldId: string, replacement: MemoryInput): MemoryEntry {
    return this.tx(() => {
      const old = this.get(oldId)
      if (!old) throw new Error('要替换的旧记忆不存在')
      if (old.supersededBy !== null) throw new Error('该记忆已被更新版本取代，不能再次替换')
      const created = this.insertEntry({
        workspaceId: replacement.workspaceId ?? old.workspaceId,
        channelId: replacement.channelId ?? old.channelId,
        category: replacement.category ?? old.category,
        title: replacement.title ?? old.title,
        content: replacement.content,
        tags: replacement.tags ?? old.tags,
        pinned: replacement.pinned ?? old.pinned,
        importance: replacement.importance ?? old.importance,
        source: replacement.source ?? 'supersede',
        sourceId: old.id,
        expiresAt: replacement.expiresAt ?? null,
      })
      this.db.prepare('UPDATE memories SET superseded_by = ?, pinned = 0, updated_at = ? WHERE id = ?')
        .run(created.id, new Date().toISOString(), oldId)
      // Remove retired entry from FTS5 so stale versions do not bloat index or skew BM25 IDF.
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(oldId)
      return created
    })
  }

  /** Toggles Core Memory pinned state (Letta pattern). */
  setPinned(id: string, pinned: boolean): MemoryEntry {
    return this.update(id, { pinned })
  }

  /** Permanently deletes a memory entry and its FTS5 index row atomically. */
  remove(id: string): boolean {
    return this.tx(() => {
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
      const changes = Number(this.db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes)
      return changes > 0
    })
  }

  /** Removes all non-pinned entries scoped to a specific channel (used by `clear-channel`). */
  removeByChannel(channelId: string): number {
    const ch = String(channelId ?? '').trim()
    if (!ch) return 0
    return this.tx(() => {
      const ids = (this.db.prepare('SELECT id FROM memories WHERE channel_id = ? AND pinned = 0').all(ch) as { id: string }[]).map(r => r.id)
      if (!ids.length) return 0
      const delFts = this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?')
      const delMem = this.db.prepare('DELETE FROM memories WHERE id = ?')
      for (const id of ids) { delFts.run(id); delMem.run(id) }
      return ids.length
    })
  }

  /** Lists active (or all) memories filtered by category, workspace, or pinned flag. */
  list(opts: { category?: string; workspaceId?: string; pinnedOnly?: boolean; includeSuperseded?: boolean; limit?: number } = {}): MemoryEntry[] {
    this.ensureOpen()
    const clauses: string[] = []
    const params: (string | number)[] = []
    const now = new Date().toISOString()
    if (!opts.includeSuperseded) {
      clauses.push('superseded_by IS NULL')
      clauses.push('(expires_at IS NULL OR expires_at > ?)')
      params.push(now)
    }
    if (opts.category && opts.category !== 'all') {
      clauses.push('category = ?')
      params.push(opts.category)
    }
    if (opts.workspaceId) {
      clauses.push("(workspace_id = '' OR workspace_id = ?)")
      params.push(opts.workspaceId)
    }
    if (opts.pinnedOnly) clauses.push('pinned = 1')
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(2000, Math.max(1, opts.limit ?? 100))
    params.push(limit)
    const rows = this.db.prepare(`
      SELECT * FROM memories ${where}
      ORDER BY pinned DESC, importance DESC, updated_at DESC
      LIMIT ?
    `).all(...params) as unknown as MemoryRow[]
    return rows.map(rowToEntry)
  }

  /**
   * Hybrid FTS5 BM25 + importance + recency + scope recall.
   * Pushes workspace/category/pinned filters into SQL WHERE clauses so busy workspaces never starve others.
   */
  search(query: string, opts: {
    workspaceId?: string
    channelId?: string
    category?: string
    pinnedOnly?: boolean
    includeSuperseded?: boolean
    minBm25Score?: number
    limit?: number
    touch?: boolean
  } = {}): MemorySearchHit[] {
    this.ensureOpen()
    const q = String(query ?? '').trim()
    const limit = Math.min(50, Math.max(1, opts.limit ?? 10))
    if (!q) {
      return this.list({
        workspaceId: opts.workspaceId,
        category: opts.category,
        pinnedOnly: opts.pinnedOnly,
        includeSuperseded: opts.includeSuperseded,
        limit,
      }).map(e => ({ ...e, score: e.importance }))
    }

    const ftsQuery = buildFtsQuery(q)
    const nowIso = new Date().toISOString()
    const nowMs = Date.now()
    const candidates = new Map<string, { row: MemoryRow; bm25Score: number }>()

    const buildFilterSql = (alias: string): { sql: string; params: (string | number)[] } => {
      const clauses: string[] = []
      const params: (string | number)[] = []
      if (!opts.includeSuperseded) {
        clauses.push(`${alias}superseded_by IS NULL`)
        clauses.push(`(${alias}expires_at IS NULL OR ${alias}expires_at > ?)`)
        params.push(nowIso)
      }
      if (opts.category && opts.category !== 'all') {
        clauses.push(`${alias}category = ?`)
        params.push(opts.category)
      }
      if (opts.workspaceId) {
        clauses.push(`(${alias}workspace_id = '' OR ${alias}workspace_id = ?)`)
        params.push(opts.workspaceId)
      }
      if (opts.pinnedOnly) clauses.push(`${alias}pinned = 1`)
      return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', params }
    }

    if (ftsQuery) {
      try {
        const filt = buildFilterSql('m.')
        const rows = this.db.prepare(`
          SELECT m.*, bm25(memories_fts) AS bm25_rank
          FROM memories_fts
          JOIN memories m ON m.id = memories_fts.memory_id
          WHERE memories_fts MATCH ?${filt.sql}
          ORDER BY bm25_rank ASC
          LIMIT 60
        `).all(ftsQuery, ...filt.params) as unknown as (MemoryRow & { bm25_rank: number })[]
        for (const r of rows) {
          // SQLite bm25() is negative (more negative = stronger match). Convert to positive [0..10].
          const bm25Score = Math.min(10, Math.max(0.2, -Number(r.bm25_rank || -0.5)))
          candidates.set(r.id, { row: r, bm25Score })
        }
      } catch { /* fall through to LIKE */ }
    }

    // Substring fallback: also upgrades FTS5 hits whose BM25 IDF clamped to 0.2 on small corpora (N <= 2 or high-df terms)
    // so exact substring matches are never silently dropped by `recallForPrompt`'s `minBm25Score: 0.35`.
    {
      const like = `%${escapeLike(q)}%`
      const filt = buildFilterSql('')
      const rows = this.db.prepare(`
        SELECT * FROM memories
        WHERE (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')${filt.sql}
        ORDER BY pinned DESC, importance DESC, updated_at DESC
        LIMIT 40
      `).all(like, like, like, ...filt.params) as unknown as MemoryRow[]
      for (const r of rows) {
        const prev = candidates.get(r.id)
        if (!prev) candidates.set(r.id, { row: r, bm25Score: 1.0 })
        else if (prev.bm25Score < 1.0) prev.bm25Score = 1.0
      }
    }

    const minBm25 = opts.minBm25Score ?? 0
    const hits: MemorySearchHit[] = []
    for (const { row, bm25Score } of candidates.values()) {
      if (bm25Score < minBm25) continue
      const entry = rowToEntry(row)
      const ageDays = Math.max(0, (nowMs - Date.parse(entry.updatedAt)) / 86_400_000)
      const recencyBoost = 1.5 / (1 + ageDays / 30)
      const importanceBoost = entry.importance * 0.35
      const pinBoost = entry.pinned ? 0.3 : 0
      const scopeBoost = (opts.channelId && entry.channelId === opts.channelId ? 0.8 : 0)
        + (opts.workspaceId && entry.workspaceId === opts.workspaceId ? 0.5 : 0)
      const score = Number((bm25Score * 1.6 + recencyBoost + importanceBoost + pinBoost + scopeBoost).toFixed(3))
      hits.push({ ...entry, score })
    }

    hits.sort((a, b) => b.score - a.score)
    const top = hits.slice(0, limit)

    if (opts.touch && top.length) {
      const stmt = this.db.prepare('UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?')
      for (const item of top) stmt.run(nowIso, item.id)
    }
    return top
  }

  /**
   * Prompt-time recall (Letta Core + Mem0 Auto-Recall): gathers pinned core memories plus top query-relevant
   * memories within a hard character budget so prompt injection stays crisp and noise-free.
   * Returns only the entries that actually fit inside `maxChars`, and skips access-count mutation when `dryRun` is set.
   */
  recallForPrompt(query: string, opts: {
    workspaceId?: string
    channelId?: string
    maxChars?: number
    dryRun?: boolean
  } = {}): {
    core: MemoryEntry[]
    recalled: MemorySearchHit[]
    block: string
    chars: number
  } {
    this.ensureOpen()
    const maxChars = Math.min(3000, Math.max(200, opts.maxChars ?? 1000))
    const coreCandidates = this.list({ workspaceId: opts.workspaceId, pinnedOnly: true, limit: 6 })
    const coreIds = new Set(coreCandidates.map(m => m.id))
    const recallCandidates = query.trim()
      ? this.search(query, {
        workspaceId: opts.workspaceId,
        channelId: opts.channelId,
        limit: 8,
        minBm25Score: 0.35,
        touch: false,
      })
        .filter(m => !coreIds.has(m.id))
        .slice(0, 4)
      : []

    const lines: string[] = []
    const usedCore: MemoryEntry[] = []
    const usedRecalled: MemorySearchHit[] = []
    let used = 0
    const pushItem = (tag: string, m: MemoryEntry): boolean => {
      const line = `- [${tag}/${m.category}] ${m.title}: ${m.content.replace(/\s+/g, ' ').slice(0, 180)}`
      if (used + line.length + 1 > maxChars) return false
      lines.push(line)
      used += line.length + 1
      return true
    }
    for (const m of coreCandidates) {
      if (!pushItem('核心', m)) break
      usedCore.push(m)
    }
    for (const m of recallCandidates) {
      if (!pushItem('召回', m)) break
      usedRecalled.push(m)
    }

    if (!opts.dryRun && (usedCore.length || usedRecalled.length)) {
      const nowIso = new Date().toISOString()
      const stmt = this.db.prepare('UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?')
      for (const m of [...usedCore, ...usedRecalled]) stmt.run(nowIso, m.id)
    }

    const block = lines.length
      ? `<recalled-memory note="系统自动召回的核心约定与历史长期记忆，请结合当前任务参考">\n${lines.join('\n')}\n</recalled-memory>`
      : ''
    return { core: usedCore, recalled: usedRecalled, block, chars: block.length }
  }

  /** Distills completed Work Ledger entries into searchable FTS5 memories (idempotent by ticketId, scoped to workspaceId). */
  ingestLedger(entries: readonly {
    ticketId: string
    title: string
    workspace: string
    workspaceId?: string
    outcome: string
    summary: string
    endedAt: string
  }[]): number {
    return this.tx(() => {
      const existing = new Set(
        (this.db.prepare("SELECT source_id FROM memories WHERE source = 'ledger'").all() as { source_id: string }[])
          .map(r => r.source_id),
      )
      let added = 0
      for (const item of entries) {
        if (!item.ticketId || existing.has(item.ticketId)) continue
        const summary = String(item.summary || '').trim()
        if (!summary) continue
        this.insertEntry({
          workspaceId: item.workspaceId ?? '',
          category: item.outcome === 'completed' ? 'decision' : 'lesson',
          title: item.title.slice(0, 80),
          content: `[${item.workspace} · ${item.outcome}] ${summary}`,
          tags: [item.workspace, item.outcome].filter(Boolean),
          importance: item.outcome === 'completed' ? 3 : 4,
          source: 'ledger',
          sourceId: item.ticketId,
        })
        existing.add(item.ticketId)
        added++
      }
      return added
    })
  }

  /** Summary counts for the Memory Center dashboard and Context Budget visualizer (optionally scoped to workspaceId). */
  stats(workspaceId?: string): {
    total: number
    pinned: number
    superseded: number
    coreChars: number
    coreTokens: number
    totalPinnedTokens: number
    byCategory: Record<string, number>
  } {
    this.ensureOpen()
    const nowIso = new Date().toISOString()
    const wsClause = workspaceId ? " AND (workspace_id = '' OR workspace_id = ?)" : ''
    const wsParams = workspaceId ? [workspaceId] : []
    const rows = this.db.prepare(`
      SELECT category, pinned, title, content
      FROM memories
      WHERE superseded_by IS NULL AND (expires_at IS NULL OR expires_at > ?)${wsClause}
    `).all(nowIso, ...wsParams) as { category: string; pinned: number; title: string; content: string }[]
    const supRow = this.db.prepare(`
      SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NOT NULL${wsClause}
    `).get(...wsParams) as { n: number } | undefined
    const byCategory: Record<string, number> = {}
    let pinned = 0
    let totalPinnedTokens = 0
    for (const r of rows) {
      byCategory[r.category] = (byCategory[r.category] ?? 0) + 1
      if (r.pinned === 1) {
        pinned++
        totalPinnedTokens += estimateTokens(`${r.title || ''}: ${r.content || ''}`)
      }
    }
    // Report effective prompt-injected core memory size (matching `recallForPrompt`'s 1000-char cap) alongside total stored pinned tokens.
    const effective = this.recallForPrompt('', { workspaceId, maxChars: 1000, dryRun: true })
    return {
      total: rows.length,
      pinned,
      superseded: Number(supRow?.n || 0),
      coreChars: effective.chars,
      coreTokens: estimateTokens(effective.block),
      totalPinnedTokens,
      byCategory,
    }
  }

  private indexSavedItem(id: string, title: string, summary: string, content: string, tags: string[]): void {
    const tokens = buildSearchTokens([title, summary, content.slice(0, 16_000), tags.join(' ')].join(' '))
    this.db.prepare('DELETE FROM saved_items_fts WHERE item_id = ?').run(id)
    if (tokens) this.db.prepare('INSERT INTO saved_items_fts (item_id, tokens) VALUES (?, ?)').run(id, tokens)
  }

  /** Saves a curated result or snapshot into the personal knowledge base (immune to archive/cleanup). */
  addSavedItem(input: AddSavedItemInput): SavedItem {
    return this.tx(() => {
      const content = String(input.content ?? '').trim()
      const summary = String(input.summary ?? '').trim()
      if (!content && !summary) throw new Error('留存内容和摘要不能同时为空')
      const nowIso = new Date().toISOString()
      const id = `kb-${randomUUID().slice(0, 12)}`
      const firstLine = (summary || content).split(/\r?\n/).find(l => l.trim())?.replace(/^#+\s*/, '').trim() ?? ''
      const title = String(input.title ?? '').trim() || firstLine.slice(0, 60) || '未命名笔记'
      const tags = normalizeTags(input.tags)
      const sourceKind = normalizeSourceKind(input.sourceKind)
      const sourceRef = String(input.sourceRef ?? '').trim().slice(0, 240)
      const workspaceId = String(input.workspaceId ?? '').trim()
      const workspaceName = String(input.workspaceName ?? '').trim().slice(0, 80)
      const allowReference = input.allowReference === false ? 0 : 1
      const organized = input.organized ? 1 : 0
      const organizedAt = organized ? nowIso : null
      const starred = input.starred ? 1 : 0
      const rawContent = String(input.rawContent ?? '').trim()
      this.db.prepare(`
        INSERT INTO saved_items (
          id, title, summary, content, raw_content, tags_json, source_kind, source_ref,
          workspace_id, workspace_name, allow_reference, organized, organized_at, starred,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, title, summary, content, rawContent, JSON.stringify(tags), sourceKind, sourceRef,
        workspaceId, workspaceName, allowReference, organized, organizedAt, starred,
        nowIso, nowIso,
      )
      this.indexSavedItem(id, title, summary, content, tags)
      return this.getSavedItem(id)!
    })
  }

  /** Reads a single personal knowledge base item by id. */
  getSavedItem(id: string): SavedItem | undefined {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM saved_items WHERE id = ?').get(id) as SavedItemRow | undefined
    return row ? rowToSavedItem(row) : undefined
  }

  /** Fetches specific knowledge base items by ids (preserving order), optionally filtering to referenceable entries only. */
  getSavedItemsByIds(ids: readonly string[], opts: { referenceableOnly?: boolean } = {}): SavedItem[] {
    this.ensureOpen()
    const out: SavedItem[] = []
    const seen = new Set<string>()
    for (const rawId of ids) {
      const id = String(rawId ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const item = this.getSavedItem(id)
      if (!item) continue
      if (opts.referenceableOnly && !item.allowReference) continue
      out.push(item)
    }
    return out
  }

  /** Updates fields of a personal knowledge base item and re-indexes FTS5. */
  updateSavedItem(id: string, patch: UpdateSavedItemInput): SavedItem | undefined {
    return this.tx(() => {
      const cur = this.getSavedItem(id)
      if (!cur) return undefined
      const title = patch.title !== undefined ? String(patch.title).trim() || cur.title : cur.title
      const summary = patch.summary !== undefined ? String(patch.summary).trim() : cur.summary
      const content = patch.content !== undefined ? String(patch.content).trim() : cur.content
      if (!content && !summary) throw new Error('留存内容和摘要不能同时为空')
      const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : cur.tags
      const allowReference = patch.allowReference !== undefined ? (patch.allowReference ? 1 : 0) : (cur.allowReference ? 1 : 0)
      const starred = patch.starred !== undefined ? (patch.starred ? 1 : 0) : (cur.starred ? 1 : 0)
      const organized = patch.organized !== undefined ? (patch.organized ? 1 : 0) : (cur.organized ? 1 : 0)
      const organizedAt = patch.organized === true ? new Date().toISOString() : (patch.organized === false ? null : cur.organizedAt)
      const nowIso = new Date().toISOString()
      this.db.prepare(`
        UPDATE saved_items
        SET title = ?, summary = ?, content = ?, tags_json = ?, allow_reference = ?,
            starred = ?, organized = ?, organized_at = ?, updated_at = ?
        WHERE id = ?
      `).run(title, summary, content, JSON.stringify(tags), allowReference, starred, organized, organizedAt, nowIso, id)
      this.indexSavedItem(id, title, summary, content, tags)
      return this.getSavedItem(id)
    })
  }

  /** Applies AI-organized structured content while preserving the original unedited text in `rawContent`. */
  applyOrganizedItem(
    id: string,
    organized: { title?: string; summary: string; content: string; tags?: string[] },
  ): SavedItem | undefined {
    return this.tx(() => {
      const cur = this.getSavedItem(id)
      if (!cur) return undefined
      const rawContent = cur.rawContent || cur.content
      const title = String(organized.title ?? '').trim() || cur.title
      const summary = String(organized.summary ?? '').trim() || cur.summary
      const content = String(organized.content ?? '').trim() || cur.content
      const mergedTags = organized.tags ? normalizeTags([...cur.tags, ...organized.tags]) : cur.tags
      const nowIso = new Date().toISOString()
      this.db.prepare(`
        UPDATE saved_items
        SET title = ?, summary = ?, content = ?, raw_content = ?, tags_json = ?,
            organized = 1, organized_at = ?, updated_at = ?
        WHERE id = ?
      `).run(title, summary, content, rawContent, JSON.stringify(mergedTags), nowIso, nowIso, id)
      this.indexSavedItem(id, title, summary, content, mergedTags)
      return this.getSavedItem(id)
    })
  }

  /** Restores the original unedited `rawContent` back into `content` when available. */
  restoreSavedItemRaw(id: string): SavedItem | undefined {
    return this.tx(() => {
      const cur = this.getSavedItem(id)
      if (!cur || !cur.rawContent) return cur
      const nowIso = new Date().toISOString()
      this.db.prepare(`
        UPDATE saved_items
        SET content = ?, raw_content = '', organized = 0, organized_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(cur.rawContent, nowIso, id)
      this.indexSavedItem(id, cur.title, cur.summary, cur.rawContent, cur.tags)
      return this.getSavedItem(id)
    })
  }

  /** Permanently deletes one personal knowledge base item. */
  removeSavedItem(id: string): boolean {
    return this.tx(() => {
      this.db.prepare('DELETE FROM saved_items_fts WHERE item_id = ?').run(id)
      const res = this.db.prepare('DELETE FROM saved_items WHERE id = ?').run(id)
      return Number(res.changes) > 0
    })
  }

  /** Browses or searches the personal knowledge base with multi-tag AND filtering and CJK+English full-text search. */
  listSavedItems(opts: SavedItemQuery = {}): SavedItem[] {
    this.ensureOpen()
    const limit = Math.min(2000, Math.max(1, opts.limit ?? 80))
    const filterTags = normalizeTags(opts.tags).map(t => t.toLowerCase())
    const q = String(opts.query ?? '').trim()

    const matchesMeta = (item: SavedItem): boolean => {
      if (opts.workspaceId && item.workspaceId && item.workspaceId !== opts.workspaceId) return false
      if (opts.starredOnly && !item.starred) return false
      if (opts.unorganizedOnly && item.organized) return false
      if (opts.referenceableOnly && !item.allowReference) return false
      if (opts.sourceKind && item.sourceKind !== opts.sourceKind) return false
      if (filterTags.length) {
        const have = new Set(item.tags.map(t => t.toLowerCase()))
        for (const t of filterTags) if (!have.has(t)) return false
      }
      return true
    }

    if (!q) {
      const sqlLimit = Math.max(500, limit)
      const rows = this.db.prepare(`
        SELECT * FROM saved_items
        ORDER BY starred DESC, updated_at DESC
        LIMIT ?
      `).all(sqlLimit) as unknown as SavedItemRow[]
      return rows.map(rowToSavedItem).filter(matchesMeta).slice(0, limit)
    }

    const byId = new Map<string, { item: SavedItem; rank: number }>()
    const ftsQuery = buildFtsQuery(q)
    if (ftsQuery) {
      try {
        const ftsRows = this.db.prepare(`
          SELECT s.*, bm25(saved_items_fts) AS bm25_rank
          FROM saved_items_fts f
          JOIN saved_items s ON s.id = f.item_id
          WHERE saved_items_fts MATCH ?
          ORDER BY bm25_rank ASC
          LIMIT 200
        `).all(ftsQuery) as unknown as (SavedItemRow & { bm25_rank: number })[]
        for (const r of ftsRows) {
          const item = rowToSavedItem(r)
          if (!matchesMeta(item)) continue
          byId.set(item.id, { item, rank: Number.isFinite(r.bm25_rank) ? r.bm25_rank : 0 })
        }
      } catch { /* fallback to LIKE */ }
    }

    const likePattern = `%${escapeLike(q)}%`
    const likeRows = this.db.prepare(`
      SELECT * FROM saved_items
      WHERE title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\'
      ORDER BY starred DESC, updated_at DESC
      LIMIT 200
    `).all(likePattern, likePattern, likePattern, likePattern) as unknown as SavedItemRow[]
    for (const r of likeRows) {
      const item = rowToSavedItem(r)
      if (!matchesMeta(item)) continue
      if (!byId.has(item.id)) byId.set(item.id, { item, rank: 10 })
    }

    return [...byId.values()]
      .sort((a, b) => (a.rank - b.rank) || ((b.item.starred ? 1 : 0) - (a.item.starred ? 1 : 0)) || b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, limit)
      .map(x => x.item)
  }

  /** Summary stats and tag counts for the personal knowledge base (optionally scoped to workspaceId). */
  savedItemStats(workspaceId?: string): SavedItemStats {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT workspace_id, tags_json, starred, organized, allow_reference FROM saved_items')
      .all() as { workspace_id: string; tags_json: string; starred: number; organized: number; allow_reference: number }[]
    let total = 0, starred = 0, organized = 0, unorganized = 0, referenceable = 0
    const tagCounts = new Map<string, { label: string; count: number }>()
    for (const r of rows) {
      if (workspaceId && r.workspace_id && r.workspace_id !== workspaceId) continue
      total++
      if (r.starred === 1) starred++
      if (r.organized === 1) organized++
      else unorganized++
      if (r.allow_reference === 1) referenceable++
      let tags: string[] = []
      try {
        const parsed = JSON.parse(r.tags_json)
        if (Array.isArray(parsed)) tags = normalizeTags(parsed)
      } catch { /* ignore */ }
      for (const t of tags) {
        const k = t.toLowerCase()
        const cur = tagCounts.get(k)
        if (cur) cur.count++
        else tagCounts.set(k, { label: t, count: 1 })
      }
    }
    const tags = [...tagCounts.values()]
      .sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label))
      .map(x => ({ tag: x.label, count: x.count }))
    return { total, starred, organized, unorganized, referenceable, tags }
  }

  /** Creates a consistent standalone SQLite snapshot at `destPath` via `VACUUM INTO` (with checkpoint + copy fallback). */
  backupTo(destPath: string): void {
    this.ensureOpen()
    mkdirSync(dirname(destPath), { recursive: true })
    if (existsSync(destPath)) rmSync(destPath, { force: true })
    try {
      const escaped = destPath.replaceAll("'", "''")
      this.db.exec(`VACUUM INTO '${escaped}'`)
    } catch {
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);') } catch { /* best-effort */ }
      if (existsSync(this.dbPath)) copyFileSync(this.dbPath, destPath)
    }
  }

  /** Closes the underlying SQLite connection cleanly on plugin teardown. */
  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } catch { /* ignore */ }
  }
}
