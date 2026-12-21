/**
 * Built-in zero-config free web search provider (`superagent-web-search`) registered into DSH's `ctx.web`.
 * Uses keyless engines (`bing` RSS/HTML -> `exa` keyless MCP -> `ddg` HTML/Lite) with automatic failover,
 * per-engine cooldowns with earliest-expiry/round-robin recovery probing, bounded upstream response reads,
 * and loopback/private-network SSRF filtering, paired with DSH's native `web_fetch`.
 */
import type { Context } from '@deepseek-ai/cordis'
import * as nodeHttp from 'node:http'

/** Stable provider id registered in `ctx.web`. */
export const SUPERAGENT_SEARCH_PROVIDER_ID = 'superagent-web-search'

/** Built-in keyless search engines tried in failover order. */
export const FREE_SEARCH_ENGINES = ['bing', 'exa', 'ddg'] as const
export type FreeSearchEngineId = (typeof FREE_SEARCH_ENGINES)[number]

/** Maximum upstream response body size (1 MiB) read from Bing, Exa, or DuckDuckGo. */
export const MAX_RESPONSE_BYTES = 1024 * 1024

/** Minimal structural shape matching `@deepseek-ai/dsh-web` so this module stays decoupled from optional runtime types. */
export interface WebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  readonly summary?: string
  readonly publishedAt?: string
}

export interface WebSearchResult {
  readonly content?: string
  readonly sources: readonly WebSearchSource[]
  readonly truncated: boolean
}

export interface WebSearchRequest {
  readonly query: string
  readonly maxResults?: number
  readonly llmProvider?: string
}

