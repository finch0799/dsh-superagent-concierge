/**
 * Context Engineering toolset for Concierge:
 *  - Repomix-style workspace packer (directory tree + structural outline compression)
 *  - Secretlint-style secret scrubber (never leaks API keys/tokens into prompts)
 *  - Safe `@file` context attachment loader with path-traversal protection
 *  - CJK-aware token budget estimator
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'lib', 'target',
  'coverage', '.next', '.nuxt', '.vite', '.dsh', '.artifacts', '__pycache__', '.venv', 'venv',
])
const SKIP_FILES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'poetry.lock',
])
const TEXT_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.yml', '.yaml',
  '.md', '.txt', '.html', '.css', '.scss', '.less', '.py', '.rs', '.go', '.java',
  '.c', '.cpp', '.h', '.hpp', '.sh', '.ps1', '.bat', '.cmd', '.sql', '.toml',
  '.xml', '.vue', '.svelte', '.prisma', '.graphql', '.gql', '.proto', '.ini',
  '.conf', '.cfg', '.rb', '.php', '.swift', '.kt', '.kts', '.csv', '.svg',
])
const PRIORITY_DIRS = new Set(['src', 'app', 'packages', 'lib', 'server', 'client', 'desktop', 'scripts'])

const SECRET_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/g, replacement: '[REDACTED_GITHUB_PAT]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { pattern: /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /(\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|AUTH_TOKEN)\s*[=:]\s*['"]?)([^\s'"\r\n]{8,})(['"]?)/gi, replacement: '$1[REDACTED]$3' },
  { pattern: /(Bearer\s+)[A-Za-z0-9._-]{20,}/gi, replacement: '$1[REDACTED_BEARER]' },
]

/** CJK-aware token count estimate (~1.5 chars per token for CJK, ~4 chars per token for ASCII). */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) cjk++
  }
  const rest = text.length - cjk
  return Math.ceil(cjk / 1.5 + rest / 4)
}

/** Scrubs API keys, tokens, and private key blocks before workspace content reaches a model. */
export function scrubSecrets(text: string): { text: string; redactedCount: number } {
  let out = text
  let redactedCount = 0
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      redactedCount++
      const fullMatch = String(args[0])
      // Support capture-group replacements like `$1[REDACTED]$3`.
      return replacement.replace(/\$(\d)/g, (_, idx) => String(args[Number(idx)] ?? ''))
        || fullMatch
    })
  }
  return { text: out, redactedCount }
}

/** Lightweight `.gitignore` pattern loader (handles directory names and simple glob suffixes). */
function loadIgnoreMatcher(workspaceDir: string): (rel: string, name: string) => boolean {
  const ignoreFile = join(workspaceDir, '.gitignore')
  const names = new Set<string>()
  const suffixes: string[] = []
  if (existsSync(ignoreFile)) {
    try {
      for (const raw of readFileSync(ignoreFile, 'utf8').split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#') || line.startsWith('!')) continue
        const clean = line.replace(/^\/+/, '').replace(/\/+$/, '')
        if (!clean) continue
        if (clean.startsWith('*.')) suffixes.push(clean.slice(1))
        else if (!clean.includes('*')) names.add(clean)
      }
    } catch { /* ignore */ }
  }
  return (rel, name) => names.has(name) || names.has(rel) || suffixes.some(s => name.endsWith(s))
}

/** Metadata for one selectable workspace context file. */
export interface ContextFileEntry {
  rel: string
  size: number
  estimatedTokens: number
  ext: string
}

