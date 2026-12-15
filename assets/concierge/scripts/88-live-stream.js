// ── 等待期实时流式反馈（接收 SSE `live` 事件 + 1 秒本地精准计时 + 可折叠流式思考过程）──
let liveActivity = { master: null, workers: [], lastMaster: null }
let liveThinkCollapsed = false
const workerThinkCollapsed = new Set()
/** 把刚结束的协调者思考轨迹关联到对应回复，回复到达后自动收起为「已思考 X 秒 · 查看思考过程」。 */
const completedTracesByReply = new Map()
let lastBoundTraceAt = 0
let liveTickTimer = null

const LIVE_PHASE_BADGE = {
  queued: '已送达',
  thinking: '思考中',
  tool: '执行动作',
  answering: '组织回复',
}

function formatLiveElapsed(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0))
  return '已用 ' + (typeof durText === 'function' ? durText(s * 1000) : (s + ' 秒'))
}

function captureCompletedTrace(replies) {
  const trace = liveActivity.lastMaster
  if (!trace || !trace.at || trace.at === lastBoundTraceAt) return
  if (!(trace.thinking && trace.thinking.trim()) && !(trace.tools && trace.tools.length)) return
  const list = Array.isArray(replies) ? replies : []
  // 找到刚落盘且时间戳接近 trace.at（前后 30 秒内）的最新一条非工单/协调者回复
  let best = null
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i]
    const rt = Date.parse(r?.at || '')
    if (!Number.isFinite(rt)) continue
    const diff = rt - trace.at
    if (diff >= -8000 && diff <= 45000) { best = r; break }
    if (trace.at - rt > 60000) break
  }
  if (!best) return
  const anchorId = best.id ? String(best.id) : String(best.at ?? '') + '|bot'
  if (!completedTracesByReply.has(anchorId)) {
    completedTracesByReply.set(anchorId, {
      elapsedMs: Math.max(0, Number(trace.elapsedMs) || 0),
      thinking: trace.thinking || '',
      tools: Array.isArray(trace.tools) ? trace.tools : [],
    })
    if (completedTracesByReply.size > 40) {
      const oldest = completedTracesByReply.keys().next().value
      if (oldest) completedTracesByReply.delete(oldest)
    }
  }
  lastBoundTraceAt = trace.at
}

function renderCompletedTraceHtml(anchorId) {
  const trace = completedTracesByReply.get(anchorId)
  if (!trace) return ''
  const secs = Math.max(1, Math.round((trace.elapsedMs || 0) / 1000))
  const durStr = typeof durText === 'function' ? durText(secs * 1000) : (secs + ' 秒')
  const toolCount = Array.isArray(trace.tools) ? trace.tools.length : 0
  const metaParts = ['已思考 ' + durStr]
  if (toolCount > 0) metaParts.push(toolCount + ' 个步骤')
  const toolsHtml = toolCount
    ? `<div class="live-tools">${trace.tools.map(t => `<span class="live-tool-chip done">✓ ${esc(t.label)}${t.detail ? `<em>${esc(t.detail)}</em>` : ''}</span>`).join('')}</div>`
    : ''
  const thinkHtml = trace.thinking
    ? `<div class="live-think-body static">${esc(trace.thinking)}</div>`
    : ''
  return `<details class="think-trace"><summary><span class="think-trace-dot"></span><span>${esc(metaParts.join(' · '))}</span><span class="think-trace-chev">展开过程</span></summary><div class="think-trace-inner">${toolsHtml}${thinkHtml}</div></details>`
}

function renderToolsHtml(tools) {
  if (!Array.isArray(tools) || !tools.length) return ''
  return `<div class="live-tools">${tools.map(t => {
    const done = Boolean(t.done)
    return `<span class="live-tool-chip${done ? ' done' : ' active'}">${done ? '✓' : '●'} ${esc(t.label || t.name)}${t.detail ? `<em>${esc(t.detail)}</em>` : ''}</span>`
  }).join('')}</div>`
}