export interface WebSearchProviderLike {
  readonly id: string
  readonly title?: string
  readonly description?: Record<string, string> & { en: string }
  available(): boolean
  ready?(llmProvider: string | undefined): Promise<boolean>
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

export interface WebRuntimeLike {
  registerSearchProvider(provider: WebSearchProviderLike): () => void
  config?: { searchProvider?: { get(): string | undefined } }
  searchProviderEnv?: string | undefined
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const PER_ENGINE_TIMEOUT_MS = 12_000
const COOLDOWN_MS = 3 * 60_000
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/
const FACTORY_SEARCH_PROVIDERS = new Set(['deepseek-official', 'deepseek-search-api'])
const DISABLED_SEARCH_PROVIDERS = new Set(['off', 'none', 'disabled'])

/** Returns whether built-in free web search is explicitly disabled (`off` / `none` / `disabled`, case-insensitive). */
export function isWebSearchDisabled(value: string | undefined = process.env.DSH_WEB_SEARCH_PROVIDER): boolean {
  const normalized = value?.trim().toLowerCase()
  return Boolean(normalized && DISABLED_SEARCH_PROVIDERS.has(normalized))
}

/** Loopback hosts that must never be routed through an env-configured proxy. */
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1', '[::1]'] as const

/**
 * Reads a proxy variable from `env`, accepting either case. Windows environment blocks are case-insensitive, so
 * `HTTP_PROXY` and `http_proxy` are the same slot there and must be treated as one name.
 */
function proxyEnvValue(env: Record<string, string | undefined>, name: string): string {
  for (const key of [name, name.toLowerCase()]) {
    const value = env[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** Returns true when `raw` is a well-formed `http://` or `https://` proxy URL. */
function isValidHttpProxyUrl(raw: string): boolean {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Builds the `NO_PROXY` value handed to Node: the caller's entries (both spellings) plus loopback defaults,
 * deduplicated case-insensitively so local services (Ollama, a local gateway) never enter the proxy.
 */
function mergedNoProxy(env: Record<string, string | undefined>): string {
  const entries: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    for (const part of raw.split(/[\s,]+/)) {
      const item = part.trim()
      if (!item) continue
      const key = item.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(item)
    }
  }
  for (const key of ['NO_PROXY', 'no_proxy'] as const) {
    const value = env[key]
    if (typeof value === 'string') add(value)
  }
  for (const loopback of LOOPBACK_NO_PROXY) add(loopback)
  return entries.join(',')
}

/** Handle returned by `installEnvProxy`: the proxy now in force and the function that removes it again. */
export interface InstalledEnvProxy {
  readonly proxy: string
  restore(): void
}

/**
 * Installs a global `fetch()` proxy from the supplied environment and returns a `restore()` that puts the previous
 * dispatcher and agents back. Node 24's `http.setGlobalProxyFromEnv(env)` accepts the environment object directly and
 * returns that restore function, so `process.env` is never temporarily mutated.
 *
 * `ALL_PROXY` is honoured as a fallback only when neither `HTTP_PROXY` nor `HTTPS_PROXY` is set: Node's API ignores
 * `ALL_PROXY`, so a valid `http(s)://` value is mirrored into both slots, while any other scheme (e.g. `socks5://`) or
 * malformed URL is reported as inactive instead of pretending to work. `NO_PROXY` always gains loopback entries so
 * local services bypass the proxy.
 */
export function installEnvProxy(env: Record<string, string | undefined> = process.env): InstalledEnvProxy {
  const inactive: InstalledEnvProxy = { proxy: '', restore: () => {} }
  if (proxyEnvValue(env, 'NODE_USE_ENV_PROXY') === '0') return inactive
  const setter = (nodeHttp as {
    setGlobalProxyFromEnv?: (env?: Record<string, string | undefined>) => unknown
  }).setGlobalProxyFromEnv
  if (typeof setter !== 'function') return inactive

  let httpProxy = proxyEnvValue(env, 'HTTP_PROXY')
  let httpsProxy = proxyEnvValue(env, 'HTTPS_PROXY')
  if (!httpProxy && !httpsProxy) {
    const allProxy = proxyEnvValue(env, 'ALL_PROXY')
    if (!allProxy) return inactive
    if (!isValidHttpProxyUrl(allProxy)) return inactive
    httpProxy = allProxy
    httpsProxy = allProxy
  }

  const proxy = httpsProxy || httpProxy
  const setterEnv: Record<string, string | undefined> = {}
  if (httpProxy) {
    setterEnv.HTTP_PROXY = httpProxy
    setterEnv.http_proxy = httpProxy
  }
  if (httpsProxy) {
    setterEnv.HTTPS_PROXY = httpsProxy
    setterEnv.https_proxy = httpsProxy
  }
  const noProxy = mergedNoProxy(env)
  setterEnv.NO_PROXY = noProxy
  setterEnv.no_proxy = noProxy

  try {
    const rawRestore = setter(setterEnv)
    const restoreRaw = typeof rawRestore === 'function' ? rawRestore as () => void : () => {}
    let restored = false
    return {
      proxy,
      restore: () => {
        if (restored) return
        restored = true
        restoreRaw()
      },
    }
  } catch {
    // A host that rejects the configuration keeps the previous direct-connection behaviour instead of failing the search.
    return inactive
  }
}

/**
 * Backwards-compatible wrapper that installs the proxy from `env` for the rest of the process and returns the proxy URL
 * that is now in force, or `''` when none applies. Callers that need scoped application should use `installEnvProxy`.
 */
export function applyEnvProxy(env: Record<string, string | undefined> = process.env): string {
  return installEnvProxy(env).proxy
}

// ── SSRF / loopback & private network URL filtering ──

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return null
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return null
  return [a, b, c, d]
}

function isPrivateIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8 ("this network")
  if (a === 10) return true // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved)
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%')
  const addr = (zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw).toLowerCase()
  if (!addr) return null
  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes('.')) {
        const octets = parseIpv4Octets(token)
        if (!octets) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(parseInt(token, 16))
      }
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!, true)
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseSide(halves[0]!, false)
  const right = parseSide(halves[1]!, true)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isPrivateIpv6(g: number[]): boolean {
  const allZero = g.every(v => v === 0)
  if (allZero) return true // :: (unspecified)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return true // ::1 (loopback)
  }
  if ((g[0]! & 0xfe00) === 0xfc00) return true // fc00::/7 (unique local)
  if ((g[0]! & 0xffc0) === 0xfe80) return true // fe80::/10 (link-local)
  if ((g[0]! & 0xffc0) === 0xfec0) return true // fec0::/10 (deprecated site-local)
  if ((g[0]! & 0xff00) === 0xff00) return true // ff00::/8 (multicast)

