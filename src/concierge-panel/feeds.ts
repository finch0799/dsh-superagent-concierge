/** External feeds (RSS, dependency CVE/KEV/OSV scanning, deterministic health probes) and `/concierge/feed`. */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Request as InboxRequest } from '../concierge-lines.ts'
import { judgeProbes, runProbe, type Probe, type ProbeResult } from '../concierge-probe.ts'
import { cronNext } from '../infra/cron.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { cronChecked, feedDue } from './pure.ts'
import type { SchedulesApi } from './schedules.ts'
import type { CveHit, Feed, Inventory, PackageRef, PendingHistoryItem, Store } from './types.ts'

export function registerFeeds(panel: PanelContext, schedules: SchedulesApi) {
  const {
    ctx, sender, stateDir, bumpStateRev,
    writeJsonAtomic, readStore, appendReply, dispatchIn,
    queueDispatchFast, postFreshness,
  } = panel
  const { enqueuePendingHistory } = schedules
  const feedResetVersions = new Map<string, number>()

  // ── 外部信息源（RSS）：抓到期号就替人发一条消息 ──
  const feedFile = join(stateDir, 'concierge-feeds.json')
  const feedTicks = { at: 0, fired: 0 }
  const readFeeds = (): Feed[] => {
    if (!existsSync(feedFile)) return []
    try {
      const raw = JSON.parse(readFileSync(feedFile, 'utf8')) as { feeds?: Feed[] }
      return (raw.feeds ?? []).filter(item => item && typeof item.id === 'string').map(item => ({
        ...item, seen: Array.isArray(item.seen) ? item.seen : [], seenLinks: Array.isArray(item.seenLinks) ? item.seenLinks : [] }))
    } catch { return [] }
  }
  const writeFeeds = (list: Feed[]): void => {
    writeJsonAtomic(feedFile, { feeds: list })
  }
  const decodeEntities = (text: string): string => text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  const stripTags = (html: string): string => html
    .replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  /** RSS 里一期一条：标题是日期，`content:encoded` 里是整页 HTML，所以不必再抓期号页。 */
  const parseIssue = (xml: string): { id: string; date: string; title: string; items: { text: string; links: string[] }[] }[] => {
    const out: { id: string; date: string; title: string; items: { text: string; links: string[] }[] }[] = []
    for (const block of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const body = block[1] ?? ''
      const pick = (tag: string): string => {
        const hit = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(body)
        return hit ? hit[1]!.trim() : ''
      }
      const link = pick('link') || pick('guid')
      const date = pick('title')
      const content = /<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/.exec(body)?.[1] ?? ''
      const html = decodeEntities(content.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, ''))
      const items: { text: string; links: string[] }[] = []
      for (const para of html.matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
        const inner = para[2] ?? ''
        const text = stripTags(inner)
        // 只认带 "#N" 编号的条目；"视频版：…" 这类导航自然被丢掉
        if (!/#\d+\s*$/.test(text)) continue
        const links = [...inner.matchAll(/href="([^"]+)"/g)].map(hit => hit[1]!).filter(url => !url.includes('juya.uk'))
        if (!links.length) continue
        items.push({ text: text.replace(/\s*↗?\s*#\d+\s*$/, '').trim(), links: [...new Set(links)] })
      }
      if (link) out.push({ id: link, date: date || link, title: date || link, items })
    }
    return out
  }
  /** 链接归一化：去掉 utm/fbclid/spm 这类跟踪参数和锚点，否则同一个页面换个分享参数就会被当成新条目。 */
  const canonicalLink = (url: string): string => {
    try {
      const parsed = new URL(url)
      for (const key of [...parsed.searchParams.keys()]) {
        if (/^(utm_|fbclid$|gclid$|spm$|ref$|ref_src$|share_|from$)/i.test(key)) parsed.searchParams.delete(key)
      }
      parsed.hash = ''
      return parsed.toString().replace(/\/$/, '')
    } catch { return url }
  }
  // ── 依赖盘点 + CVE 硬匹配 ──
  // 确定性优先：只看直接依赖（人能升级的那部分），版本取自 lockfile；查 OSV 是按"包+版本"精确问，
  // 绝不搜关键词（NVD 搜 nginx 会返回 2009 年的东西，等于没有）。
  const kevFile = join(stateDir, 'concierge-kev.json')
  let kevCache: { at: number; ids: Set<string> } | undefined
  /** CISA KEV（已知被利用）名单，本地缓存一天。 */
  const kevIds = async (): Promise<Set<string>> => {
    if (kevCache && Date.now() - kevCache.at < 86_400_000) return kevCache.ids
    const ids = new Set<string>()
    try {
      if (existsSync(kevFile) && Date.now() - statSync(kevFile).mtimeMs < 86_400_000) {
        const cached = JSON.parse(readFileSync(kevFile, 'utf8')) as { vulnerabilities?: { cveID?: string }[] }
        for (const item of cached.vulnerabilities ?? []) if (item.cveID) ids.add(item.cveID)
      } else {
        const response = await fetch('https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
          { signal: AbortSignal.timeout(20_000) })
        if (response.ok) {
          const text = await response.text()
          writeFileSync(kevFile, text)
          const body = JSON.parse(text) as { vulnerabilities?: { cveID?: string }[] }
          for (const item of body.vulnerabilities ?? []) if (item.cveID) ids.add(item.cveID)
        }
      }
    } catch { /* 拿不到就当没有 KEV 信息，不影响其他判断 */ }
    kevCache = { at: Date.now(), ids }
    return ids
  }
  /** 目录里所有清单文件；跳过 node_modules / tmp / dist / build / .git（跨平台路径分隔符安全）。 */
  const manifestFiles = (dir: string): string[] => {
    const out: string[] = []
    const skip = /(^|\/)(node_modules|tmp|dist|build|\.git|target)(\/|$)/
    const walk = (base: string, depth: number): void => {
      if (depth > 3) return
      let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[]
      try { entries = readdirSync(base, { withFileTypes: true }) as unknown as typeof entries } catch { return }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(base, entry.name)
        const rel = relative(dir, full).replace(/\\/g, '/')
        if (skip.test(rel)) continue
        if (entry.isDirectory()) { walk(full, depth + 1); continue }
        if (/^(package\.json|package-lock\.json|pnpm-lock\.yaml|pom\.xml|nginx\.conf|requirements\.txt)$/.test(entry.name)) out.push(full)
      }
    }
    if (!existsSync(dir)) return out
    walk(dir, 0)
    return out
  }
  /** 一个 npm 项目的直接依赖 → 锁定版本。 */
  const lockVersions = (projectDir: string): Map<string, string> => {
    const map = new Map<string, string>()
    const lockFile = join(projectDir, 'package-lock.json')
    if (existsSync(lockFile)) {
      try {
        const lock = JSON.parse(readFileSync(lockFile, 'utf8')) as {
          packages?: Record<string, { version?: string }>
          dependencies?: Record<string, { version?: string }> }
        for (const [key, value] of Object.entries(lock.packages ?? {})) {
          const name = key.replace(/^.*node_modules\//, '')
          if (name && value?.version) map.set(name, String(value.version))
        }
        for (const [name, value] of Object.entries(lock.dependencies ?? {})) {
          if (!map.has(name) && value?.version) map.set(name, String(value.version))
        }
      } catch { /* 坏 lockfile 就退回 package.json 的范围 */ }
    }
    const pnpm = join(projectDir, 'pnpm-lock.yaml')
    if (existsSync(pnpm)) {
      let text = ''
      try { text = readFileSync(pnpm, 'utf8') } catch { text = '' }
      // pnpm v9 的 importers 块：specifier 下面跟一行 version
      for (const hit of text.matchAll(/(?:^|\n)\s+(?:'|")?((?:@[\w.-]+\/)?[\w.-]+)(?:'|")?:\s*\n\s+specifier:[^\n]*\n\s+version:\s*([^\s(]+)/g)) {
        map.set(hit[1]!, hit[2]!)
      }
    }
    return map
  }
  /** 盘点一个目录：直接依赖 + 认得但没版本号的组件。 */
  const inventory = (dir: string): Inventory => {
    const packages: PackageRef[] = []
    const unknown: { name: string; where: string }[] = []
    const notes: string[] = []
    const files = manifestFiles(dir)
    for (const file of files.filter(item => item.endsWith('package.json'))) {
      let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
      try { pkg = JSON.parse(readFileSync(file, 'utf8')) as typeof pkg } catch { continue }
      const project = relative(dir, dirname(file)) || '.'
      const locked = lockVersions(dirname(file))
      for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
        const version = locked.get(name) ?? spec.replace(/^[\^~>=<\s]+/, '')
        if (!version || /^[*x]$|latest/i.test(version)) { unknown.push({ name, where: `${project}/package.json` }); continue }
        packages.push({ ecosystem: 'npm', name, version, project, dev: false })
      }
      for (const [name, spec] of Object.entries(pkg.devDependencies ?? {})) {
        const version = locked.get(name) ?? spec.replace(/^[\^~>=<\s]+/, '')
        if (!version || /^[*x]$|latest/i.test(version)) { unknown.push({ name, where: `${project}/package.json` }); continue }
        packages.push({ ecosystem: 'npm', name, version, project, dev: true })
      }
    }
    for (const file of files.filter(item => item.endsWith('pom.xml'))) {
      let xml = ''
      try { xml = readFileSync(file, 'utf8') } catch { continue }
      const project = relative(dir, dirname(file)) || '.'
      const props = new Map<string, string>()
      for (const hit of xml.matchAll(/<([\w.-]+)>([^<>$]{1,120})<\/\1>/g)) props.set(hit[1]!, hit[2]!.trim())
      for (const block of xml.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
        const body = block[1] ?? ''
        const group = /<groupId>([^<]+)<\/groupId>/.exec(body)?.[1]
        const artifact = /<artifactId>([^<]+)<\/artifactId>/.exec(body)?.[1]
        if (!group || !artifact) continue
        const rawVersion = /<version>([^<]+)<\/version>/.exec(body)?.[1]?.trim()
        const version = rawVersion?.startsWith('${') ? props.get(rawVersion.slice(2, -1).trim()) : rawVersion
        const scope = /<scope>([^<]+)<\/scope>/.exec(body)?.[1]
        if (!version || version.includes('${')) { unknown.push({ name: `${group}:${artifact}`, where: `${project}/pom.xml` }); continue }
        packages.push({ ecosystem: 'Maven', name: `${group}:${artifact}`, version, project, dev: scope === 'test' })
      }
    }
    if (files.some(item => item.endsWith('nginx.conf'))) unknown.push({ name: 'nginx', where: 'nginx.conf（有配置，读不到版本号）' })
    if (files.some(item => item.endsWith('requirements.txt'))) notes.push('requirements.txt 还没解析（Python 项目暂未盘点）')
    return { at: new Date().toISOString(), dir, packages, unknown, notes }
  }
  /** OSV 详情本地缓存：id → 详情。冷启动慢一次，之后增量巡检只查新出现的 ID。 */
  const osvCacheFile = join(stateDir, 'concierge-osv-cache.json')
  let osvCache: Map<string, { severity: string; summary: string; cves: string[]; at: number }> | undefined
  const osvDetails = (): Map<string, { severity: string; summary: string; cves: string[]; at: number }> => {
    if (osvCache) return osvCache
    const map = new Map<string, { severity: string; summary: string; cves: string[]; at: number }>()
    try {
      if (existsSync(osvCacheFile)) {
        const raw = JSON.parse(readFileSync(osvCacheFile, 'utf8')) as Record<string, { severity: string; summary: string; cves: string[]; at: number }>
        for (const [id, value] of Object.entries(raw)) map.set(id, value)
      }
    } catch { /* 缓存坏了就重建 */ }
    osvCache = map
    return map
  }
  const saveOsvDetails = (): void => {
    if (!osvCache) return
    try {
      const out: Record<string, unknown> = {}
      // 只留最近 3000 条，别让缓存无限长
      const entries = [...osvCache.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 3000)
      for (const [id, value] of entries) out[id] = value
      writeJsonAtomic(osvCacheFile, out, 0)
    } catch { /* 写不进去下次再试 */ }
  }
  /** 按包+版本问 OSV；只留下 high/critical 或被野外利用的。
   *  `already` 里的漏洞 ID 在**拉详情之前**就剔掉——否则每轮都要重新查一遍、还被迫截断。 */
  const osvHits = async (packages: PackageRef[], already: Set<string>): Promise<{ hits: CveHit[]; notes: string[] }> => {
    const hits: CveHit[] = []
    const notes: string[] = []
    const kev = await kevIds()
    const cache = osvDetails()
    let fetched = 0
    const needDetail: { pkg: PackageRef; id: string }[] = []
    for (let offset = 0; offset < packages.length; offset += 100) {
      const slice = packages.slice(offset, offset + 100)
      let results: { vulns?: { id: string }[] }[] = []
      try {
        const response = await fetch('https://api.osv.dev/v1/querybatch', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ queries: slice.map(item => ({ package: { name: item.name, ecosystem: item.ecosystem }, version: item.version })) }) })
        if (!response.ok) throw new Error(`OSV HTTP ${response.status}`)
        results = ((await response.json()) as { results?: typeof results }).results ?? []
      } catch (error) {
        notes.push(`OSV 查询失败：${error instanceof Error ? error.message : String(error)}`)
        break
      }
      results.forEach((result, index) => {
        const pkg = slice[index]!
        for (const vuln of result?.vulns ?? []) {
          if (!vuln.id || already.has(vuln.id)) continue
          // 按「包+版本+漏洞ID」去重，不按漏洞 ID 吃掉同仓里其他受影响的包；详情拉取下面按 vuln.id 独立去重。
          if (needDetail.some(item => item.id === vuln.id && item.pkg.name === pkg.name && item.pkg.version === pkg.version && item.pkg.project === pkg.project)) continue
          needDetail.push({ pkg, id: vuln.id })
        }
      })
    }
    // 详情：本地缓存优先，剩下的按 vuln.id 去重后 6 路并发拉
    const missingIds = [...new Set(needDetail.map(item => item.id).filter(id => !cache.has(id)))]
    const queue = [...missingIds]
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const vulnId = queue.shift()!
        try {
          const detail = await (await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(vulnId)}`,
            { signal: AbortSignal.timeout(15_000) })).json() as {
            summary?: string; aliases?: string[]; database_specific?: { severity?: string } }
          cache.set(vulnId, {
            severity: (detail.database_specific?.severity ?? '').toUpperCase(),
            summary: (detail.summary ?? '').slice(0, 160),
            cves: (detail.aliases ?? []).filter(alias => alias.startsWith('CVE-')),
            at: Date.now(),
          })
          fetched++
        } catch { /* 单条失败不影响其余 */ }
      }
    })
    await Promise.all(workers)
    if (fetched) saveOsvDetails()
    for (const item of needDetail) {
      const detail = cache.get(item.id)
      if (!detail) continue
      const exploited = detail.cves.some(cve => kev.has(cve))
      if (!exploited && !['HIGH', 'CRITICAL'].includes(detail.severity)) continue
      hits.push({ package: item.pkg.name, version: item.pkg.version, project: item.pkg.project,
        id: detail.cves[0] ?? item.id, osvId: item.id, severity: detail.severity || 'UNKNOWN', summary: detail.summary,
        exploited, url: `https://osv.dev/vulnerability/${item.id}`, source: 'osv' })
    }
    if (needDetail.length) notes.push(`这轮过了一遍 ${needDetail.length} 个新漏洞（详情新拉 ${fetched} 个，其余走缓存）`)
    return { hits, notes }
  }
  /** 测试用的注入：塞进匹配结果，但**同样要先过硬匹配**——不在盘点清单里的产品一律丢掉，
   *  这样它才能证明"无关的会静默消失"，而不是绕过规则。 */
  const injectedHits = (inv: Inventory): CveHit[] => {
    const file = join(stateDir, 'concierge-cve-inject.json')
    if (!existsSync(file)) return []
    try {
      const names = new Set(inv.packages.map(item => item.name.toLowerCase()))
      const components = new Set(inv.unknown.map(item => item.name.toLowerCase()))
      const list = JSON.parse(readFileSync(file, 'utf8')) as (Partial<CveHit> & { always?: boolean })[]
      return list
        .filter(item => item.package && item.id)
        .filter(item => {
          const key = String(item.package).toLowerCase()
          // always 只给"盘点里认不出精确版本的产品"用（例如 nginx），其余必须真的在清单里
          return item.always === true || names.has(key) || components.has(key)
        })
        .map(item => ({
          package: String(item.package), version: String(item.version ?? '?'), project: String(item.project ?? 'inject'),
          id: String(item.id), severity: String(item.severity ?? 'HIGH').toUpperCase(), summary: String(item.summary ?? '（注入的测试条目）'),
          exploited: item.exploited === true, url: String(item.url ?? ''), source: 'inject' as const,
        }))
    } catch { return [] }
  }

  /** 拼给执行器的那段话：条目清单 + 明确的取舍标准 + 输出格式。 */
  const composeDigest = (feed: Feed, issue: { date: string; items: { text: string; links: string[] }[] }, items: { text: string; links: string[] }[]): string => {
    const lines = items.map((item, index) => `${index + 1}. ${item.text} — ${item.links[0]}`)
    return [
      `${feed.name} ${issue.date} 已更新，这一期一共 ${issue.items.length} 条，下面列出 ${items.length} 条。`,
      '',
      '只挑跟我相关的 2 到 4 条，其余一条都不要提。判断标准：',
      '- 优先挑选实用性强的内容：AI 模型与工具更新、可自托管的开源组件、可直接落地的接口或工程实践（并结合我的全局规则）。',
      '- 我不关心：融资、股价、财报、资本支出、人事变动，以及只有名字、没有可用信息的小模型。',
      '',
      '输出不超过 12 行中文，每条一行：一句话核心 ＋ 一句「为什么跟我有关」＋ 原链。不要写前言，不要写"以下是"。',
      '只输出那几行。不要附加选取理由、内部核对说明、备选清单、也不要写"无需改代码/无 PR"这类交付说明。',
      '如果一条都不相关，就只回一句「今天没有值得看的」。',
      '',
      ...lines,
    ].join('\n')
  }
  /** 巡检：跑探针 → 交给状态机判 → 该报就派一张票，该退避就退避，恢复了就在原线程留回执。
   *  探针的判定与状态机在 `concierge-probe.ts`，这里只负责"派票"和"写回执"这两件宿主的事。 */
  const pollProbe = async (feed: Feed, value: Store): Promise<boolean> => {
    const probes = feed.probes ?? []
    if (!probes.length) throw new Error('这个巡检源没有配 probes')
    const results: ProbeResult[] = []
    for (const probe of probes) results.push(await runProbe(probe, stateDir))
    feed.probeResults = results
    feed.lastAt = new Date().toISOString()
    const verdict = judgeProbes({ probes, results, state: feed.probeState ?? { consecutive: {}, open: {} }, guards: feed.guards })
    feed.probeState = verdict.state
    feed.status = verdict.status === 'fired' ? 'fired' : verdict.status === 'failed' ? 'failed' : 'waiting'
    feed.note = verdict.note
    // 恢复了（含部分恢复）：不在群里刷屏，只把回执补在原故障票那条线程里
    const receipts = verdict.recoveredThreads?.length
      ? verdict.recoveredThreads
      : verdict.receiptThread ? [{ thread: verdict.receiptThread, probes: verdict.recovered }] : []
    for (const item of receipts) {
      try {
        const names = item.probes.length ? item.probes.map(p => `${p.id} 正常`).join('，') : results.map(r => `${r.id} ${r.ok ? '正常' : '仍异常'}`).join('，')
        appendReply({ id: `probe-recovered-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, conversation: feed.channelId,
          thread: item.thread, kind: 'reply', ticket: null,
          text: `✅ ${feed.name} 已恢复：${names}`,
          at: new Date().toISOString() }, feed.channelId)
      } catch { /* 写不进去下次再说 */ }
    }
    if (verdict.status !== 'fired' || !verdict.fresh.length) return false
    const channel = value.channels.find(item => item.id === feed.channelId)
    if (!channel) throw new Error('这个源指向的会话不存在')
    const workspace = value.workspaces.find(item => item.id === channel.workspaceId)
    const roles = (feed.roleIds ?? []).map(id => value.roles.find(role => role.id === id))
      .filter((role): role is NonNullable<typeof role> => Boolean(role))
    const lines = verdict.fresh.map((result, index) => {
      const probe = probes.find(item => item.id === result.id)
      return `${index + 1}. ${probe?.name ?? result.id}（${probe?.type ?? '?'}）→ ${result.detail}`
    })
    const digest = [
      `${feed.name} 有 ${verdict.fresh.length} 个探针不正常：`,
      '',
      ...lines,
      '',
      '请只做只读诊断：判断最可能的原因，给出该先查什么（一句一步，最多三步）。',
      '不要重启、不要删改任何文件、不要动数据库；要动手先说明再等我确认。',
      '输出不超过 10 行中文。',
    ].join('\n')
    const stamp = Date.now().toString(36)
    const header = [
      workspace ? `[工作区 ${workspace.name} · ${workspace.dir}]` : '',
      `[${feed.name}]`,
    ].filter(Boolean).join('')
    let thread = ''
    for (const [index, role] of (roles.length ? roles : [undefined]).entries()) {
      const id = `probe-${stamp}-${index}${Math.random().toString(36).slice(2, 6)}`
      thread = `probe-${id.slice(-6)}`
      const rules = role?.prompt ? `\n[这个角色的规矩] ${role.prompt}` : ''
      const request = { id, conversation: channel.id, thread, from: sender,
        text: `${header}${rules}\n${digest}`, display: `${feed.name} ${verdict.fresh.length} 个探针异常`, scheduled: feed.name,
        at: new Date().toISOString(), ...role ? { role: role.id } : {} }
      queueDispatchFast(thread, () => dispatchIn(request))
    }
    // 记住每个探针对应的故障线程：将来部分或全部恢复时都能准确回执到原 thread 里
    if (thread) {
      const openThreads = { ...(verdict.state.openThreads ?? {}) }
      for (const hit of verdict.fresh) openThreads[hit.id] = thread
      feed.probeState = { ...verdict.state, openThread: thread, openThreads }
    }
    return true
  }  /** 异步抓取/探针返回前再次确认源仍存在且处于启用状态，防止用户删除或停用后仍发出幽灵工单。 */
  const isFeedStillActive = (id: string): boolean => {
    try {
      const live = readFeeds().find(item => item.id === id)
      return Boolean(live && live.enabled)
    } catch { return false }
  }
  /** CVE 源：盘一遍依赖 → 按包+版本问 OSV → 只留 high/critical 或已被野外利用的。
   *  没有命中就**什么都不发**（这才是巡检该有的样子），有命中才开一张票。 */
  const pollCve = async (feed: Feed, value: Store): Promise<boolean> => {
    const dir = feed.repoDir ?? ''
    if (!dir || !existsSync(dir)) throw new Error('这个 CVE 源没有配 repoDir，或者目录不存在')
    const inv = inventory(dir)
    const already = new Set(feed.seenLinks)
    const { hits, notes } = await osvHits(inv.packages, already)
    if (!isFeedStillActive(feed.id)) return false
    // 已报过的漏洞不重复报；注入的条目始终参与（测试用）
    const fresh = [...hits, ...injectedHits(inv)].filter(hit => !already.has(hit.id))
    const keep = fresh.filter(hit => hit.exploited || ['HIGH', 'CRITICAL'].includes(hit.severity.toUpperCase()))
    const at = new Date().toISOString()
    feed.lastAt = at
    if (!keep.length) {
      feed.status = 'waiting'
      feed.note = `扫了 ${inv.packages.length} 个直接依赖（${inv.unknown.length} 个没版本号），没有新出现的高危`
      if (notes.length) feed.note += `；${notes[0]}`
      return false
    }
    const channel = value.channels.find(item => item.id === feed.channelId)
    if (!channel) throw new Error('这个源指向的会话不存在')
    const workspace = value.workspaces.find(item => item.id === channel.workspaceId)
    const roles = (feed.roleIds ?? []).map(id => value.roles.find(role => role.id === id))
      .filter((role): role is NonNullable<typeof role> => Boolean(role))
    const lines = keep.slice(0, 12).map((hit, index) =>
      `${index + 1}. ${hit.package} ${hit.version}（${hit.project}）→ ${hit.id} [${hit.severity}]${hit.exploited ? ' ⚠ 已在野外被利用' : ''}\n   ${hit.summary}\n   ${hit.url || ''}`)
    const digest = [
      `${feed.name} 扫到 ${keep.length} 条需要处理的高危漏洞（盘点 ${inv.packages.length} 个直接依赖${inv.unknown.length ? `，另有 ${inv.unknown.length} 个认不出精确版本` : ''}）。`,
      '',
      '请只做这件事：判断哪些**真的影响这个项目**，给出升级建议（升到哪个版本），并标出该先做哪一个。',
      '- 已标「已在野外被利用」的排最前；devDependencies 里、且不进生产包的往后排。',
      '- 不要改代码，不要动 lockfile，除非我明确让你升。',
      '',
      '输出不超过 12 行中文，每条一行：`包名 版本 → 建议版本` ＋ 一句影响面 ＋ 一句为什么该先做它。没有值得现在就做的，就只回一句「这些都可以缓」。',
      '',
      ...lines,
      ...inv.unknown.length ? ['', `认不出精确版本、没法硬匹配的：${inv.unknown.slice(0, 8).map(item => `${item.name}（${item.where}）`).join('、')}`] : [],
    ].join('\n')
    const stamp = Date.now().toString(36)
    const header = [
      workspace ? `[工作区 ${workspace.name} · ${workspace.dir}]` : '',
      `[${feed.name}]`,
    ].filter(Boolean).join('')
    for (const [index, role] of (roles.length ? roles : [undefined]).entries()) {
      const id = `cve-${stamp}-${index}${Math.random().toString(36).slice(2, 6)}`
      const cveThread = `cve-${id.slice(-6)}`
      const cacheAt = ((): number => {
        try { return statSync(join(stateDir, 'concierge-osv-cache.json')).mtimeMs } catch { return Date.now() }
      })()
      postFreshness(channel.id, cveThread, [{ label: 'CVE 数据库', at: cacheAt, staleAfterHours: 24 }])

      const thread = `cve-${id.slice(-6)}`
      const rules = role?.prompt ? `\n[这个角色的规矩] ${role.prompt}` : ''
      const request = { id, conversation: channel.id, thread, from: sender,
        text: `${header}${rules}\n${digest}`, display: `${feed.name} ${keep.length} 条高危`, scheduled: feed.name,
        at: new Date().toISOString(), ...role ? { role: role.id } : {} }
      queueDispatchFast(thread, () => dispatchIn(request))
    }
    // 同时记录 CVE ID 与 OSV ID（如 GHSA-*），让下一轮 osvHits 在拉详情前就能直接跳过已报漏洞。
    const seenIds = keep.flatMap(hit => hit.osvId && hit.osvId !== hit.id ? [hit.id, hit.osvId] : [hit.id])
    feed.seenLinks = [...new Set([...feed.seenLinks, ...seenIds])].slice(-800)
    feed.status = 'fired'
    feed.note = `报了 ${keep.length} 条高危`
    return true
  }
  /** 抓一个源；有新的一期就派一条消息出去。第一次抓只发最新一期，避免把历史十期一次泼出来。 */
  const pollFeed = async (feed: Feed, value: Store): Promise<boolean> => {
    if (feed.kind === 'probe') return pollProbe(feed, value)
    if (feed.kind === 'cve') return pollCve(feed, value)
    const response = await fetch(feed.url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })
    if (!isFeedStillActive(feed.id)) return false
    if (!response.ok) throw new Error(`拉取失败 HTTP ${response.status}`)
    const xml = await response.text()
    const issues = parseIssue(xml)
    if (!issues.length) throw new Error('这个 RSS 里没有认得出的期号')
    const seen = new Set(feed.seen.map(canonicalLink))
    const fresh = issues.filter(issue => !seen.has(canonicalLink(issue.id)))
    const at = new Date().toISOString()
    if (!fresh.length) {
      feed.status = 'waiting'
      feed.lastAt = at
      feed.note = `最新一期 ${issues[0]!.date} 已经发过了`
      return false
    }
    // 历史任务绝不自动挤压：仅当最新一期确实新鲜（≤36 小时内）才自动派发；
    // 其余离线积压旧刊（或连最新一期都已过期的旧刊）转入「历史待确认」，由人决定是否执行或忽略。
    const STALE_HOURS = 36
    const ageHoursOf = (issue: { date: string }): number => {
      const ms = Date.parse(String(issue.date ?? ''))
      if (Number.isNaN(ms)) return 0
      return Math.max(0, (Date.now() - ms) / 3_600_000)
    }
    const buildRequests = (issue: typeof issues[number], items: typeof issues[number]['items']): InboxRequest[] => {
      const channel = value.channels.find(item => item.id === feed.channelId)
      if (!channel) throw new Error('这个源指向的会话不存在')
      const workspace = value.workspaces.find(item => item.id === channel.workspaceId)
      const roles = (feed.roleIds ?? []).map(id => value.roles.find(role => role.id === id))
        .filter((role): role is NonNullable<typeof role> => Boolean(role))
      const header = [
        workspace ? `[工作区 ${workspace.name} · ${workspace.dir}]` : '',
        `[${feed.name}]`,
      ].filter(Boolean).join('')
      const digest = composeDigest(feed, issue, items)
      const stamp = Date.now().toString(36)
      return (roles.length ? roles : [undefined]).map((role, index) => {
        const id = `feed-${stamp}-${index}${Math.random().toString(36).slice(2, 6)}`
        const thread = `feed-${id.slice(-6)}`
        const rules = role?.prompt ? `\n[这个角色的规矩] ${role.prompt}` : ''
        const req = {
          id, conversation: channel.id, thread, from: sender,
          text: `${header}${rules}\n${digest}`, display: `${feed.name} ${issue.date}`, scheduled: feed.name,
          at: new Date().toISOString(), ...role ? { role: role.id } : {},
        }
        return req as InboxRequest
      })
    }
    const firstAge = ageHoursOf(fresh[0]!)
    const autoList = firstAge <= STALE_HOURS ? [fresh[0]!] : []
    const deferredList = firstAge <= STALE_HOURS ? fresh.slice(1, 11) : fresh.slice(0, 10)
    const reported = new Set(feed.seenLinks.map(canonicalLink))
    let fired = false
    for (const issue of autoList) {
      const items = issue.items.filter(item => !reported.has(canonicalLink(item.links[0]!))).slice(0, Math.max(1, feed.maxItems ?? 30))
      if (!items.length) continue
      const requests = buildRequests(issue, items)
      for (const request of requests) {
        const thread = String(request.thread)
        postFreshness(String(request.conversation), thread, [{ label: `早报《${issue.title ?? feed.name}》`,
          at: Date.parse(String(issue.date ?? '')) || Date.now(), staleAfterHours: 36 }])
        queueDispatchFast(thread, () => dispatchIn(request))
        fired = true
      }
      for (const item of issue.items) if (item.links[0]) reported.add(canonicalLink(item.links[0]!))
      feed.lastIssue = issue.date
      feed.status = 'fired'
      feed.note = deferredList.length > 0
        ? `发了 ${issue.date}，${items.length} 条（另有 ${deferredList.length} 期历史旧刊待你确认）`
        : `发了 ${issue.date}，${items.length} 条`
    }
    if (deferredList.length > 0) {
      const pendingItems: PendingHistoryItem[] = []
      for (const issue of deferredList) {
        const items = issue.items.filter(item => !reported.has(canonicalLink(item.links[0]!))).slice(0, Math.max(1, feed.maxItems ?? 30))
        if (!items.length) continue
        pendingItems.push({
          id: `hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          key: `rss:${feed.id}:${canonicalLink(issue.id)}`,
          kind: 'rss',
          sourceName: feed.name,
          channelId: feed.channelId,
          title: `${feed.name} ${issue.date}`,
          date: issue.date,
          itemCount: items.length,
          ageHours: Math.round(ageHoursOf(issue)),
          createdAt: at,
          requests: buildRequests(issue, items),
        })
      }
      enqueuePendingHistory(pendingItems)
      if (!fired) {
        feed.status = 'waiting'
        feed.note = `发现 ${pendingItems.length} 期历史旧刊未自动执行，已转入待确认`
      }
    }
    feed.lastAt = at
    feed.seenLinks = [...reported].slice(-800)
    // 第一次抓把所有历史期号都记下来，之后不会再翻旧账
    feed.seen = [...new Set([...feed.seen.map(canonicalLink), ...issues.map(issue => canonicalLink(issue.id))])].slice(-200)
    return fired
  }
  /** 正在抓的源：抓取是异步的，两个 poll 撞在一起会各发一遍（seen 要等抓完才落盘）。 */
  const polling = new Set<string>()
  const pollFeeds = (force = false): void => {
    let list: Feed[]
    try { list = readFeeds() } catch { return }
    feedTicks.at = Date.now()
    if (!list.length) return
    let value: Store
    try { value = readStore() } catch { return }
    let changed = false
    for (const feed of list) {
      if (!feed.enabled) continue
      if (polling.has(feed.id)) continue
      // 退避中：这一轮直接跳过，别给快要恢复的服务加压
      if (!force && feed.probeState?.backoffUntil && Date.now() < feed.probeState.backoffUntil) continue
      // 手动 poll 绕过间隔（想立刻看结果时用），定时的那一跳照旧守间隔
      if (!force && !feedDue(feed)) continue
      changed = true
      polling.add(feed.id)
      const resetVer = feedResetVersions.get(feed.id) ?? 0
      const snapshot = { ...feed }
      const started = new Date().toISOString()
      snapshot.lastAt = started
      feed.lastAt = started
      void pollFeed(snapshot, value).catch(error => {
        snapshot.status = 'failed'
        snapshot.note = error instanceof Error ? error.message : String(error)
        snapshot.lastAt = new Date().toISOString()
      }).finally(() => {
        polling.delete(feed.id)
        if ((feedResetVersions.get(feed.id) ?? 0) !== resetVer) return
        try {
          // 重读最新配置，只回写该源的运行态字段，绝不拿旧列表覆盖并发增/删/改的订阅源。
          const freshList = readFeeds()
          const target = freshList.find(item => item.id === snapshot.id)
          if (!target) return
          target.lastAt = snapshot.lastAt
          target.lastIssue = snapshot.lastIssue
          target.status = snapshot.status
          target.note = snapshot.note
          target.seen = snapshot.seen
          target.seenLinks = snapshot.seenLinks
          target.probeState = snapshot.probeState
          target.probeResults = snapshot.probeResults
          writeFeeds(freshList)
          bumpStateRev()
        } catch { /* 下一轮再说 */ }
      })
    }
    if (changed) { try { writeFeeds(list) } catch { /* ignore */ } }
  }

  // 订阅源自己一跳：抓取是网络活儿，别和 15 秒的调度器挤在一起
  ctx.effect(() => {
    const timer = setInterval(pollFeeds, 60_000)
    const first = setTimeout(pollFeeds, 8_000)
    return () => { clearInterval(timer); clearTimeout(first) }
  }, 'concierge: feeds')

  // ── 外部信息源 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/feed',
    handler: async (req, res) => {
      if (req.method === 'GET') { if (!guard(req, res, false)) return; json(res, { file: feedFile, feeds: readFeeds() }); return }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async rawBody => {
        const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>
        const action = String(body.action ?? 'list')
        const list = readFeeds()
        if (action === 'poll') { pollFeeds(true); return { polled: true, at: feedTicks.at } }
        if (action === 'add') {
          const kind = body.kind === 'cve' ? 'cve' : body.kind === 'probe' ? 'probe' : 'rss'
          const url = String(body.url ?? '').trim()
          if (kind === 'rss' && !/^https?:\/\//.test(url)) throw new Error('url 要是 http(s) 地址')
          if (!String(body.name ?? '').trim()) throw new Error('名字不能为空')
          if (!String(body.channelId ?? '').trim()) throw new Error('会话不能为空')
          const repoDir = String(body.repoDir ?? '').trim()
          if (kind === 'cve' && !repoDir) throw new Error('cve 源要配 repoDir（要盘点的目录）')
          let probes: Probe[] | undefined
          if (kind === 'probe') {
            const raw = Array.isArray(body.probes) ? body.probes as Partial<Probe>[] : []
            if (!raw.length) throw new Error('probe 源要配 probes')
            probes = raw.map((item, index) => {
              const type = item.type === 'tcp' || item.type === 'command' ? item.type : 'http'
              if (type === 'http' && !item.url) throw new Error(`第 ${index + 1} 个探针缺 url`)
              if (type === 'tcp' && (!item.host || !item.port)) throw new Error(`第 ${index + 1} 个探针缺 host/port`)
              if (type === 'command' && !item.command) throw new Error(`第 ${index + 1} 个探针缺 command`)
              return {
                id: String(item.id ?? `probe${index + 1}`),
                ...item.name ? { name: String(item.name) } : {},
                type,
                ...item.url ? { url: String(item.url) } : {},
                ...item.expectStatus !== undefined ? { expectStatus: Number(item.expectStatus) } : {},
                ...item.host ? { host: String(item.host) } : {},
                ...item.port !== undefined ? { port: Number(item.port) } : {},
                ...item.command ? { command: String(item.command) } : {},
                ...item.timeoutMs !== undefined ? { timeoutMs: Number(item.timeoutMs) } : {},
              }
            })
          }
          const guards = kind === 'probe' && body.guards && typeof body.guards === 'object'
            ? {
              ...(body.guards as Record<string, unknown>).fuseAfter !== undefined ? { fuseAfter: Number((body.guards as Record<string, unknown>).fuseAfter) } : {},
              ...(body.guards as Record<string, unknown>).cooldownSeconds !== undefined ? { cooldownSeconds: Number((body.guards as Record<string, unknown>).cooldownSeconds) } : {},
              ...(body.guards as Record<string, unknown>).dailyQuota !== undefined ? { dailyQuota: Number((body.guards as Record<string, unknown>).dailyQuota) } : {},
            }
            : undefined
          const everyVal = body.everySeconds === undefined || body.everySeconds === '' ? undefined : Number(body.everySeconds)
          if (everyVal !== undefined && !Number.isFinite(everyVal)) throw new Error('everySeconds 必须是数字（≥300）')
          const maxItemsVal = body.maxItems === undefined || body.maxItems === '' ? undefined : Number(body.maxItems)
          if (maxItemsVal !== undefined && !Number.isFinite(maxItemsVal)) throw new Error('maxItems 必须是正整数')
          const feed: Feed = {
            id: `fd-${Date.now().toString(36)}`,
            name: String(body.name).trim(),
            kind, url: url || '',
            ...repoDir ? { repoDir } : {},
            ...probes ? { probes } : {},
            ...guards ? { guards } : {},
            channelId: String(body.channelId).trim(),
            ...Array.isArray(body.roleIds) ? { roleIds: body.roleIds.filter((id): id is string => typeof id === 'string') } : {},
            ...everyVal === undefined ? {} : { everySeconds: Math.max(300, Math.round(everyVal)) },
            ...typeof body.cron === 'string' && body.cron.trim() ? { cron: cronChecked(body.cron) } : {},
            ...maxItemsVal === undefined ? {} : { maxItems: Math.max(1, Math.round(maxItemsVal)) },
            enabled: body.enabled !== false, seen: [], seenLinks: [], status: 'never',
          }
          list.push(feed)
          writeFeeds(list)
          return { added: feed }
        }
        const id = String(body.id ?? '')
        const at = list.findIndex(item => item.id === id)
        if (at < 0) throw new Error('没有这个源')
        if (action === 'remove') { list.splice(at, 1); writeFeeds(list); return { removed: id } }
        if (action === 'toggle') { list[at]!.enabled = body.enabled !== false; writeFeeds(list); return { feed: list[at] } }
        if (action === 'update') {
          const feed = list[at]!
          if (typeof body.name === 'string' && body.name.trim()) feed.name = body.name.trim()
          if (typeof body.channelId === 'string' && body.channelId.trim()) feed.channelId = body.channelId.trim()
          if (Array.isArray(body.roleIds)) feed.roleIds = body.roleIds.filter((id): id is string => typeof id === 'string')
          // 节奏二选一：给 cron 就按 cron 跑，给秒数就退回秒数，省得两份配置打架。
          const wantsCron = typeof body.cron === 'string' && body.cron.trim().length > 0
          if (wantsCron) { cronNext(body.cron as string); feed.cron = (body.cron as string).trim(); delete feed.everySeconds }
          else if (body.everySeconds !== undefined && body.everySeconds !== '') {
            const everyVal = Number(body.everySeconds)
            if (!Number.isFinite(everyVal)) throw new Error('everySeconds 必须是数字（≥300）')
            feed.everySeconds = Math.max(300, Math.round(everyVal))
            delete feed.cron
          }
          if (body.maxItems !== undefined && body.maxItems !== '') {
            const maxItemsVal = Number(body.maxItems)
            if (!Number.isFinite(maxItemsVal)) throw new Error('maxItems 必须是正整数')
            feed.maxItems = Math.max(1, Math.round(maxItemsVal))
          }
          writeFeeds(list)
          return { feed }
        }
        if (action === 'reset') {
          // 清掉"已发过"的记账，并递增 reset 版本号防止在途 pollFeed 回写旧快照覆盖清空结果。
          const feed = list[at]!
          feedResetVersions.set(feed.id, (feedResetVersions.get(feed.id) ?? 0) + 1)
          feed.seen = []; feed.seenLinks = []; feed.lastAt = undefined; feed.status = 'never'; feed.note = ''
          writeFeeds(list)
          bumpStateRev()
          return { reset: feed.id }
        }
        if (action === 'fetch') {
          // 立刻看它认出了什么（不派票）：probe 跑一遍探针，cve 给依赖盘点，rss 给期号清单
          const feed = list[at]!
          if (feed.kind === 'probe') {
            const results: { id: string; ok: boolean; ms: number; detail: string }[] = []
            for (const probe of feed.probes ?? []) results.push(await runProbe(probe, stateDir))
            return { probes: results }
          }
          if (feed.kind === 'cve') {
            const inv = inventory(feed.repoDir ?? '')
            const { hits, notes } = await osvHits(inv.packages, new Set(feed.seenLinks))
            return { inventory: { packages: inv.packages.length, unknown: inv.unknown.length,
              byProject: [...new Set(inv.packages.map(item => item.project))],
              sample: inv.packages.slice(0, 12).map(item => `${item.name}@${item.version}`) },
              hits: [...hits, ...injectedHits(inv)].slice(0, 12), notes }
          }
          const response = await fetch(feed.url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })
          if (!response.ok) throw new Error(`拉取失败 HTTP ${response.status}`)
          const xml = await response.text()
          const issues = parseIssue(xml)
          return { issues: issues.map(issue => ({ id: issue.id, date: issue.date, items: issue.items.length,
            first: issue.items.slice(0, 3).map(item => item.text) })) }
        }
        throw new Error(`不认识的动作 ${action}`)
      })
    },
  }), 'concierge: feed')

  return { readFeeds, writeFeeds, inventory, pollFeeds, feedTicks }
}
export type FeedsApi = ReturnType<typeof registerFeeds>

