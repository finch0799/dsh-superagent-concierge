/** Same-origin / CSRF guards, JSON body reader, response helpers, and standalone page routes for `/concierge/*`. */
import type { Context } from '@deepseek-ai/cordis'
import { PromptConflict } from '../app/prompts.ts'
import { ArchiveBusy } from '../app/runtime.ts'
import { CONCIERGE_PAGE } from '../concierge-page.ts'
import type { HttpReq, HttpRes } from './types.ts'

/** Whether `host` header names a loopback address or concrete IP literal (never an arbitrary domain susceptible to DNS rebinding). */
function isAllowedConciergeHost(hostHeader: string): boolean {
  const raw = hostHeader.trim().toLowerCase()
  if (!raw) return false
  let hostname = raw
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0) return false
    hostname = raw.slice(1, end)
  } else {
    const colon = raw.lastIndexOf(':')
    hostname = colon > 0 && /^\d+$/.test(raw.slice(colon + 1)) ? raw.slice(0, colon) : raw
  }
  if (hostname === 'localhost' || hostname === '::1') return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true
  if (/^[0-9a-f:]+$/.test(hostname) && hostname.includes(':')) return true
  return false
}

/**
 * Guards `/concierge/*` routes against cross-site browser requests (CSRF) and DNS rebinding while still allowing the panel
 * to be opened by loopback/LAN IP address and allowing local non-browser `curl` scripts documented in `docs/009-concierge.md`.
 */
export function sameSiteConcierge(
  headers: Record<string, string | string[] | undefined> | undefined,
  mutation: boolean,
): boolean {
  const h = headers ?? {}
  const host = typeof h.host === 'string' ? h.host : ''
  const origin = typeof h.origin === 'string' ? h.origin : ''
  const fetchSite = typeof h['sec-fetch-site'] === 'string' ? h['sec-fetch-site'] : ''
  if (host && !isAllowedConciergeHost(host)) return false
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  if (origin) {
    if (!host || (origin !== `http://${host}` && origin !== `https://${host}`)) return false
  }
  if (!mutation) return true
  if (h['x-concierge-request'] === '1') return true
  if (origin || fetchSite) return false
  const contentType = typeof h['content-type'] === 'string' ? h['content-type'].toLowerCase() : ''
  return contentType.includes('application/json')
}

export const MAX_BODY_BYTES = 256 * 1024

/** Error thrown when an incoming `/concierge/*` request body exceeds its byte limit. */
class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`请求体超过上限（${maxBytes} 字节）`)
    this.name = 'BodyTooLargeError'
  }
}

/** Error thrown when a non-empty `/concierge/*` request body is not valid JSON. */
class InvalidJsonError extends Error {
  constructor() {
    super('请求体不是合法的 JSON')
    this.name = 'InvalidJsonError'
  }
}

export const deny = (res: HttpRes): void => {
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify({ error: 'Same-origin concierge request required' }))
}

export const guard = (
  req: { headers?: Record<string, string | string[] | undefined>; method?: string },
  res: HttpRes,
  mutation = req.method === 'POST',
): boolean => {
  if (sameSiteConcierge(req.headers, mutation)) return true
  deny(res)
  return false
}

export const readJsonBody = async (
  req: { on(e: string, f: (c?: Buffer | Error) => void): void },
  maxBytes = MAX_BODY_BYTES,
): Promise<unknown> => {
  const chunks: Buffer[] = []
  let size = 0
  await new Promise<void>((resolveDone, reject) => {
    let failed = false
    req.on('data', (chunk?: Buffer | Error) => {
      if (failed || !Buffer.isBuffer(chunk)) return
      size += chunk.length
      if (size > maxBytes) {
        failed = true
        reject(new BodyTooLargeError(maxBytes))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!failed) resolveDone() })
    req.on('error', (err?: Buffer | Error) => { if (!failed) { failed = true; reject(err instanceof Error ? err : new Error('请求读取失败')) } })
  })
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) } catch { throw new InvalidJsonError() }
}

export const send = async (
  req: HttpReq,
  res: HttpRes,
  run: (body: unknown) => unknown,
  maxBytes = MAX_BODY_BYTES,
): Promise<void> => {
  if (!guard(req, res, true)) return
  let body: unknown
  try {
    body = await readJsonBody(req, maxBytes)
  } catch (error) {
    const status = error instanceof BodyTooLargeError ? 413 : 400
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    return
  }
  try {
    // 必须 await：异步的处理函数如果不等，返回的会是 Promise 对象，序列化出来就是 {}
    const result = await run(body)
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(result))
  } catch (error) {
    const status = (error instanceof PromptConflict || error instanceof ArchiveBusy) ? 409 : 400
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
}

export const json = (res: HttpRes, body: unknown): void => {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(body))
}

export const registerPageRoutes = (ctx: Context): void => {
  const page = async (req: { method?: string }, res: HttpRes) => {
    if (req.method && req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    })
    res.end(req.method === 'HEAD' ? '' : CONCIERGE_PAGE)
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/concierge', handler: page as never }), 'concierge: page')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/concierge/', handler: page as never }), 'concierge: page slash')
}
