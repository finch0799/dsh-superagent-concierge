// ── 系统桌面通知（后台任务完成 / 失败 / 等你回答时自动弹出原生通知，点击直达对应任务）──
const NOTIFY_PREF_KEY = 'concierge-desktop-notify'
const BASE_DOC_TITLE = 'Superagent Studio · 对话式工程工作台'
let notifySeeded = false
const prevTicketStages = new Map()
let notifyPermRequested = false

function isDesktopNotifyEnabled() {
  try { return localStorage.getItem(NOTIFY_PREF_KEY) !== 'off' } catch { return true }
}

function setDesktopNotifyEnabled(on) {
  try { localStorage.setItem(NOTIFY_PREF_KEY, on ? 'on' : 'off') } catch {}
}

async function ensureNotifyPermission(interactive = false) {
  if (typeof Notification === 'undefined') return 'unsupported'
  if (Notification.permission === 'granted' || Notification.permission === 'denied') return Notification.permission
  if (!interactive && notifyPermRequested) return Notification.permission
  notifyPermRequested = true
  try { return await Notification.requestPermission() } catch { return Notification.permission }
}

function fireDesktopNotification(title, body, ticketId) {
  if (!isDesktopNotifyEnabled()) return false
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  try {
    const n = new Notification(title, {
      body: String(body || '').slice(0, 140),
      tag: ticketId ? `superagent-ticket-${ticketId}` : 'superagent-notice',
    })
    n.onclick = () => {
      try { window.focus() } catch {}
      if (ticketId) {
        switchView('chat')
        void openDrawer(ticketId)
      }
      n.close()
    }
    return true
  } catch {
    return false
  }
}

function updateWindowTitleBadge(tickets) {
  const attn = (tickets || []).filter(t => t.stage === 'person/answer' || t.stage === 'person/blocked' || t.stage === 'person/failed').length
  document.title = attn > 0 ? `(${attn} 待处理) ${BASE_DOC_TITLE}` : BASE_DOC_TITLE
}

function trackTicketNotifications(tickets) {
  const list = Array.isArray(tickets) ? tickets : []
  updateWindowTitleBadge(list)
  if (!notifySeeded) {
    for (const t of list) prevTicketStages.set(t.id, t.stage)
    notifySeeded = true
    return
  }
  const activeStates = new Set(['working', 'working/queued', 'idle'])
  const backgrounded = document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus())
  for (const t of list) {
    const prev = prevTicketStages.get(t.id)
    prevTicketStages.set(t.id, t.stage)
    if (!prev || prev === t.stage) continue
    if (!backgrounded) continue
    if (t.stage === 'person/answer') {
      fireDesktopNotification('需要你的确认 · Superagent Studio', `${t.title}\n${t.attention || '点击查看并回复'}`, t.id)
    } else if ((t.stage === 'ended' || t.stage === 'person/review') && activeStates.has(prev)) {
      const sum = typeof t.summary === 'object' ? (t.summary?.head || t.summary?.body || '') : String(t.summary || '')
      fireDesktopNotification('任务已完成 · Superagent Studio', `${t.title}${sum ? '\n' + sum : ''}`, t.id)
    } else if ((t.stage === 'person/failed' || t.stage === 'person/blocked' || t.stage === 'person/delivery') && activeStates.has(prev)) {
      fireDesktopNotification('任务受阻或失败 · Superagent Studio', `${t.title}\n${t.failure || t.deliveryError || '点击查看详情'}`, t.id)
    }
  }
}

window.addEventListener('focus', () => updateWindowTitleBadge(state?.tickets || []))