  // Embedded IPv4: ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated), 64:ff9b::/96 (NAT64), ::/96 (IPv4-compatible).
  const isIpv4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff
  const isIpv4Translated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  const isIpv4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  if (isIpv4Mapped || isIpv4Translated || isNat64 || isIpv4Compat) {
    const octets: [number, number, number, number] = [
      (g[6]! >> 8) & 0xff,
      g[6]! & 0xff,
      (g[7]! >> 8) & 0xff,
      g[7]! & 0xff,
    ]
    return isPrivateIpv4(octets)
  }
  return false
}

/** Returns true when `hostname` refers to localhost, loopback, link-local, RFC 1918 private, or non-public internal targets. */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase()
  if (!raw) return true
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
  const normalized = unbracketed.replace(/\.+$/, '')
  if (!normalized) return true

  if (
    normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized === 'ip6-localhost'
    || normalized === 'ip6-loopback'
    || normalized.endsWith('.local')
    || normalized.endsWith('.internal')
  ) {
    return true
  }

  if (normalized.includes(':')) {
    const groups = parseIpv6Groups(normalized)
    // Fail closed if an IPv6 literal cannot be parsed cleanly.
    return groups ? isPrivateIpv6(groups) : true
  }

  const ipv4 = parseIpv4Octets(normalized)
  if (ipv4) return isPrivateIpv4(ipv4)

  // Public internet hostnames carry a TLD; block single-label internal service names (e.g. `metadata`, `redis`).
  if (!normalized.includes('.')) return true
  return false
}

/** Validates and normalizes a public HTTP(S) search result URL, rejecting non-HTTP(S) schemes and loopback/private targets. */
export function sanitizeSearchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    if (u.username || u.password) return ''
    if (isPrivateOrLoopbackHost(u.hostname)) return ''
    return u.toString()
  } catch {
    return ''
  }
}

// ── Bounded upstream response reader ──

/** Reads an upstream response body as UTF-8 text while enforcing a hard byte cap to prevent OOM on oversized payloads. */
export async function readResponseText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const contentLengthHeader = res.headers?.get?.('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel() } catch { /* ignore cancel errors */ }
      throw new Error(`Upstream response exceeded ${maxBytes} bytes (Content-Length: ${declared})`)
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`Upstream response exceeded ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total).toString('utf8')
  }

  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Upstream response exceeded ${maxBytes} bytes`)
  }
  return text
}

// ── Pure HTML/XML/Exa/URL parsing helpers (exported for offline unit tests) ──

/** Decodes common named and numeric HTML/XML entities into plain UTF-8 text. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/gi, (entity: string) => {
      switch (entity.toLowerCase()) {
        case '&amp;': return '&'
        case '&lt;': return '<'
        case '&gt;': return '>'
        case '&quot;': return '"'
        case '&apos;':
        case '&#39;': return '\''
        case '&nbsp;': return ' '
        default: return entity
      }
    })
}

/** Strips HTML markup and normalizes internal whitespace to single spaces. */
export function stripHtmlTags(input: string): string {
  const unwrapped = input.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  const stripped = unwrapped
    .replace(/<\/?(?:b|strong|em|i|u|s|span|a|mark|code|small|sub|sup)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
  return decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim()
}

/** Unwraps Bing `/ck/a?...&u=a1<base64url>` click-tracking URLs back to a sanitized public destination URL. */
export function unwrapBingUrl(rawUrl: string): string {
  const cleaned = decodeHtmlEntities(rawUrl).trim()
  if (!cleaned) return ''
  try {
    const u = new URL(cleaned.startsWith('//') ? `https:${cleaned}` : cleaned)
    if (/(?:^|\.)bing\.com$/i.test(u.hostname) && u.pathname.startsWith('/ck/a')) {
      const encoded = u.searchParams.get('u') ?? ''
      if (encoded.startsWith('a1') && encoded.length > 2) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
        const decoded = Buffer.from(padded, 'base64').toString('utf8')
        return sanitizeSearchUrl(decoded)
      }
    }
    return sanitizeSearchUrl(u.toString())
  } catch { return '' }
}