/** Lists readable text/code files inside a workspace, prioritizing source directories and supporting deep query search. */
export function listContextFiles(workspaceDir: string, query = '', limit = 160): ContextFileEntry[] {
  const root = resolve(workspaceDir)
  if (!existsSync(root)) return []
  const ignored = loadIgnoreMatcher(root)
  const q = query.trim().toLowerCase()
  const out: ContextFileEntry[] = []
  let scanned = 0
  const maxScan = q ? 2000 : Math.max(limit * 2, 400)

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= limit || scanned >= maxScan) return
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[]
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as typeof entries
    } catch { return }
    // Sort source directories first at root so medium/large repos surface `src/` before `docs/` or `examples/`.
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      if (depth === 0 && a.isDirectory() && b.isDirectory()) {
        const pa = PRIORITY_DIRS.has(a.name) ? 0 : 1
        const pb = PRIORITY_DIRS.has(b.name) ? 0 : 1
        if (pa !== pb) return pa - pb
      }
      return a.name.localeCompare(b.name)
    })
    for (const entry of entries) {
      if (out.length >= limit || scanned >= maxScan) break
      if (entry.name.startsWith('.env') && entry.name !== '.env.example') continue
      const full = join(dir, entry.name)
      const rel = relative(root, full).split(sep).join('/')
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || ignored(rel, entry.name)) continue
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (SKIP_FILES.has(entry.name) || ignored(rel, entry.name)) continue
      const ext = extname(entry.name).toLowerCase()
      if (!TEXT_EXTS.has(ext) && entry.name !== 'Dockerfile' && entry.name !== 'Makefile' && entry.name !== '.gitignore') continue
      scanned++
      if (q && !rel.toLowerCase().includes(q)) continue
      try {
        const st = statSync(full)
        if (st.size > 512 * 1024) continue
        out.push({ rel, size: st.size, estimatedTokens: Math.ceil(st.size / 3.2), ext })
      } catch { /* ignore */ }
    }
  }
  walk(root, 0)
  return out
}

/**
 * Repomix `--compress`-inspired structural outline extractor:
 * keeps exports, classes, methods, interfaces, function signatures, SQL DDL, and HTML/Markdown headings.
 */
