/** 巡检的探针层：跑探针、判好坏、算状态机。**不碰任何 UI 或派票逻辑**，方便将来拆成独立 daemon。
 *
 *  设计要点（来自评审意见）：
 *  - 探针本身不经过模型：它自己判定好/坏，只有坏的时候才让执行器出场；
 *  - 报过的不重复报（open 集合），恢复时静默撤销但要留一条回执；
 *  - 熔断不是"停止上报"而是**指数退避**：连续失败越久，探测频率越低，等它慢慢恢复。
 */
import { execFile } from 'node:child_process'
import { connect } from 'node:net'

/** 一个探针。 */
export interface Probe {
  id: string
  name?: string
  type: 'http' | 'tcp' | 'command'
  url?: string
  expectStatus?: number
  host?: string
  port?: number
  command?: string
  timeoutMs?: number
}

/** 三道闸。 */
export interface ProbeGuards {
  /** 同一个探针连续失败多少轮之后进入退避（不再反复开票）。 */
  fuseAfter?: number
  /** 同一个探针报过一次之后多少秒内不重复报。 */
  cooldownSeconds?: number
  /** 一天最多开几张故障票。 */
  dailyQuota?: number
}

export interface ProbeResult { id: string; ok: boolean; ms: number; detail: string }

/** 巡检源的状态机。全部可持久化，进程重启后能接着用。 */
export interface ProbeState {
  consecutive: Record<string, number>
  /** 报过但还没恢复的探针 → 报的时间。 */
  open: Record<string, string>
  /** 最近一次开票的 thread，恢复回执写回这里（兼容旧状态）。 */
  openThread?: string
  /** 每个探针最近一次开票的 thread，部分恢复时能准确回执到对应线程。 */
  openThreads?: Record<string, string>
  /** 每个探针上次开票的毫秒时间戳，用于 cooldownSeconds 冷却抑制抖动告警。 */
  lastFired?: Record<string, number>
  /** 退避到什么时候（毫秒时间戳）；早于它的轮次直接跳过。 */
  backoffUntil?: number
  quotaDate?: string
  quotaUsed?: number
}

const SAFE_PROBE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'TMPDIR', 'SystemRoot', 'COMSPEC', 'PATHEXT'] as const