function tickLiveClocks() {
  if (document.hidden || typeof stream === 'undefined' || !stream) return
  let anyActive = false
  for (const el of stream.querySelectorAll('.judging[data-since]')) {
    anyActive = true
    const secs = waitSec(el.dataset.since)
    const clock = el.querySelector('.live-elapsed')
    if (clock) clock.textContent = formatLiveElapsed(secs)
    const hint = el.querySelector('.live-wait-hint')
    if (hint) {
      const m = liveActivity.master
      const hasContent = Boolean(m && m.status === 'running' && ((m.thinking && m.thinking.trim()) || (m.draft && m.draft.trim()) || (m.tools && m.tools.length)))
      hint.hidden = hasContent || secs < 18
      const stage = secs >= 45 ? 'long' : 'short'
      if (hint.dataset.stage !== stage) {
        hint.dataset.stage = stage
        hint.innerHTML = stage === 'long'
          ? '等待有点久，可能是网络较慢或模型配置有问题。 <button type="button" class="mini" data-open-onboarding="1">去检查模型配置</button>'
          : '模型正在理解你的需求，请稍候…'
      }
    }
  }
  for (const durEl of stream.querySelectorAll('.card[data-ticket] .dur.on[data-since]')) {
    anyActive = true
    const from = Date.parse(durEl.dataset.since || '')
    if (Number.isFinite(from)) {
      const nowMs = typeof syncedNow === 'function' ? syncedNow() : Date.now()
      const txt = typeof durText === 'function' ? durText(Math.max(0, nowMs - from)) : (Math.max(0, Math.floor((nowMs - from) / 1000)) + ' 秒')
      durEl.textContent = '⏱ ' + txt + '…'
    }
  }
  if (!anyActive && liveTickTimer) {
    clearInterval(liveTickTimer)
    liveTickTimer = null
  }
}

function ensureLiveTicker() {
  if (document.hidden || typeof stream === 'undefined' || !stream) return
  const hasAny = Boolean(stream.querySelector('.judging[data-since], .card[data-ticket] .dur.on[data-since]'))
  if (!hasAny) {
    if (liveTickTimer) { clearInterval(liveTickTimer); liveTickTimer = null }
    return
  }
  if (!liveTickTimer) {
    liveTickTimer = setInterval(tickLiveClocks, 1000)
  }
}

function applyLiveActivity(snap) {
  if (!snap || typeof snap !== 'object') return
  if (snap.serverNow && typeof syncServerClock === 'function') syncServerClock(snap.serverNow)
  liveActivity = {
    master: snap.master || null,
    workers: Array.isArray(snap.workers) ? snap.workers : [],
    lastMaster: snap.lastMaster || liveActivity.lastMaster || null,
  }
  if (typeof state !== 'undefined' && Array.isArray(state?.replies)) {
    captureCompletedTrace(state.replies)
  }
  paintLiveFeedback()
}