/** Unwraps DuckDuckGo `//duckduckgo.com/l/?uddg=...` redirect URLs back to a sanitized public destination URL. */
export function unwrapDdgUrl(rawUrl: string): string {
  const cleaned = decodeHtmlEntities(rawUrl).trim()
  if (!cleaned) return ''
  try {
    const normalized = cleaned.startsWith('//') ? `https:${cleaned}`
      : cleaned.startsWith('/') ? `https://duckduckgo.com${cleaned}` : cleaned
    const u = new URL(normalized)
    if (/(?:^|\.)duckduckgo\.com$/i.test(u.hostname) && u.pathname.startsWith('/l/')) {
      const target = u.searchParams.get('uddg')
      if (target) return sanitizeSearchUrl(target)
      return ''
    }
    return sanitizeSearchUrl(u.toString())
  } catch { return '' }
}

/**
 * Detects DuckDuckGo's bot-challenge interstitial, which answers with HTTP 200/202 and a page that has no results at all.
 * Returning a named error keeps the engine's failover message honest instead of "returned no results".
 */
export function ddgChallengeOf(html: string): string | undefined {
  if (/id=["']challenge-form["']/i.test(html) || /duckduckgo\.com\/anomaly\.js/i.test(html)) {
    return 'DuckDuckGo served a bot challenge instead of results'
  }
  if (/cc=["']botnet["']/i.test(html)) return 'DuckDuckGo blocked this client as a bot'
  return undefined
}

function dedupeSources(items: readonly WebSearchSource[], limit: number): WebSearchSource[] {
  const seen = new Set<string>()
  const out: WebSearchSource[] = []
  for (const item of items) {
    const safeUrl = sanitizeSearchUrl(item.url)
    if (!safeUrl) continue
    const key = safeUrl.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(safeUrl === item.url ? item : { ...item, url: safeUrl })
    if (out.length >= limit) break
  }
  return out
}

/** Parses Bing RSS (`format=rss`) XML into normalized search sources. */
export function parseBingRss(xml: string, limit = 10): WebSearchSource[] {
  const out: WebSearchSource[] = []
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let match: RegExpExecArray | null
  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1] ?? ''
    const pick = (tag: string): string => {
      const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block)
      return m ? stripHtmlTags(m[1] ?? '') : ''
    }
    const rawLink = (() => {
      const m = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block)
      return m ? decodeHtmlEntities((m[1] ?? '').trim()) : ''
    })()
    const url = unwrapBingUrl(rawLink)
    if (!url) continue
    const title = pick('title')
    const snippet = pick('description')
    const publishedAt = pick('pubDate')
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
    if (out.length >= limit * 2) break
  }
  return dedupeSources(out, limit)
}

/** Parses Bing Web HTML (`<li class="b_algo">`) into normalized search sources. */
export function parseBingHtml(html: string, limit = 10): WebSearchSource[] {
  const out: WebSearchSource[] = []
  const blocks = html.split(/<li\b[^>]*\bclass="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1)
  for (const rawBlock of blocks) {
    const block = rawBlock.split(/<\/li>/i)[0] ?? rawBlock
    const h2Link = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (!h2Link) continue
    const url = unwrapBingUrl(h2Link[1] ?? '')
    if (!url) continue
    const title = stripHtmlTags(h2Link[2] ?? '')
    const capMatch = /<div\b[^>]*\bclass="[^"]*\bb_caption\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
      ?? /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    const snippet = capMatch ? stripHtmlTags(capMatch[1] ?? '').slice(0, 400) : ''
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
    })
    if (out.length >= limit * 2) break
  }
  return dedupeSources(out, limit)
}

/** Parses DuckDuckGo HTML (`html.duckduckgo.com/html/`) results into normalized search sources. */
export function parseDdgHtml(html: string, limit = 10): WebSearchSource[] {
  const out: WebSearchSource[] = []
  const blocks = html.split(/<div\b[^>]*\bclass="[^"]*\bresult\b[^"]*\bresults_links\b[^"]*"[^>]*>/i).slice(1)
  for (const block of blocks) {
    const linkMatch = /<a\b[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      ?? /<a\b[^>]*\bhref="([^"]+)"[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (!linkMatch) continue
    const url = unwrapDdgUrl(linkMatch[1] ?? '')
    if (!url) continue
    const title = stripHtmlTags(linkMatch[2] ?? '')
    const snipMatch = /<a\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      ?? /<div\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const snippet = snipMatch ? stripHtmlTags(snipMatch[1] ?? '').slice(0, 400) : ''
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
    })
    if (out.length >= limit * 2) break
  }
  return dedupeSources(out, limit)
}

