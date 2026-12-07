// ── 等待期实时流式反馈（接收 SSE `live` 事件，在等待气泡与活跃任务卡片内原地更新进度与思考片段）──
let liveActivity = { master: null, workers: [] }

function applyLiveActivity(snap) {
  if (!snap || typeof snap !== 'object') return
  liveActivity = {
    master: snap.master || null,
    workers: Array.isArray(snap.workers) ? snap.workers : [],
  }
  paintLiveFeedback()
}

function paintLiveFeedback() {
  const m = liveActivity.master
  const masterRunning = Boolean(m && m.status === 'running')
  for (const el of stream.querySelectorAll('.judging[data-since]')) {
    const secs = waitSec(el.dataset.since)
    const action = masterRunning && m.action ? m.action : '协调者评估中'
    const snip = masterRunning && m.snippet ? `<div class="live-snip">${esc(m.snippet)}</div>` : ''
    el.innerHTML = `<div class="live-head"><span class="pulse-s"></span><span>${esc(action)} · 已等 ${secs} 秒</span></div>${snip}`
  }
  const byTicket = new Map((liveActivity.workers || []).filter(w => w.ticketId).map(w => [w.ticketId, w]))
  for (const cardEl of stream.querySelectorAll('.card[data-ticket]')) {
    const tid = cardEl.dataset.ticket
    const pulse = byTicket.get(tid)
    let strip = cardEl.querySelector('.live-stream-strip')
    if (pulse && pulse.status === 'running' && (pulse.action || pulse.snippet)) {
      if (!strip) {
        strip = document.createElement('div')
        strip.className = 'live-stream-strip'
        cardEl.querySelector('.card-body')?.appendChild(strip)
      }
      strip.innerHTML = `<div class="live-head"><span class="pulse-s"></span><span>${esc(pulse.action || '处理中…')}</span></div>${pulse.snippet ? `<div class="live-snip">${esc(pulse.snippet)}</div>` : ''}`
    } else if (strip) {
      strip.remove()
    }
  }
}
