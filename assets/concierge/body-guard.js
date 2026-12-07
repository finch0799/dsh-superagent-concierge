// 页面脚本自检：收集器放在所有脚本之前，后面的脚本一旦抛错就能看见，而不是"某些按钮莫名失灵"。
window.__panelErrors = []
const _rawFetch = window.fetch.bind(window)
window.fetch = (input, init) => {
  const rawUrl = typeof input === 'string' ? input : (input && input.url) || ''
  let isConcierge = false
  try {
    const u = new URL(rawUrl, location.origin)
    isConcierge = u.origin === location.origin && u.pathname.startsWith('/concierge/')
  } catch {}
  if (isConcierge) {
    const headers = new Headers((init && init.headers) || (typeof input !== 'string' && input && input.headers) || undefined)
    if (!headers.has('x-concierge-request')) headers.set('x-concierge-request', '1')
    return _rawFetch(input, { ...(init || {}), headers })
  }
  return _rawFetch(input, init)
}
const pushPanelError = (entry) => {
  window.__panelErrors.push(entry)
  if (window.__panelErrors.length > 50) window.__panelErrors.shift()
  if (typeof window.__paintPanelErrors === 'function') window.__paintPanelErrors()
}
addEventListener('error', (e) => {
  pushPanelError({ msg: String(e.message || (e.error && e.error.message) || 'script error'), line: e.lineno || 0, src: e.filename || '' })
})
addEventListener('unhandledrejection', (e) => {
  const reason = e.reason
  pushPanelError({ msg: 'Promise 未处理：' + String((reason && reason.message) || reason || ''), line: 0, src: '' })
})