/**
 * Parses DuckDuckGo Lite (`lite.duckduckgo.com/lite/`) results by pairing each `result-link`
 * strictly with the `result-snippet` inside its own slice before the next `result-link` (or `</table>`),
 * so results lacking a snippet row never shift snippets onto subsequent results.
 */
export function parseDdgLite(html: string, limit = 10): WebSearchSource[] {
  const linkRe = /<a\b([^>]*\bclass=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*)>([\s\S]*?)<\/a>/gi
  const matches: { start: number; end: number; href: string; title: string }[] = []
  let lm: RegExpExecArray | null
  while ((lm = linkRe.exec(html)) !== null) {
    const attrs = lm[1] ?? ''
    const hrefMatch = /\bhref=['"]([^'"]+)['"]/i.exec(attrs)
    if (!hrefMatch) continue
    matches.push({
      start: lm.index,
      end: lm.index + lm[0].length,
      href: hrefMatch[1] ?? '',
      title: stripHtmlTags(lm[2] ?? ''),
    })
  }

  const out: WebSearchSource[] = []
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!
    const nextStart = matches[i + 1]?.start ?? html.length
    const rawSegment = html.slice(current.end, nextStart)
    const tableEnd = rawSegment.search(/<\/table>/i)
    const segment = tableEnd >= 0 ? rawSegment.slice(0, tableEnd) : rawSegment

    const url = unwrapDdgUrl(current.href)
    if (!url) continue
    const snipMatch = /<td\b[^>]*\bclass=['"][^'"]*\bresult-snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i.exec(segment)
    const snippet = snipMatch ? stripHtmlTags(snipMatch[1] ?? '').slice(0, 400) : ''
    out.push({
      url,
      ...(current.title ? { title: current.title } : {}),
      ...(snippet ? { snippet } : {}),
    })
    if (out.length >= limit * 2) break
  }
  return dedupeSources(out, limit)
}

export interface ExaMcpParsedResponse {
  readonly sources: WebSearchSource[]
  readonly error?: string
}

function formatJsonRpcError(err: unknown): string {
  if (typeof err === 'string' && err.trim()) return err.trim()
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; message?: unknown; data?: unknown }
    const msg = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : ''
    const code = typeof obj.code === 'number' || typeof obj.code === 'string' ? String(obj.code) : ''
    if (code && msg) return `[${code}] ${msg}`
    if (msg) return msg
    if (typeof obj.data === 'string' && obj.data.trim()) return obj.data.trim()
    try { return JSON.stringify(err) } catch { /* ignore */ }
  }
  return 'Unknown JSON-RPC error'
}

/**
 * Parses an Exa keyless MCP SSE/JSON-RPC response, capturing both structured search sources and
 * explicit JSON-RPC `error` or MCP `result.isError` payloads so upstream failures are never swallowed.
 */
