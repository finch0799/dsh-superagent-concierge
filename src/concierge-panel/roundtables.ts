/** Deterministic per-channel rolling memory and multi-role roundtable orchestration. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { conversationAliases } from '../concierge-epoch.ts'
import { repliesOf } from '../concierge-lines.ts'
import { ticketStage } from '../core/stage.ts'
import type { PanelContext } from './context.ts'
import { sentOf } from './pure.ts'
import type { Roundtable, Store } from './types.ts'

export function registerRoundtables(panel: PanelContext) {
  const {
    ctx, dropDir, sender, store, stateDir,
    writeTextAtomic, writeJsonAtomic, readStore,
    appendReply, dispatchIn, queueDispatchFast, standingIntent,
  } = panel

  // ── 会话记忆：让协调者记得"这个会话上次要的是什么" ──
  // 不做模型摘要（贵且会编），只做确定性追加：每张票完结后记一行，超长就丢最旧的。
  // 读的地方只有一个——派活时贴在消息前面，人不用每次重复"我上次说的那件事"。
  const sessionDir = (channelId: string): string => join(stateDir, 'sessions', channelId.replace(/[^\w.-]/g, '_'))
  const memoryFile = (channelId: string): string => join(sessionDir(channelId), 'memory.md')
  const memorySeen = (channelId: string): string => join(sessionDir(channelId), 'seen.json')
  const readMemory = (channelId: string): string => {
    try { return readFileSync(memoryFile(channelId), 'utf8').trim() } catch { return '' }
  }
  /** 追加一行并裁剪：只保留最新的一段，硬顶 800 字（Gemini 给的阈值）。
   *  文件分成两截：上面那截是**派生**的目标/约束/待办（每次重写），
   *  下面那截是流水（只追加）。这样人翻的时候先看到"我们在干什么"，而不是一堆无关的旧活。 */
  const appendMemory = (channelId: string, line: string): void => {
    try {
      mkdirSync(sessionDir(channelId), { recursive: true })
      const raw = readMemory(channelId)
      const cut = raw.indexOf('## 流水')
      const logPart = cut >= 0 ? raw.slice(cut + '## 流水'.length) : raw
      const old = logPart.split('\n')
        .map(item => item.trim())
        .filter(item => item.startsWith('- '))
      const next = [...old, line.trim()].filter(Boolean).slice(-40)
      let text = next.join('\n')
      while (text.length > 1600 && next.length > 1) {
        next.shift()
        text = next.join('\n')
      }
      writeTextAtomic(memoryFile(channelId), `${memoryHead(channelId)}\n\n## 流水（按时间顺序，最多 40 条）\n${next.join('\n')}\n`)
    } catch { /* 记忆写不进去不影响派活 */ }
  }
  /** 记忆的头部：仅包含当前频道的待办工单（既定意图由 `/concierge/send` 单独注入，避免重复注入两份）。 */
  const memoryHead = (channelId: string): string => {
    const out: string[] = ['# 这个会话的记忆', '']
    try {
      const aliases = new Set(conversationAliases(readStore())[channelId] ?? [channelId])
      const pending = store.tickets.list()
        .filter(t => {
          if (!t.attention || ticketStage(t).stage === 'ended') return false
          const conv = String(((t.channels?.[0]?.address ?? {}) as Record<string, string>).conversation ?? '')
          return conv ? aliases.has(conv) : false
        })
        .slice(-6)
        .map(t => `- ${String(t.title ?? '').replace(/\s+/g, ' ').slice(0, 46)}：${String(t.attention?.question ?? '').replace(/\s+/g, ' ').slice(0, 60)}`)
      if (pending.length) out.push('## 待办（等人回答）', pending.join('\n'), '')
    } catch { /* 状态读不到就先不写待办 */ }
    return out.join('\n')
  }
  /** 扫一遍已完结的票，把还没记过的那些写进各自会话的记忆。 */
  const tickMemory = (): void => {
    let sent: { thread: string; conversation: string }[] = []
    try { sent = sentOf(dropDir) } catch { return }
    const byThread = new Map<string, string>()
    for (const entry of sent) if (entry.thread && entry.conversation) byThread.set(entry.thread, entry.conversation)
    let tickets: ReturnType<typeof store.tickets.list> = []
    try { tickets = store.tickets.list() } catch { return }
    const seenByChannel = new Map<string, Set<string>>()
    const loadSeen = (channelId: string): Set<string> => {
      const cached = seenByChannel.get(channelId)
      if (cached) return cached
      const set = new Set<string>()
      try {
        const raw = JSON.parse(readFileSync(memorySeen(channelId), 'utf8')) as string[]
        for (const id of raw) set.add(id)
      } catch { /* 第一次没有文件 */ }
      seenByChannel.set(channelId, set)
      return set
    }
    let dirty = false
    for (const ticket of tickets) {
      const thread = String(((ticket.channels?.[0]?.address ?? {}) as Record<string, string>).thread ?? '')
      const channelId = byThread.get(thread)
      if (!channelId) continue
      // 圆桌座位的发言是"讨论过程"，不是"这个会话做成了什么"，别让它占满记忆额度
      if (thread.startsWith('rt-seat-')) continue
      if (ticketStage(ticket).stage !== 'ended') continue
      const seen = loadSeen(channelId)
      if (seen.has(ticket.id)) continue
      const reports = ticket.assignments.map(item => item.report?.summary).filter(Boolean) as string[]
      // 报告里常带"请把下面 8 行逐字发送给发起人"这类交付指令——那是给上一轮的发件人看的，
      // 记进记忆只会污染下一轮的上下文，直接扔掉。
      const clean = (text: string): string => text
        .replace(/请?把下面[^。；\n]*?(逐字)?(发送|发)[^。；\n]*/g, '')
        .replace(/(不要|请勿)(改写|添加|改变)[^。；\n]*/g, '')
        .replace(/无代码改动|无仓库操作|无 PR|无交付说明/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      const summary = clean((reports.at(-1) ?? '')).slice(0, 90)
      const when = new Date(String((ticket as { updatedAt?: string }).updatedAt ?? Date.now()))
        .toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      appendMemory(channelId, `- ${when} ${clean(String(ticket.title ?? '')).slice(0, 50)}${summary ? ' → ' + summary : ''}`)
      seen.add(ticket.id)
      dirty = true
    }
    if (dirty) {
      for (const [channelId, set] of seenByChannel) {
        try {
          mkdirSync(sessionDir(channelId), { recursive: true })
          writeTextAtomic(memorySeen(channelId), JSON.stringify([...set].slice(-400), null, 0))
        } catch { /* ignore */ }
      }
    }
  }
  ctx.effect(() => {
    const timer = setInterval(tickMemory, 15_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'concierge: memory')

  // ── 圆桌：几个角色各说一轮，主持人收口 ──
  /** 已经发过"发言摘要"的圆桌 id：tick 每秒跑一次，不记就会刷屏。 */
  const briefed = new Set<string>()
  const tableFile = join(stateDir, 'concierge-roundtables.json')
  const readTables = (): Roundtable[] => {
    if (!existsSync(tableFile)) return []
    try {
      const raw = JSON.parse(readFileSync(tableFile, 'utf8')) as { tables?: Roundtable[] }
      return (raw.tables ?? []).filter(item => item && typeof item.id === 'string' && Array.isArray(item.seats))
    } catch { return [] }
  }
  const writeTables = (list: Roundtable[]): void => {
    // 只留最近 30 次，别让文件无限长
    writeJsonAtomic(tableFile, { tables: list.slice(-30) })
  }
  /** 从主持人的收口里切出"分歧"那一段。第二轮只喂这个，
   *  不重发全文——重发全文就是把同一场讨论按原样再跑一遍。 */
  const disagreementsOf = (verdict: string): string => {
    const text = String(verdict ?? '').replace(/\r/g, '')
    const start = text.search(/分歧\s*[：:]/)
    if (start < 0) return ''
    const rest = text.slice(start).replace(/^分歧\s*[：:][^\n]*\n?/, '')
    const end = rest.search(/^(建议|下一步|共识)\s*[：:]/m)
    const body = (end >= 0 ? rest.slice(0, end) : rest).trim()
    return body.slice(0, 600)
  }
  /** 一场圆桌收口后落一份 Markdown 归档：以后要"按共识去干"，直接翻这份，不用手抄。 */
  const archiveTable = (table: Roundtable): void => {
    try {
      const dir = join(stateDir, 'roundtables')
      mkdirSync(dir, { recursive: true })
      const stamp = (table.createdAt ?? new Date().toISOString()).slice(0, 19).replace(/[:T]/g, '-')
      const body = [
        `# 圆桌：${table.topic}`,
        '',
        `- 会话：${table.channelId}`,
        `- 时间：${table.createdAt}`,
        `- 座位：${table.seats.map(seat => seat.roleName).join('、')}`,
        '',
        ...table.seats.flatMap(seat => [`## ${seat.roleName}`, '', seat.statement ?? '（无发言）', '']),
        '## 收口',
        '',
        table.verdict ?? '（没有收口）',
        '',
      ].join('\n')
      writeFileSync(join(dir, `${stamp}-${table.id}.md`), body)
    } catch { /* 归档失败不影响圆桌本身 */ }
  }
  /** 每个座位轮到哪一步：票还在跑就等，跑完把它的结论当发言。 */
  const tickRoundtables = (): void => {
    let tables: Roundtable[]
    try { tables = readTables() } catch { return }
    if (!tables.length) return
    let changed = false
    let replies: { thread: string; text: string }[] = []
    try { replies = repliesOf(dropDir) } catch { replies = [] }
    const tickets = store.tickets.list()
    const threadOf = (ticket: typeof tickets[number]): string =>
      String(((ticket.channels?.[0]?.address ?? {}) as Record<string, string>).thread ?? '')
    // 票的阶段在 ticketStage() 里算，结论在 assignments 的 report.summary 里——别直接读 ticket.stage。
    const stageOf = (ticket: typeof tickets[number]): string => ticketStage(ticket).stage
    const summaryOf = (ticket: typeof tickets[number]): string =>
      (ticket.assignments.map(item => item.report?.summary).filter(Boolean) as string[]).at(-1) ?? ''
    let value: Store
    try { value = readStore() } catch { return }
    for (const table of tables) {
      if (table.stage === 'discussing') {
        let ready = true
        // 一个座位拖太久就把整场讨论拖死——超过 12 分钟按弃权处理，先出收口
        const stale = Date.now() - Date.parse(table.createdAt) > 720_000
        for (const seat of table.seats) {
          const ticket = tickets.find(item => threadOf(item) === seat.thread)
          if (ticket) {
            if (stageOf(ticket) !== 'ended') {
              if (!stale) { ready = false; break }
              seat.statement = seat.statement || '（超时未说完，按弃权处理）'
              continue
            }
            seat.statement = summaryOf(ticket)
          } else {
            const reply = replies.filter(item => item.thread === seat.thread).at(-1)
            if (!reply) {
              if (!stale) { ready = false; break }
              seat.statement = seat.statement || '（始终没接单，按弃权处理）'
              continue
            }
            seat.statement = reply.text
          }
        }
        if (!ready) continue
        const channel = value.channels.find(item => item.id === table.channelId)
        if (!channel) {
          // 认不出会话就先别收口：给它 5 分钟，别把一场讨论判死
          const age = Date.now() - Date.parse(table.createdAt)
          if (age > 300_000) { table.stage = 'done'; table.verdict = `会话 ${table.channelId} 找不到了，收口没发出去`; archiveTable(table); changed = true }
          continue
        }
        const workspace = value.workspaces.find(item => item.id === channel.workspaceId)
        // 座位说完就**立刻**给一条由面板自己拼的发言摘要（不经过模型），人不用等主持人；
        // 主持人那一票慢慢出共识与分歧，出来了再追加一条。
        const brief = (text: string | undefined): string => {
          const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
          if (!raw) return '（没说话）'
          const points = raw.split(/(?=\d+[.)、]\s)/).map(s => s.trim()).filter(Boolean)
          const take = points.length > 1 ? points.slice(0, 2) : [raw]
          // 每位 220 字而不是 110：只留结论会让主持人看不到前提和反例，
          // 复杂分歧上容易把『没听懂』当成『没分歧』。
          return take.map(s => s.slice(0, 220)).join(' / ')
        }
        try {
          if (briefed.has(table.id)) throw new Error('already briefed')
          briefed.add(table.id)
          appendReply({
            id: `rt-brief-${Date.now().toString(36)}`, conversation: channel.id,
            thread: table.seats[0]?.thread ?? '', kind: 'reply', ticket: null,
            text: `圆桌「${table.topic}」${table.seats.length} 位说完了：\n` +
              table.seats.map(seat => `· ${seat.roleName}：${brief(seat.statement)}`).join('\n') +
              '\n\n主持人正在收口（共识 / 分歧 / 下一步），出来会再发一条。',
            at: new Date().toISOString(),
          }, channel.id)
        } catch { /* 发不出去也不影响主持人 */ }
        // 主持人只吃"每位两小句"，不吃全文：输入小一点，它就快一点
        const lines = table.seats.map((seat, index) =>
          `${index + 1}. ${seat.roleName}：${brief(seat.statement)}`)
        const digest = [
          `圆桌「${table.topic}」的 ${table.seats.length} 位都说完了。现在只要一份收口。`,
          '',
          '产出三段，总共不超过 8 行中文，每行尽量短：',
          '- 共识：他们真正一致的地方（没有就写"无"）；',
          '- 分歧：不一致的地方，每条注明是谁对谁，**不要和稀泥**；',
          '- 建议下一步：一句，可执行。',
          '',
          '不要复述发言，不要改代码。只输出这三段，不要写"内部说明 / 未改文件 / 无 PR"这类交付说明。',
          '**所有材料都已经在这条消息里**：不需要读代码、不需要查状态、不要用任何工具调用，直接写三段。',
          '如果某条分歧的材料不足以判断，就写『信息不足，建议再问一轮』，不要为了填满格式去猜。',
          standingIntent(),
          '',
          ...lines,
        ].join('\n')
        const stamp = Date.now().toString(36)
        const id = `rt-say-${stamp}${Math.random().toString(36).slice(2, 5)}`
        const thread = `rt-${id.slice(-6)}`
        const header = [
          workspace ? `[工作区 ${workspace.name} · ${workspace.dir}]` : '',
          `[圆桌主持]`,
        ].filter(Boolean).join('')
        const request = { id, conversation: channel.id, thread, from: sender,
          text: `${header}\n${digest}`, display: `圆桌「${table.topic}」收口`, scheduled: '圆桌', at: new Date().toISOString() }
        queueDispatchFast(thread, () => dispatchIn(request))
        table.moderator = { requestId: id, thread }
        table.stage = 'synthesizing'
        changed = true
        continue
      }
      // 第二轮的收口不叫主持人：分歧点是现成的，把表态贴回去就够了。
      // 再叫一次主持人等于又开一张慢票，这轮的全部意义就是"不再开新会"。
      if (table.stage === 'round2' && table.round2) {
        const stale2 = Date.now() - Date.parse(table.round2.at || table.createdAt) > 720_000
        const said = table.round2.seats.map(seat => {
          const ticket = tickets.find(item => threadOf(item) === seat.thread)
          if (ticket) {
            if (stageOf(ticket) !== 'ended') {
              return stale2 ? { roleName: seat.roleName, text: summaryOf(ticket) || '（超时未说完，按弃权处理）' } : null
            }
            return { roleName: seat.roleName, text: summaryOf(ticket) || '（无发言）' }
          }
          const reply = replies.filter(item => item.thread === seat.thread).at(-1)
          if (!reply) return stale2 ? { roleName: seat.roleName, text: '（超时未接单，按弃权处理）' } : null
          return { roleName: seat.roleName, text: reply.text }
        })
        if (said.length && said.every(Boolean)) {
          table.round2.statements = said as { roleName: string; text: string }[]
          // 模型爱在开头加一句"可直接回帖，2 行，未超上限"这类自述——那是给发件人看的，摘要里去掉
          const clean2 = (text: string): string =>
            String(text).replace(/^\[[^\]]{1,40}\]\s*/, '').replace(/\s+/g, ' ').trim()
          const lines = (table.round2.statements).map(item =>
            `· ${item.roleName}：${clean2(item.text).slice(0, 160)}`).join('\n')
          try {
            appendReply({
              id: `rt2done-${Date.now().toString(36)}`, conversation: table.channelId,
              thread: table.round2.seats[0]?.thread ?? '', kind: 'reply', ticket: null,
              text: `圆桌「${table.topic}」第二轮（只谈分歧）：\n${lines}`,
              at: new Date().toISOString(),
            }, table.channelId)
          } catch { /* 贴不回去也不影响状态 */ }
          table.stage = 'done'
          changed = true
        }
      }
      if (table.stage === 'synthesizing' && table.moderator) {
        const thread = table.moderator.thread
        const ticket = tickets.find(item => threadOf(item) === thread)
        const reply = replies.filter(item => item.thread === thread).at(-1)
        const verdict = ticket ? summaryOf(ticket) : reply?.text
        if (verdict && ticket && stageOf(ticket) === 'ended') {
          table.verdict = verdict
          table.stage = 'done'
          archiveTable(table)
          changed = true
          // 收口里要是写了分歧，就告诉人"可以只就分歧再问一轮"，不自动跑
          if (disagreementsOf(verdict)) {
            try {
              appendReply({
                id: `rt2hint-${Date.now().toString(36)}`, conversation: table.channelId,
                thread: table.moderator?.thread ?? '', kind: 'reply', ticket: null,
                text: `想只就上面的分歧再问一轮？回一句「第二轮 ${table.id}」就行（最多两个座位、只喂分歧）。`,
                at: new Date().toISOString(),
              }, table.channelId)
            } catch { /* 提示发不出去不影响收口 */ }
          }
          continue
        }
        // 主持人是个普通执行器，它也会自己去读状态、写得很长（实测 6~11 分钟）。
        // 给个上限：超时就用已经拿到的内容收尾，别让一场讨论永远挂在"收口中"。
        const age = Date.now() - Date.parse(table.createdAt)
        if (age > 900_000) {
          table.verdict = reply?.text
            ? `${reply.text}\n\n（收口超时：主持人 15 分钟没写完，以上是它已经吐出的部分；两位发言已归档。）`
            : '（收口超时：主持人 15 分钟没写出内容，两位发言已归档，请自行看上面的发言。）'
          table.stage = 'done'
          archiveTable(table)
          changed = true
        }
      }
    }
    if (changed) { try { writeTables(tables) } catch { /* 下一轮再写 */ } }
  }
  ctx.effect(() => {
    const timer = setInterval(tickRoundtables, 10_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'concierge: roundtables')

  return { memoryFile, memorySeen, readMemory, appendMemory, memoryHead, readTables, writeTables, disagreementsOf }
}
export type RoundtablesApi = ReturnType<typeof registerRoundtables>

