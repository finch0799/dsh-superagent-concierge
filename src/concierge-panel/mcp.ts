/** Managed external MCP server lifecycle and `/concierge/mcp` management route. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import type { ManagedMcpRecord } from './types.ts'

export function registerMcp(panel: PanelContext) {
  const { ctx, stateDir, writeJsonAtomic } = panel

  const mcpFile = join(stateDir, 'concierge-mcp.json')
  const mcpDisposers = new Map<string, () => void>()
  const readMcpRecords = (): ManagedMcpRecord[] => {
    if (!existsSync(mcpFile)) return []
    try {
      const raw = JSON.parse(readFileSync(mcpFile, 'utf8')) as { servers?: ManagedMcpRecord[] }
      return Array.isArray(raw.servers) ? raw.servers.filter(s => s && typeof s.name === 'string') : []
    } catch { return [] }
  }
  const writeMcpRecords = (servers: ManagedMcpRecord[]): void => {
    writeJsonAtomic(mcpFile, { servers })
  }
  const getMcpManager = () => (ctx as unknown as {
    get?: (k: string) => unknown
  }).get?.('mcpManager') as {
    list?: () => unknown[]
    register?: (name: string, entry: Record<string, unknown>) => () => void
    restart?: (name: string) => Promise<void>
    probe?: (name: string, signal?: AbortSignal) => Promise<unknown>
  } | undefined
  const mountMcpRecord = (rec: ManagedMcpRecord): void => {
    const prev = mcpDisposers.get(rec.name)
    if (prev) { try { prev() } catch { /* ignore */ } mcpDisposers.delete(rec.name) }
    if (!rec.enabled) return
    const mgr = getMcpManager()
    if (!mgr?.register) return
    const entry: Record<string, unknown> = rec.transport === 'stdio'
      ? {
          transport: 'stdio',
          command: rec.command ?? '',
          args: rec.args ?? [],
          ...(rec.env && Object.keys(rec.env).length ? { env: rec.env } : {}),
          ...(rec.cwd ? { cwd: rec.cwd } : {}),
        }
      : {
          transport: 'streamable-http',
          url: rec.url ?? '',
          ...(rec.headers && Object.keys(rec.headers).length ? { headers: rec.headers } : {}),
        }
    const dispose = mgr.register(rec.name, entry)
    mcpDisposers.set(rec.name, dispose)
  }
  // Mount persisted MCP servers on plugin startup and dispose all registrations cleanly on unload.
  ctx.effect(() => {
    for (const rec of readMcpRecords()) {
      try { mountMcpRecord(rec) } catch { /* surface status via GET /concierge/mcp */ }
    }
    return () => {
      for (const dispose of mcpDisposers.values()) { try { dispose() } catch { /* ignore */ } }
      mcpDisposers.clear()
    }
  }, 'concierge: mcp registrations')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/mcp',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        const mgr = getMcpManager()
        const runtimeServers = typeof mgr?.list === 'function' ? mgr.list() : []
        json(res, {
          available: Boolean(mgr),
          file: mcpFile,
          configured: readMcpRecords(),
          runtime: runtimeServers,
        })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const action = String(body.action ?? 'add')
        const name = String(body.name ?? '').trim()
        if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(name)) {
          throw new Error('服务器名称须为 1–48 位字母、数字、下划线或短横线')
        }
        const list = readMcpRecords()
        const idx = list.findIndex(item => item.name === name)
        if (action === 'add' || action === 'update') {
          const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
          let record: ManagedMcpRecord
          if (transport === 'stdio') {
            const command = String(body.command ?? '').trim()
            if (!command) throw new Error('stdio 模式必须填写 command 可执行程序')
            const args = Array.isArray(body.args) ? body.args.map(a => String(a)) : []
            const env = body.env && typeof body.env === 'object' && !Array.isArray(body.env)
              ? Object.fromEntries(Object.entries(body.env as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
              : undefined
            const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined
            record = { name, transport, command, args, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}), enabled: body.enabled !== false }
          } else {
            const url = String(body.url ?? '').trim()
            let parsed: URL
            try { parsed = new URL(url) } catch { throw new Error('streamable-http 必须提供合法的 http(s):// 地址') }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('MCP URL 仅支持 http:// 或 https://')
            const headers = body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
              ? Object.fromEntries(Object.entries(body.headers as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
              : undefined
            record = { name, transport, url: parsed.toString(), ...(headers ? { headers } : {}), enabled: body.enabled !== false }
          }
          if (idx >= 0) list[idx] = record
          else list.push(record)
          writeMcpRecords(list)
          mountMcpRecord(record)
          const mgr = getMcpManager()
          return { ok: true, server: record, runtime: typeof mgr?.list === 'function' ? mgr.list() : [] }
        }
        if (action === 'remove') {
          const prev = mcpDisposers.get(name)
          if (prev) { try { prev() } catch { /* ignore */ } mcpDisposers.delete(name) }
          if (idx >= 0) {
            list.splice(idx, 1)
            writeMcpRecords(list)
          }
          const mgr = getMcpManager()
          return { ok: true, removed: name, runtime: typeof mgr?.list === 'function' ? mgr.list() : [] }
        }
        if (action === 'toggle') {
          if (idx < 0) throw new Error('未找到该 MCP 服务器：' + name)
          list[idx]!.enabled = body.enabled !== false
          writeMcpRecords(list)
          mountMcpRecord(list[idx]!)
          return { ok: true, server: list[idx] }
        }
        if (action === 'restart') {
          const mgr = getMcpManager()
          if (!mgr?.restart) throw new Error('当前运行时未挂载 MCP 管理器')
          await mgr.restart(name)
          return { ok: true, restarted: name }
        }
        if (action === 'probe') {
          const mgr = getMcpManager()
          if (!mgr?.probe) throw new Error('当前运行时未挂载 MCP 管理器')
          const result = await mgr.probe(name, AbortSignal.timeout(15_000))
          return { ok: true, probe: result }
        }
        throw new Error('未知 MCP 操作：' + action)
      })
    },
  }), 'concierge: mcp')

  return { readMcpRecords }
}