export function parseExaMcpResponse(rawBody: string, limit = 10): ExaMcpParsedResponse {
  const texts: string[] = []
  let rpcError: string | undefined
  const trimmed = rawBody.trim()
  const tryJson = (chunk: string) => {
    try {
      const parsed = JSON.parse(chunk) as {
        error?: unknown
        result?: { isError?: unknown; content?: { type?: unknown; text?: unknown }[] }
      }
      if (parsed?.error !== undefined && parsed.error !== null) {
        rpcError = formatJsonRpcError(parsed.error)
        return
      }
      const contentTexts: string[] = []
      for (const item of parsed?.result?.content ?? []) {
        if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
          contentTexts.push(item.text.trim())
        }
      }
      if (parsed?.result?.isError === true) {
        rpcError = contentTexts.join(' ').trim() || 'Tool call returned isError=true'
        return
      }
      texts.push(...contentTexts)
    } catch { /* ignore non-JSON SSE lines */ }
  }
  if (trimmed.startsWith('{')) {
    tryJson(trimmed)
  } else {
    for (const line of rawBody.split(/\r?\n/)) {
      if (line.startsWith('data:')) tryJson(line.slice(5).trim())
    }
  }
  const combined = texts.join('\n\n')
  if (!combined) return { sources: [], ...(rpcError ? { error: rpcError } : {}) }
  const out: WebSearchSource[] = []
  const blocks = combined.split(/(?=^Title:\s)/m)
  for (const block of blocks) {
    const urlMatch = /^URL:\s*(\S+)/m.exec(block)
    const url = sanitizeSearchUrl(urlMatch?.[1] ?? '')
    if (!url) continue
    const titleMatch = /^Title:\s*(.+)$/m.exec(block)
    const pubMatch = /^Published(?:\s+Date)?:\s*(.+)$/m.exec(block)
    const bodyMatch = /^(?:Highlights|Text):\s*([\s\S]+)$/m.exec(block)
    const title = titleMatch?.[1]?.trim() ?? ''
    const pubRaw = pubMatch?.[1]?.trim() ?? ''
    const publishedAt = pubRaw && !/^n\/?a$/i.test(pubRaw) ? pubRaw : ''
    const excerpt = (bodyMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(excerpt ? { snippet: excerpt.slice(0, 320), summary: excerpt.slice(0, 800) } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
    if (out.length >= limit * 2) break
  }
  return {
    sources: dedupeSources(out, limit),
    ...(rpcError ? { error: rpcError } : {}),
  }
}

/** Parses Exa keyless MCP SSE/JSON-RPC text output (`Title: ... / URL: ... / Text|Highlights: ...`) into search sources. */
export function parseExaMcpText(rawBody: string, limit = 10): WebSearchSource[] {
  return parseExaMcpResponse(rawBody, limit).sources
}

// ── Concrete keyless search engines ──

function combinedSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs)
  return parent ? AbortSignal.any([parent, timer]) : timer
}

type FetchFn = typeof fetch