/** Minimal environment for command probes so secrets in `process.env` (API keys, Git tokens) are never exposed to shell checks. */
function probeEnv(): Record<string, string> {
  const env: Record<string, string> = { CI: '1' }
  for (const key of SAFE_PROBE_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

const clamp = (value: number | undefined, min: number, max: number, fallback: number): number => {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.max(min, Math.min(max, numeric))
}

/** 跑一个探针；任何异常都算失败，并把原因原样带出来。 */
export async function runProbe(probe: Probe, shellCwd = process.cwd()): Promise<ProbeResult> {
  const started = Date.now()
  const timeout = clamp(probe.timeoutMs, 1000, 30_000, 5000)
  const done = (ok: boolean, detail: string): ProbeResult => ({ id: probe.id, ok, ms: Date.now() - started, detail })
  if (probe.type === 'http' && probe.url) {
    try {
      const response = await fetch(probe.url, { signal: AbortSignal.timeout(timeout), redirect: 'manual' })
      const expect = typeof probe.expectStatus === 'number' && Number.isFinite(probe.expectStatus) ? probe.expectStatus : 200
      return done(response.status === expect, `HTTP ${response.status}（期望 ${expect}）`)
    } catch (error) {
      return done(false, `连不上：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (probe.type === 'tcp' && probe.host && probe.port !== undefined) {
    if (!Number.isInteger(probe.port) || probe.port < 1 || probe.port > 65535) {
      return done(false, `TCP 端口非法：${String(probe.port)}`)
    }
    return await new Promise<ProbeResult>(resolve => {
      let settled = false
      let socket: ReturnType<typeof connect> | undefined
      const finish = (ok: boolean, detail: string): void => {
        if (settled) return
        settled = true
        try { socket?.destroy() } catch { /* ignore */ }
        resolve(done(ok, detail))
      }
      try {
        socket = connect({ host: probe.host!, port: probe.port! })
        socket.setTimeout(timeout)
        socket.once('connect', () => finish(true, `TCP ${probe.host}:${probe.port} 通`))
        socket.once('timeout', () => finish(false, `TCP ${probe.host}:${probe.port} 超时`))
        socket.once('error', (error: Error) => finish(false, `TCP ${probe.host}:${probe.port} 失败：${error.message}`))
      } catch (error) {
        finish(false, `TCP ${probe.host}:${probe.port} 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }
  if (probe.type === 'command' && probe.command) {
    const isWin = process.platform === 'win32'
    const shellCmd = isWin ? (process.env.COMSPEC || 'cmd.exe') : 'sh'
    const shellArgs = isWin ? ['/d', '/s', '/c', probe.command!] : ['-c', probe.command!]
    const result = await new Promise<{ code: number; out: string }>(resolve => {
      execFile(shellCmd, shellArgs, { cwd: shellCwd, timeout, maxBuffer: 1024 * 1024, windowsHide: true, env: probeEnv() },
        (error, stdout, stderr) => {
          const out = `${stdout ?? ''}${stderr ?? ''}`.trim()
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
          resolve({ code, out: out.length > 240 ? out.slice(-240) : out })
        })
    })
    return done(result.code === 0, result.out || `退出码 ${result.code}`)
  }
  return done(false, '这个探针没配全（type + url / host+port / command）')
}

export interface ProbeVerdict {
  state: ProbeState
  /** waiting：都正常或被抑制；fired：这一轮该开票；failed：退避中/达配额。 */
  status: 'waiting' | 'fired' | 'failed'
  note: string
  /** 这一轮真正需要开票的探针（已过 open/配额）。 */
  fresh: ProbeResult[]
  /** 这轮恢复了的探针（用来写回执）。 */
  recovered: ProbeResult[]
  /** 需要写回执的 thread（曾经报过、现在全好了；兼容单线程调用方）。 */
  receiptThread?: string
  /** 本轮恢复的探针各自对应的原故障线程（含部分恢复场景）。 */
  recoveredThreads?: { thread: string; probes: ProbeResult[] }[]
}

/**
 * 状态机：给一组探针结果，算出该不该报、报哪些、灯什么颜色、要不要退避。
 * 纯函数（除了时间），不改输入，返回新的 state。
 */
export function judgeProbes(input: {
  probes: Probe[]
  results: ProbeResult[]
  state: ProbeState
  guards?: ProbeGuards
  now?: number
}): ProbeVerdict {
  const now = input.now ?? Date.now()
  const at = new Date(now).toISOString()
  const guards = input.guards ?? {}
  const fuseAfter = clamp(guards.fuseAfter, 2, 50, 5)
  const cooldownMs = clamp(guards.cooldownSeconds, 0, 86_400, 0) * 1000
  const quota = clamp(guards.dailyQuota, 1, 100, 6)
  const state: ProbeState = {
    consecutive: { ...input.state.consecutive },
    open: { ...input.state.open },
    ...input.state.openThread ? { openThread: input.state.openThread } : {},
    ...input.state.openThreads ? { openThreads: { ...input.state.openThreads } } : {},
    ...input.state.lastFired ? { lastFired: { ...input.state.lastFired } } : {},
    ...input.state.backoffUntil ? { backoffUntil: input.state.backoffUntil } : {},
    ...input.state.quotaDate ? { quotaDate: input.state.quotaDate } : {},
    ...input.state.quotaUsed !== undefined ? { quotaUsed: input.state.quotaUsed } : {},
  }
  const today = at.slice(0, 10)
  if (state.quotaDate !== today) { state.quotaDate = today; state.quotaUsed = 0 }

  const recovered: ProbeResult[] = []
  const byThread = new Map<string, ProbeResult[]>()
  // 必须在循环之前取：循环里会把恢复的探针从 open 删掉，之后再看就永远为空了
  const hadOpen = Object.keys(state.open).length > 0
  for (const result of input.results) {
    if (result.ok) {
      if (state.open[result.id]) {
        delete state.open[result.id]
        recovered.push(result)
        const thread = state.openThreads?.[result.id] ?? state.openThread
        if (thread) byThread.set(thread, [...byThread.get(thread) ?? [], result])
        if (state.openThreads) delete state.openThreads[result.id]
      }
      state.consecutive[result.id] = 0
    } else {
      state.consecutive[result.id] = (state.consecutive[result.id] ?? 0) + 1
    }
  }
  const recoveredThreads = [...byThread.entries()].map(([thread, probes]) => ({ thread, probes }))
  const failed = input.results.filter(result => !result.ok)
  // 之前报过、现在全部恢复：给原线程留一条回执，然后清掉退避
  if (!failed.length) {
    const receiptThread = hadOpen && state.openThread ? state.openThread : recoveredThreads[0]?.thread
    delete state.openThread
    delete state.openThreads
    delete state.backoffUntil
    return { state, status: 'waiting', note: `${input.probes.length} 个探针都正常`, fresh: [], recovered,
      ...receiptThread ? { receiptThread } : {}, ...recoveredThreads.length ? { recoveredThreads } : {} }
  }
  // 先找真正新出现、未熔断、且不在冷却期内的故障：不能因为另一个探针已经熔断就把新故障静默吞掉。
  const inCooldown = (id: string): boolean => {
    if (cooldownMs <= 0) return false
    const last = state.lastFired?.[id]
    return typeof last === 'number' && Number.isFinite(last) && now - last < cooldownMs
  }
  const fresh = failed.filter(result =>
    !state.open[result.id] && (state.consecutive[result.id] ?? 0) < fuseAfter && !inCooldown(result.id))
  if (fresh.length) {
    if ((state.quotaUsed ?? 0) >= quota) {
      return { state, status: 'failed', fresh: [], recovered,
        ...recoveredThreads.length ? { recoveredThreads } : {},
        note: `今天已经开过 ${quota} 张故障票，达日配额` }
    }
    state.lastFired = { ...(state.lastFired ?? {}) }
    for (const result of fresh) {
      state.open[result.id] = at
      state.lastFired[result.id] = now
    }
    state.quotaUsed = (state.quotaUsed ?? 0) + 1
    return { state, status: 'fired', fresh, recovered,
      ...recoveredThreads.length ? { recoveredThreads } : {},
      note: `报了 ${fresh.length} 个异常（今天第 ${state.quotaUsed} 张）` }
  }
  const fused = failed.filter(result => (state.consecutive[result.id] ?? 0) >= fuseAfter)
  if (fused.length) {
    // 指数退避：失败越久，下一次探测越晚（最多 30 分钟），别给濒死服务加压
    const worst = Math.max(...fused.map(result => state.consecutive[result.id] ?? fuseAfter))
    const backoff = Math.min(30 * 60_000, 60_000 * Math.pow(2, clamp(worst - fuseAfter, 0, 10, 0)))
    state.backoffUntil = now + backoff
    return { state, status: 'failed', fresh: [], recovered,
      ...recoveredThreads.length ? { recoveredThreads } : {},
      note: `退避：${fused.map(result => result.id).join('、')} 连续失败 ≥${fuseAfter} 轮，${Math.round(backoff / 60_000)} 分钟后再探` }
  }
  const cooled = failed.filter(result => !state.open[result.id] && inCooldown(result.id))
  return { state, status: 'waiting', fresh: [], recovered,
    ...recoveredThreads.length ? { recoveredThreads } : {},
    note: cooled.length
      ? `${failed.length} 个探针异常（冷却抑制中，${Math.round(cooldownMs / 1000)} 秒内不重复开票）`
      : `${failed.length} 个探针异常（已报过，等恢复）` }
}