function paintLiveFeedback() {
  if (typeof stream === 'undefined' || !stream) return
  const m = liveActivity.master
  const masterRunning = Boolean(m && m.status === 'running')
  const phase = masterRunning && m.phase ? m.phase : 'queued'
  const phaseBadge = LIVE_PHASE_BADGE[phase] || '处理中'
  const action = masterRunning && m.action ? m.action : '正在理解你的需求…'
  const thinking = masterRunning && m.thinking ? m.thinking : ''
  const draft = masterRunning && m.draft ? m.draft : ''
  const tools = masterRunning && Array.isArray(m.tools) ? m.tools : []
  const hasDetails = Boolean(thinking.trim() || draft.trim() || tools.length)

  for (const el of stream.querySelectorAll('.judging[data-since]')) {
    const secs = waitSec(el.dataset.since)
    const prevBody = el.querySelector('.live-think-body')
    const prevWasNearBottom = !prevBody || (prevBody.scrollHeight - prevBody.scrollTop - prevBody.clientHeight < 28)
    const prevScrollTop = prevBody ? prevBody.scrollTop : 0

    el.classList.toggle('has-details', hasDetails)
    const toggleHtml = hasDetails
      ? `<button type="button" class="live-toggle" data-toggle-live-think="master">${liveThinkCollapsed ? '展开过程' : '收起'}</button>`
      : ''
    let bodyHtml = ''
    if (hasDetails && !liveThinkCollapsed) {
      const toolsHtml = renderToolsHtml(tools)
      const thinkBlock = thinking.trim()
        ? `<div class="live-think-body">${esc(thinking)}${phase === 'thinking' ? '<span class="live-cursor" aria-hidden="true"></span>' : ''}</div>`
        : ''
      const draftBlock = draft.trim()
        ? `<div class="live-draft-body"><span class="live-draft-tag">回复预览</span>${esc(draft)}${phase === 'answering' ? '<span class="live-cursor" aria-hidden="true"></span>' : ''}</div>`
        : ''
      bodyHtml = `<div class="live-think-panel">${toolsHtml}${thinkBlock}${draftBlock}</div>`
    } else if (!hasDetails && masterRunning && m.snippet) {
      bodyHtml = `<div class="live-snip">${esc(m.snippet)}</div>`
    }
    const hintHidden = hasDetails || secs < 18
    const longWait = secs >= 45
    const waitHintHtml = longWait
      ? '等待有点久，可能是网络较慢或模型配置有问题。 <button type="button" class="mini" data-open-onboarding="1">去检查模型配置</button>'
      : '模型正在理解你的需求，请稍候…'
    el.innerHTML = `<div class="live-head">
      <span class="pulse-s"></span>
      <span class="live-phase">${esc(phaseBadge)}</span>
      <span class="live-action">${esc(action)}</span>
      <span class="live-elapsed">${esc(formatLiveElapsed(secs))}</span>
      ${toggleHtml}
    </div>${bodyHtml}<div class="live-wait-hint" data-stage="${longWait ? 'long' : 'short'}"${hintHidden ? ' hidden' : ''}>${waitHintHtml}</div>`

    const nextBody = el.querySelector('.live-think-body')
    if (nextBody) {
      nextBody.scrollTop = prevWasNearBottom ? nextBody.scrollHeight : prevScrollTop
    }
  }

  const byTicket = new Map((liveActivity.workers || []).filter(w => w.ticketId).map(w => [w.ticketId, w]))
  for (const cardEl of stream.querySelectorAll('.card[data-ticket]')) {
    const tid = cardEl.dataset.ticket
    const pulse = byTicket.get(tid)
    let strip = cardEl.querySelector('.live-stream-strip')
    const wRunning = Boolean(pulse && pulse.status === 'running')
    const wThinking = wRunning && pulse.thinking ? pulse.thinking : ''
    const wDraft = wRunning && pulse.draft ? pulse.draft : ''
    const wTools = wRunning && Array.isArray(pulse.tools) ? pulse.tools : []
    const wHasDetails = Boolean(wThinking.trim() || wDraft.trim() || wTools.length)
    if (wRunning && (pulse.action || pulse.snippet || wHasDetails)) {
      if (!strip) {
        strip = document.createElement('div')
        strip.className = 'live-stream-strip'
        cardEl.querySelector('.card-body')?.appendChild(strip)
      }
      const prevBody = strip.querySelector('.live-think-body')
      const prevWasNearBottom = !prevBody || (prevBody.scrollHeight - prevBody.scrollTop - prevBody.clientHeight < 28)
      const prevScrollTop = prevBody ? prevBody.scrollTop : 0
      const collapsed = workerThinkCollapsed.has(tid)
      const wPhase = LIVE_PHASE_BADGE[pulse.phase] || '执行中'
      const toggleBtn = wHasDetails
        ? `<button type="button" class="live-toggle" data-toggle-live-think="${esc(tid)}">${collapsed ? '展开' : '收起'}</button>`
        : ''
      let wBody = ''
      if (wHasDetails && !collapsed) {
        const toolsHtml = renderToolsHtml(wTools)
        const thinkHtml = wThinking.trim()
          ? `<div class="live-think-body compact">${esc(wThinking)}${pulse.phase === 'thinking' ? '<span class="live-cursor" aria-hidden="true"></span>' : ''}</div>`
          : ''
        const draftHtml = wDraft.trim()
          ? `<div class="live-draft-body">${esc(wDraft)}${pulse.phase === 'answering' ? '<span class="live-cursor" aria-hidden="true"></span>' : ''}</div>`
          : ''
        wBody = `<div class="live-think-panel">${toolsHtml}${thinkHtml}${draftHtml}</div>`
      } else if (pulse.snippet) {
        wBody = `<div class="live-snip">${esc(pulse.snippet)}</div>`
      }
      strip.innerHTML = `<div class="live-head"><span class="pulse-s"></span><span class="live-phase">${esc(wPhase)}</span><span class="live-action">${esc(pulse.action || '处理中…')}</span>${toggleBtn}</div>${wBody}`
      const nextBody = strip.querySelector('.live-think-body')
      if (nextBody) nextBody.scrollTop = prevWasNearBottom ? nextBody.scrollHeight : prevScrollTop
    } else if (strip) {
      strip.remove()
    }
  }
  ensureLiveTicker()
}

if (typeof stream !== 'undefined' && stream) {
  stream.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-toggle-live-think]')
    if (!btn) return
    e.preventDefault()
    e.stopPropagation()
    const key = btn.dataset.toggleLiveThink
    if (key === 'master') liveThinkCollapsed = !liveThinkCollapsed
    else if (key) {
      if (workerThinkCollapsed.has(key)) workerThinkCollapsed.delete(key)
      else workerThinkCollapsed.add(key)
    }
    paintLiveFeedback()
  })
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (liveTickTimer) { clearInterval(liveTickTimer); liveTickTimer = null }
  } else {
    tickLiveClocks()
    ensureLiveTicker()
  }
})