async function searchBing(
  query: string,
  limit: number,
  signal: AbortSignal | undefined,
  fetchFn: FetchFn,
  maxBytes: number,
): Promise<WebSearchResult> {
  const isCjk = CJK_RE.test(query)
  const mkt = isCjk ? 'zh-CN' : 'en-US'
  const host = isCjk ? 'https://cn.bing.com' : 'https://www.bing.com'
  const acceptLang = isCjk ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9'
  const headers = { 'user-agent': BROWSER_UA, 'accept-language': acceptLang }

  // Fast path: Bing RSS returns compact (~4 KB) structured XML with real URLs and snippets.
  const rssUrl = `${host}/search?format=rss&q=${encodeURIComponent(query)}&mkt=${mkt}`
  let rssErr: string | undefined
  try {
    const res = await fetchFn(rssUrl, {
      headers: { ...headers, accept: 'application/rss+xml,application/xml,text/xml,*/*' },
      signal: combinedSignal(signal, PER_ENGINE_TIMEOUT_MS),
    })
    if (res.ok) {
      const sources = parseBingRss(await readResponseText(res, maxBytes), limit)
      if (sources.length > 0) return { sources, truncated: false }
    } else {
      rssErr = `Bing RSS HTTP ${res.status}`
    }
  } catch (err) {
    if (signal?.aborted) throw err
    rssErr = err instanceof Error ? err.message : String(err)
  }

  // Fallback path: Bing HTML search page (`b_algo` blocks).
  const htmlUrl = `${host}/search?q=${encodeURIComponent(query)}&mkt=${mkt}&count=${Math.min(20, limit)}`
  const res = await fetchFn(htmlUrl, {
    headers: { ...headers, accept: 'text/html,application/xhtml+xml,*/*' },
    signal: combinedSignal(signal, PER_ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(rssErr ? `${rssErr}; Bing HTML HTTP ${res.status}` : `Bing HTML HTTP ${res.status}`)
  const sources = parseBingHtml(await readResponseText(res, maxBytes), limit)
  if (!sources.length) throw new Error(rssErr ? `${rssErr}; Bing returned no results` : 'Bing returned no results')
  return { sources, truncated: false }
}

async function searchExaFree(
  query: string,
  limit: number,
  signal: AbortSignal | undefined,
  fetchFn: FetchFn,
  maxBytes: number,
): Promise<WebSearchResult> {
  const res = await fetchFn('https://mcp.exa.ai/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      'user-agent': BROWSER_UA,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_search_exa', arguments: { query, numResults: Math.min(10, limit) } },
    }),
    signal: combinedSignal(signal, PER_ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Exa MCP HTTP ${res.status}`)
  const parsed = parseExaMcpResponse(await readResponseText(res, maxBytes), limit)
  if (parsed.error) throw new Error(`Exa MCP error: ${parsed.error}`)
  if (!parsed.sources.length) throw new Error('Exa MCP returned no results')
  return { sources: parsed.sources, truncated: false }
}

async function searchDdg(
  query: string,
  limit: number,
  signal: AbortSignal | undefined,
  fetchFn: FetchFn,
  maxBytes: number,
): Promise<WebSearchResult> {
  const isCjk = CJK_RE.test(query)
  const kl = isCjk ? 'cn-zh' : 'us-en'
  // DuckDuckGo's HTML endpoints must be reached with GET: a POST form submit is answered with a bare HTTP 403 for
  // datacenter/proxied clients (measured), while the same query as a GET returns the real result page. `kl` still
  // selects the region.
  const qs = `q=${encodeURIComponent(query)}&kl=${encodeURIComponent(kl)}`
  const headers = {
    'user-agent': BROWSER_UA,
    'accept': 'text/html,application/xhtml+xml,*/*',
    'accept-language': isCjk ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
  }
  let htmlErr: string | undefined
  try {
    const res = await fetchFn(`https://html.duckduckgo.com/html/?${qs}`, {
      method: 'GET', headers, signal: combinedSignal(signal, PER_ENGINE_TIMEOUT_MS),
    })
    if (res.ok) {
      const body = await readResponseText(res, maxBytes)
      const challenge = ddgChallengeOf(body)
      if (challenge) throw new Error(challenge)
      const sources = parseDdgHtml(body, limit)
      if (sources.length > 0) return { sources, truncated: false }
    } else {
      htmlErr = `DuckDuckGo HTML HTTP ${res.status}`
    }
  } catch (err) {
    if (signal?.aborted) throw err
    htmlErr = err instanceof Error ? err.message : String(err)
  }

  const res = await fetchFn(`https://lite.duckduckgo.com/lite/?${qs}`, {
    method: 'GET', headers, signal: combinedSignal(signal, PER_ENGINE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(htmlErr ? `${htmlErr}; DuckDuckGo Lite HTTP ${res.status}` : `DuckDuckGo Lite HTTP ${res.status}`)
  const body = await readResponseText(res, maxBytes)
  const challenge = ddgChallengeOf(body)
  if (challenge) throw new Error(htmlErr ? `${htmlErr}; ${challenge}` : challenge)
  const sources = parseDdgLite(body, limit)
  if (!sources.length) throw new Error(htmlErr ? `${htmlErr}; DuckDuckGo returned no results` : 'DuckDuckGo returned no results')
  return { sources, truncated: false }
}

/**
 * Built-in zero-config free web search provider with per-engine cooldowns and automatic failover
 * (`bing` -> `exa` -> `ddg`). Requires no API keys and no user configuration.
 */
export class SuperagentWebSearchProvider implements WebSearchProviderLike {
  readonly id = SUPERAGENT_SEARCH_PROVIDER_ID
  readonly title = 'Superagent Free Search'
  readonly description = {
    en: 'Built-in zero-key web search with automatic failover (Bing -> Exa -> DuckDuckGo).',
    zh: '内置免 Key 免费联网搜索，支持多引擎自动回退（Bing → Exa → DuckDuckGo）。',
  }

  private readonly cooldownUntil = new Map<FreeSearchEngineId, number>()
  private probeCursor = 0

  constructor(
    private readonly options: {
      fetch?: FetchFn
      now?: () => number
      maxResponseBytes?: number
    } = {},
  ) {}

  available(): boolean {
    return true
  }

  async ready(): Promise<boolean> {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const query = request.query.trim()
    if (!query) throw new Error('Search query must not be empty')
    const limit = Math.max(1, Math.min(20, request.maxResults ?? 10))
    const fetchFn = this.options.fetch ?? fetch
    const now = this.options.now ?? Date.now
    const maxBytes = this.options.maxResponseBytes ?? MAX_RESPONSE_BYTES

    const currentTime = now()
    const active = FREE_SEARCH_ENGINES.filter(eng => (this.cooldownUntil.get(eng) ?? 0) <= currentTime)
    let ordered: FreeSearchEngineId[]
    if (active.length > 0) {
      ordered = [...active]
    } else {
      // Every engine is currently in cooldown: probe by earliest expiry first, breaking ties round-robin
      // so queries never deadlock on a single broken engine for the full cooldown window.
      const rotated = FREE_SEARCH_ENGINES.map((_, idx) =>
        FREE_SEARCH_ENGINES[(this.probeCursor + idx) % FREE_SEARCH_ENGINES.length]!,
      )
      this.probeCursor = (this.probeCursor + 1) % FREE_SEARCH_ENGINES.length
      ordered = [...rotated].sort((a, b) => (this.cooldownUntil.get(a) ?? 0) - (this.cooldownUntil.get(b) ?? 0))
    }

    const attempted: string[] = []
    const errors: string[] = []

    for (const eng of ordered) {
      if (signal?.aborted) throw signal.reason ?? new Error('Web search aborted')
      attempted.push(eng)
      try {
        const result = eng === 'bing'
          ? await searchBing(query, limit, signal, fetchFn, maxBytes)
          : eng === 'exa'
            ? await searchExaFree(query, limit, signal, fetchFn, maxBytes)
            : await searchDdg(query, limit, signal, fetchFn, maxBytes)
        this.cooldownUntil.delete(eng)
        const safeSources = dedupeSources(result.sources, limit)
        if (!safeSources.length) {
          throw new Error(`${eng} returned no public URLs after SSRF filtering`)
        }
        return {
          ...result,
          sources: safeSources,
          truncated: result.truncated || result.sources.length > limit,
        }
      } catch (err) {
        if (signal?.aborted) throw err
        errors.push(`${eng}: ${err instanceof Error ? err.message : String(err)}`)
        // Always record cooldown even when only one active engine was tried so the next query probes others.
        this.cooldownUntil.set(eng, now() + COOLDOWN_MS)
      }
    }

    throw new Error(`Free web search failed (tried ${attempted.join(' -> ')}): ${errors.join('; ')}`)
  }
}

/**
 * Registers `superagent-web-search` into DSH's `ctx.web` when available, and takes over the
 * default search provider in-memory if no third-party provider was explicitly configured.
 * Skips registration and takeover when `DSH_WEB_SEARCH_PROVIDER` is `off`, `none`, or `disabled`.
 * Never mutates `cordis.patch.yml`, so disabling the bundle cannot leave a dangling provider id.
 */
export function registerSuperagentWebSearch(
  ctx: Context,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (isWebSearchDisabled(env.DSH_WEB_SEARCH_PROVIDER)) return Promise.resolve()
  // Route the global `fetch()` through a configured proxy before the first query, so a proxy-only machine works.
  applyEnvProxy(env)

  const fork = ctx.inject(['web' as never], child => {
    const web = ((child as unknown as { get?: (k: string) => unknown }).get?.('web')
      ?? (child as unknown as { web?: WebRuntimeLike }).web) as WebRuntimeLike | undefined
    if (!web || typeof web.registerSearchProvider !== 'function') return

    const configuredId = web.config?.searchProvider?.get?.()?.trim()
    const prevEnv = web.searchProviderEnv
    const trimmedPrevEnv = prevEnv?.trim()
    if (isWebSearchDisabled(trimmedPrevEnv) || isWebSearchDisabled(configuredId)) return

    const disposeProvider = web.registerSearchProvider(new SuperagentWebSearchProvider())

    const shouldTakeOver = (!configuredId || FACTORY_SEARCH_PROVIDERS.has(configuredId))
      && (!trimmedPrevEnv || FACTORY_SEARCH_PROVIDERS.has(trimmedPrevEnv))
    let tookOver = false
    if (shouldTakeOver) {
      web.searchProviderEnv = SUPERAGENT_SEARCH_PROVIDER_ID
      tookOver = true
    }

    child.effect(() => () => {
      disposeProvider()
      if (tookOver && web.searchProviderEnv === SUPERAGENT_SEARCH_PROVIDER_ID) {
        web.searchProviderEnv = prevEnv
      }
    }, 'dsh-superagent: web search provider')
  })
  return Promise.resolve(fork).then(() => undefined)
}