export function compressOutline(relPath: string, content: string): string {
  const ext = extname(relPath).toLowerCase()
  const lines = content.split(/\r?\n/)
  if (ext === '.md' || ext === '.txt') {
    const kept = lines.filter(l => /^#{1,4}\s+/.test(l) || /^>\s+/.test(l) || /^-\s+\*\*/.test(l))
    const out = kept.length ? kept.slice(0, 60).join('\n') : lines.slice(0, 20).join('\n')
    return out.length > 2400 ? `${out.slice(0, 2400)}\n... [outline 已压缩截断]` : out
  }
  if (ext === '.json' || ext === '.yml' || ext === '.yaml' || ext === '.toml') {
    return lines.slice(0, 45).join('\n') + (lines.length > 45 ? `\n... (+${lines.length - 45} lines)` : '')
  }
  if (ext === '.html' || ext === '.vue' || ext === '.svelte') {
    const htmlPattern = /^\s*(?:<(?:section|header|main|aside|nav|div|h[1-3])\b[^>]*id=|function\s+\w+|async\s+function\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\()/
    const kept: string[] = []
    for (let i = 0; i < lines.length; i++) {
      if (htmlPattern.test(lines[i]!)) {
        kept.push(`L${i + 1}: ${lines[i]!.trim().slice(0, 140)}`)
        if (kept.length >= 60) break
      }
    }
    return kept.length ? kept.join('\n') : lines.slice(0, 25).join('\n')
  }
  if (ext === '.sql') {
    const sqlPattern = /^\s*(?:CREATE|ALTER|DROP|INSERT|UPDATE|VIEW|TRIGGER|INDEX)\b/i
    const kept = lines.map((l, i) => sqlPattern.test(l) ? `L${i + 1}: ${l.trim().slice(0, 140)}` : '').filter(Boolean)
    return kept.length ? kept.slice(0, 60).join('\n') : lines.slice(0, 25).join('\n')
  }
  const sigPattern = /^\s*(?:export\s+)?(?:default\s+)?(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+|enum\s+\w+|const\s+\w+(?:\s*:[^=]+)?\s*=\s*(?:async\s*)?\(|def\s+\w+|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|mod)\s+\w+|fn\s+\w+|struct\s+\w+|impl\b|func\s+|package\s+|\w+\s*\([^)]*\)\s*(?::\s*[^\s{]+)?\s*\{)/
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*(?:if|for|while|switch|catch)\s*\(/.test(line)) continue
    if (sigPattern.test(line)) {
      kept.push(`L${i + 1}: ${line.trim().slice(0, 140)}`)
      if (kept.length >= 70) break
    }
  }
  return kept.length ? kept.join('\n') : lines.slice(0, 20).join('\n')
}

/** Normalizes a filesystem path for containment checks (case-insensitive on Windows). */
function normPath(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** Whether `candidate` is strictly inside `root` (handles Windows drive roots like `C:\`). */
function isWithinRoot(root: string, candidate: string): boolean {
  const r = normPath(root)
  const c = normPath(candidate)
  if (c === r) return false
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`
  return c.startsWith(prefix)
}

/** Resolves a workspace-relative path safely without allowing directory traversal, cross-drive access, symlink escapes, or `.env` leaks. */
function resolveSafeWorkspaceFile(workspaceDir: string, relPath: string): { full: string; rel: string } {
  const root = resolve(workspaceDir)
  const raw = String(relPath ?? '').trim().replaceAll('\\', '/')
  // Reject absolute POSIX/UNC paths, Windows drive-letter paths (e.g. `D:/secret.txt`), and NUL bytes.
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.includes('\0')) {
    throw new Error(`非法上下文文件路径：${relPath}`)
  }
  const segments = raw.split('/').filter(Boolean)
  if (!segments.length || segments.some(seg => seg === '..' || seg === '.')) {
    throw new Error(`非法上下文文件路径：${relPath}`)
  }
  const cleaned = segments.join('/')
  const full = resolve(root, cleaned)
  const rel = relative(root, full).split(sep).join('/')
  if (!rel || isAbsolute(rel) || rel.startsWith('..') || !isWithinRoot(root, full)
    || rel.split('/').some(seg => seg.toLowerCase().startsWith('.env'))) {
    throw new Error(`禁止挂载工作区外或敏感文件：${relPath}`)
  }
  // Enforce realpath containment when the target exists so symlinks/junctions inside the workspace cannot escape.
  if (existsSync(full)) {
    try {
      const realRoot = realpathSync(root)
      const realFull = realpathSync(full)
      if (!isWithinRoot(realRoot, realFull)) {
        throw new Error(`禁止通过符号链接挂载工作区外文件：${relPath}`)
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('禁止')) throw err
      throw new Error(`无法验证上下文文件路径：${relPath}`)
    }
  }
  return { full, rel }
}

/** Packs a workspace into a Repomix-style AI-ready context bundle (tree + outline or full slices, secret-scrubbed). */
export function packWorkspace(workspaceDir: string, opts: {
  mode?: 'outline' | 'full'
  files?: string[]
  maxChars?: number
} = {}): {
  mode: 'outline' | 'full'
  text: string
  filesIncluded: number
  totalFiles: number
  estimatedTokens: number
  rawTokens: number
  savedPercent: number
  redactedCount: number
} {
  const mode = opts.mode === 'full' ? 'full' : 'outline'
  const maxChars = Math.min(48_000, Math.max(2000, opts.maxChars ?? 16_000))
  const allFiles = listContextFiles(workspaceDir, '', 160)
  const targetList = Array.isArray(opts.files) && opts.files.length
    ? opts.files.slice(0, 20).map(rel => resolveSafeWorkspaceFile(workspaceDir, rel))
    : allFiles.slice(0, 40).flatMap(f => {
      try { return [resolveSafeWorkspaceFile(workspaceDir, f.rel)] } catch { return [] }
    })

  const treeLines = allFiles.slice(0, 80).map(f => `  ${f.rel}`)
  const header = [
    `# Workspace Context Pack (${mode === 'outline' ? '结构骨架压缩' : '全文精选'})`,
    `Files scanned: ${allFiles.length} | Packed: ${targetList.length}`,
    '',
    '## Directory Tree',
    ...treeLines,
    ...(allFiles.length > 80 ? [`  ... (+${allFiles.length - 80} more files)`] : []),
    '',
  ].join('\n')

  const chunks: string[] = [header]
  let used = header.length
  let filesIncluded = 0
  let rawTokensSum = estimateTokens(header)
  let redactedCount = 0

  for (const { full, rel } of targetList) {
    if (!existsSync(full)) continue
    let raw = ''
    try { raw = readFileSync(full, 'utf8') } catch { continue }
    rawTokensSum += estimateTokens(raw)
    const scrubbed = scrubSecrets(raw)
    redactedCount += scrubbed.redactedCount
    const body = mode === 'outline' ? compressOutline(rel, scrubbed.text) : scrubbed.text.slice(0, 6000)
    const truncated = mode === 'full' && scrubbed.text.length > 6000
    const safeRel = rel.replaceAll('"', '&quot;')
    const section = `<file path="${safeRel}" mode="${mode}"${truncated ? ' truncated="true"' : ''}>\n${body}${truncated ? `\n... [已截断：仅显示前 6000 / 共 ${scrubbed.text.length} 字符]` : ''}\n</file>\n`
    if (used + section.length > maxChars && filesIncluded > 0) break
    chunks.push(section)
    used += section.length
    filesIncluded++
  }

  const text = chunks.join('\n').slice(0, maxChars)
  const estimatedTokens = estimateTokens(text)
  const rawTokens = Math.max(estimatedTokens, rawTokensSum)
  const savedPercent = rawTokens > 0 ? Math.max(0, Math.round((1 - estimatedTokens / rawTokens) * 100)) : 0
  return { mode, text, filesIncluded, totalFiles: allFiles.length, estimatedTokens, rawTokens, savedPercent, redactedCount }
}

/** Reads 1–6 `@file` context attachments safely, scrubs secrets, marks truncations, and formats XML `<attached-context>`. */
export function readContextAttachments(workspaceDir: string, relPaths: readonly string[], opts: {
  mode?: 'full' | 'outline'
  maxChars?: number
} = {}): {
  block: string
  files: { rel: string; chars: number; rawChars: number; tokens: number; truncated: boolean }[]
  redactedCount: number
} {
  const maxChars = Math.min(20_000, Math.max(1000, opts.maxChars ?? 12_000))
  const mode = opts.mode === 'outline' ? 'outline' : 'full'
  const files: { rel: string; chars: number; rawChars: number; tokens: number; truncated: boolean }[] = []
  const parts: string[] = []
  let used = 0
  let redactedCount = 0

  for (const rawRel of relPaths.slice(0, 6)) {
    let resolved: { full: string; rel: string }
    try { resolved = resolveSafeWorkspaceFile(workspaceDir, rawRel) } catch { continue }
    if (!existsSync(resolved.full)) continue
    let raw = ''
    try { raw = readFileSync(resolved.full, 'utf8') } catch { continue }
    const scrubbed = scrubSecrets(raw)
    redactedCount += scrubbed.redactedCount
    const remaining = maxChars - used
    if (remaining < 200) break
    const prepared = mode === 'outline' ? compressOutline(resolved.rel, scrubbed.text) : scrubbed.text
    const sliceLimit = Math.min(4500, remaining)
    const truncated = prepared.length > sliceLimit
    const body = truncated
      ? `${prepared.slice(0, sliceLimit)}\n... [已截断：仅显示前 ${sliceLimit} / 共 ${prepared.length} 字符，建议使用骨架压缩或缩小范围]`
      : prepared
    const safeRel = resolved.rel.replaceAll('"', '&quot;')
    parts.push(`<file path="${safeRel}" mode="${mode}"${truncated ? ' truncated="true"' : ''}>\n${body}\n</file>`)
    used += body.length
    files.push({ rel: resolved.rel, chars: body.length, rawChars: raw.length, tokens: estimateTokens(body), truncated })
  }
  const block = parts.length
    ? `<attached-context note="用户主动挂载的工作区文件上下文（已自动脱敏）">\n${parts.join('\n\n')}\n</attached-context>`
    : ''
  return { block, files, redactedCount }
}
