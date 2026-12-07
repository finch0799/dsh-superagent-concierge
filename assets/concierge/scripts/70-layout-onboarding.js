// ── 消息列对齐：居中 / 靠左（个人偏好，记在本地）──
(() => {
  const ALIGN_KEY = 'concierge-align'
  const valid = ['center', 'left']
  const apply = (mode, save) => {
    const value = valid.includes(mode) ? mode : 'center'
    document.documentElement.setAttribute('data-align', value)
    if (save) { try { localStorage.setItem(ALIGN_KEY, value) } catch (e) {} savePrefsToServer({ align: value }) }
  }
  let saved = 'center'
  try { saved = localStorage.getItem(ALIGN_KEY) || 'center' } catch (e) {}
  apply(saved, false)
  window.__toggleAlign = () => {
    const now = document.documentElement.getAttribute('data-align') === 'center' ? 'left' : 'center'
    apply(now, true)
  }

  // 宽度：满宽（贴两边）还是固定列；满宽是默认——宽屏下不想要中间一条窄带
  const WIDTH_KEY = 'concierge-width'
  const setWidth = (mode, save) => {
    const value = mode === 'fixed' ? 'fixed' : 'full'
    document.documentElement.setAttribute('data-width', value)
    if (save) { try { localStorage.setItem(WIDTH_KEY, value) } catch (e) {} savePrefsToServer({ width: value }) }
  }
  let savedWidth = 'full'
  try { savedWidth = localStorage.getItem(WIDTH_KEY) || 'full' } catch (e) {}
  setWidth(savedWidth, false)
  window.__toggleWidth = () => {
    const now = document.documentElement.getAttribute('data-width') === 'full' ? 'fixed' : 'full'
    setWidth(now, true)
  }

  // 界面模式：默认简洁模式（对话 / 知识库 / 设置），一键展开专业工作台（记录 / 记忆 / 自动化 / 高级指令）
  const UI_MODE_KEY = 'concierge-ui-mode'
  const applyUiMode = (mode, save) => {
    const value = mode === 'pro' ? 'pro' : 'simple'
    document.documentElement.setAttribute('data-ui-mode', value)
    const toggleBtn = $('railModeToggle')
    const lbl = $('railModeLbl')
    if (toggleBtn) {
      toggleBtn.classList.toggle('on', value === 'pro')
      toggleBtn.title = value === 'pro' ? '当前：专业工作台（点击切回简洁模式）' : '当前：简洁模式（点击展开专业工作台：记录、记忆与自动化）'
    }
    if (lbl) lbl.textContent = value === 'pro' ? '简洁版' : '专业版'
    if (value === 'simple' && typeof view !== 'undefined' && ['lanes', 'memory', 'automation'].includes(view) && typeof switchView === 'function') {
      switchView('chat')
    }
    if (typeof paintEpoch === 'function') paintEpoch()
    if (typeof renderChat === 'function' && typeof view !== 'undefined' && view === 'chat') renderChat(true)
    if (save) {
      try { localStorage.setItem(UI_MODE_KEY, value) } catch (e) {}
      if (typeof savePrefsToServer === 'function') savePrefsToServer({ uiMode: value })
    }
  }
  let savedUiMode = 'simple'
  try { savedUiMode = localStorage.getItem(UI_MODE_KEY) || 'simple' } catch (e) {}
  applyUiMode(savedUiMode, false)
  window.__setUiMode = applyUiMode
  $('railModeToggle')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-ui-mode') === 'pro' ? 'pro' : 'simple'
    const next = cur === 'pro' ? 'simple' : 'pro'
    applyUiMode(next, true)
    if (typeof showToast === 'function') showToast(next === 'pro' ? '已展开专业工作台（工作记录 / 记忆 / 自动化）' : '已切回简洁模式', 'ok')
  })
  $('quickMoreBtn')?.addEventListener('click', e => {
    e.preventDefault()
    e.stopPropagation()
    if (typeof openMenu !== 'function') return
    const rect = e.currentTarget.getBoundingClientRect()
    const fill = tpl => {
      if (typeof input === 'undefined' || !input) return
      input.value = tpl
      input.dispatchEvent(new Event('input'))
      input.focus()
      input.setSelectionRange(tpl.length, tpl.length)
    }
    openMenu(rect.left, Math.max(12, rect.top - 185), [
      { label: '🪑 发起圆桌讨论', onClick: () => fill('圆桌：请各位成员只读评估以下方案的利弊与风险，给出各自 3 条核心结论：\n') },
      { label: '📋 生成今日汇总', onClick: () => fill('请汇总当前工作区今天已完成、进行中以及待我确认的事项，按简明清单输出。') },
      { label: '🐛 提交问题修复单', onClick: () => fill('@开发者 请按最小改动修复以下问题，改完说明改动文件和验证结果：\n') },
      { label: '🔍 代码只读审查', onClick: () => fill('@审计 请只读审查最近一次改动，逐条给出 PASS/BLOCK 与风险点。') },
      { label: '🛠 只读环境排查', onClick: () => fill('@运维 请只读排查以下异常原因并给出修复建议（不要直接修改文件）：\n') },
    ])
  })
})();

// ── 侧栏宽度：拖动改变，双击复位，记在本地 ──
(() => {
  const KEY = 'concierge-side-w'
  const side = document.querySelector('.side')
  const grip = $('sideGrip')
  const clamp = (w) => Math.max(200, Math.min(460, Math.round(w)))
  const apply = (w, save) => {
    const width = clamp(w)
    document.documentElement.style.setProperty('--side-w', width + 'px')
    if (save) { try { localStorage.setItem(KEY, String(width)) } catch (e) {} savePrefsToServer({ sideW: width }) }
  }
  try { const saved = Number(localStorage.getItem(KEY)); if (saved) apply(saved, false) } catch (e) {}
  grip.addEventListener('pointerdown', e => {
    e.preventDefault()
    grip.setPointerCapture(e.pointerId)
    grip.classList.add('active')
    document.body.classList.add('resizing')
    const from = e.clientX
    const start = side.getBoundingClientRect().width
    const move = ev => apply(start + ev.clientX - from, false)
    const up = () => {
      grip.classList.remove('active')
      document.body.classList.remove('resizing')
      grip.removeEventListener('pointermove', move)
      grip.removeEventListener('pointerup', up)
      apply(side.getBoundingClientRect().width, true)
    }
    grip.addEventListener('pointermove', move)
    grip.addEventListener('pointerup', up)
  })
  grip.addEventListener('dblclick', () => apply(262, true))
})();

$('sch').addEventListener('click', () => {
  const pop = $('schPop')
  setOverlay('wsMenu', false);
  const menuEl = $('menu');
  if (menuEl) menuEl.classList.remove('ws-open');
  if (!pop.hidden) { pop.hidden = true; return }
  renderSchPop()
  // The top bar clips absolutely positioned children, so the panel is pinned to the chip instead.
  const r = $('sch').getBoundingClientRect()
  pop.style.left = Math.max(8, Math.round(r.right - 330)) + 'px'
  pop.style.top = Math.round(r.bottom + 8) + 'px'
  pop.hidden = false
})
document.addEventListener('click', e => {
  if (e.target.closest('#schPop') || e.target.closest('#sch')) return
  $('schPop').hidden = true
})
$('autoMask')?.addEventListener('click', e => { if (e.target === $('autoMask')) switchView('chat') })


$('autoOpen') && $('autoOpen').addEventListener('click', () => openAutomation())

// ── 首次启动与模型接入向导（预设下拉 + 密码框 + 连通性测试 + 一键热重启引擎）──
const OB_PRESET_HINTS = {
  deepseek: { url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyPh: 'sk-...', api: 'openai-completions', keyUrl: 'https://platform.deepseek.com/api_keys' },
  openai: { url: 'https://api.openai.com/v1', model: 'gpt-4o', keyPh: 'sk-...', api: 'openai-completions', keyUrl: 'https://platform.openai.com/api-keys' },
  anthropic: { url: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514', keyPh: 'sk-ant-...', api: 'anthropic-messages', keyUrl: 'https://console.anthropic.com/settings/keys' },
  google: { url: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro', keyPh: 'AIza...', api: 'google-generative-ai', keyUrl: 'https://aistudio.google.com/app/apikey' },
  openrouter: { url: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat-v3-0324', keyPh: 'sk-or-v1-...', api: 'openai-completions', keyUrl: 'https://openrouter.ai/keys' },
  siliconflow: { url: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', keyPh: 'sk-...', api: 'openai-completions', keyUrl: 'https://cloud.siliconflow.cn/account/ak' },
  ollama: { url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:14b', keyPh: '本地 Ollama 可留空（自动填 ollama）', api: 'openai-completions', keyUrl: 'https://ollama.com/download' },
  custom: { url: 'https://your-gateway/v1', model: 'gpt-4o', keyPh: 'sk-...', api: 'openai-completions', keyUrl: '' },
}
const OB_EYE_SVG_SHOW = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
const OB_EYE_SVG_HIDE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>'
function syncObPlaceholders() {
  const prov = $('obProvider')?.value || 'deepseek'
  const api = $('obApi')?.value || (OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom).api
  const h = OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom
  const defaultUrl = prov === 'custom'
    ? (api === 'anthropic-messages' ? 'https://api.anthropic.com' : api === 'google-generative-ai' ? 'https://generativelanguage.googleapis.com/v1beta' : h.url)
    : h.url
  const defaultModel = prov === 'custom'
    ? (api === 'anthropic-messages' ? 'claude-sonnet-4-20250514' : api === 'google-generative-ai' ? 'gemini-2.5-pro' : h.model)
    : h.model
  if ($('obBaseUrl')) $('obBaseUrl').placeholder = '留空默认：' + defaultUrl
  if ($('obModel')) $('obModel').placeholder = '留空默认：' + defaultModel
  if ($('obApiKey')) {
    const masked = lastOnboardingData && lastOnboardingData.provider === prov ? lastOnboardingData.apiKeyMasked : ''
    $('obApiKey').placeholder = masked ? `已保存密钥：${masked}（留空保持不变）` : h.keyPh
  }
  const helpLink = $('obKeyHelpLink')
  if (helpLink) {
    if (h.keyUrl) { helpLink.href = h.keyUrl; helpLink.style.display = 'inline' }
    else { helpLink.style.display = 'none' }
  }
}
function syncObProxyBadge() {
  const prov = $('obProvider')?.value || 'deepseek'
  const h = OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom
  const hasUrl = Boolean(($('obBaseUrl')?.value || '').trim())
  const hasApiOverride = Boolean(($('obApi')?.value || '') && $('obApi').value !== h.api)
  const hasProxy = Boolean(($('obHttpProxy')?.value || '').trim() || ($('obNoProxy')?.value || '').trim())
  const badge = $('obProxyBadge')
  if (badge) {
    const tags = []
    if (hasUrl || prov === 'custom') tags.push('自定义地址')
    if (hasApiOverride) tags.push('自定义协议')
    if (hasProxy) tags.push('代理')
    badge.textContent = tags.length ? tags.join(' · ') : '已自定义'
    badge.hidden = !tags.length
  }
}
let obFetchSeq = 0
function closeOnboardingWizard() { obFetchSeq++; $('obMask')?.classList.remove('on') }
async function triggerEngineRestart(btn) {
  let out = await withBusy(btn, () => autoCall('/concierge/system/restart', {}))
  if (out === undefined) return
  if (out?.busy) {
    const forceOk = await openModal({
      title: '有后台任务正在运行',
      message: out.message || '当前有后台任务正在执行，强行重启会中断它们。确认强制重启？',
      okText: '强制重启引擎',
      danger: true,
    })
    if (!forceOk) return
    out = await withBusy(btn, () => autoCall('/concierge/system/restart', { force: true }))
    if (out === undefined) return
  }
  if (out?.error) { showToast(out.error, 'err'); return }
  if (!out?.restarting) { showToast(out?.message || '请在终端重启服务', 'err'); return }
  closeOnboardingWizard()
  // Render an immediate theme-aware transition card and poll `/concierge/state` so regular browser tabs auto-recover too.
  let ov = document.getElementById('restartingOverlay')
  if (!ov) {
    ov = document.createElement('div')
    ov.id = 'restartingOverlay'
    ov.style.cssText = 'position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:var(--bg,#f4f6fa);color:var(--text,#111827);font-family:inherit'
    ov.innerHTML = '<div style="width:min(420px,90vw);padding:26px 24px;border-radius:16px;background:var(--bg-panel,#fff);border:1px solid var(--line,rgba(15,23,42,.1));box-shadow:0 20px 50px rgba(0,0,0,.16);text-align:center">'
      + '<div style="font-size:17px;font-weight:650;margin-bottom:6px">Superagent Studio</div>'
      + '<div style="font-size:13px;color:var(--text-3,#64748b);line-height:1.6">正在应用新模型配置并重启智能体引擎，请稍候…</div>'
      + '</div>'
    document.body.appendChild(ov)
  }
  // Browser tab recovery poll: wait for shutdown then reload once the restarted engine responds.
  let sawDown = false
  const startedAt = Date.now()
  const recoverTimer = setInterval(async () => {
    try {
      const r = await fetch('/concierge/onboarding', { cache: 'no-store', signal: AbortSignal.timeout(1500) })
      if (r.ok && (sawDown || Date.now() - startedAt > 4000)) {
        clearInterval(recoverTimer)
        location.reload()
      }
    } catch { sawDown = true }
    if (Date.now() - startedAt > 65_000) clearInterval(recoverTimer)
  }, 900)
}
let obFetchedModels = []
function renderObModelPicker(models, hintText) {
  obFetchedModels = Array.isArray(models) ? models : []
  const dl = $('obModelList')
  const sel = $('obModelSelect')
  const hint = $('obModelsHint')
  const curModel = ($('obModel')?.value || '').trim()
  if (dl) {
    dl.innerHTML = obFetchedModels.map(id => `<option value="${esc(id)}"></option>`).join('')
  }
  if (sel) {
    if (obFetchedModels.length > 0) {
      sel.hidden = false
      const opts = ['<option value="">从 ' + obFetchedModels.length + ' 个模型中选择…</option>']
        .concat(obFetchedModels.map(id => `<option value="${esc(id)}"${id === curModel ? ' selected' : ''}>${esc(id)}</option>`))
      sel.innerHTML = opts.join('')
      if (!curModel && $('obModel')) {
        const prov = $('obProvider')?.value || 'deepseek'
        const defId = (OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom).model
        const pick = obFetchedModels.includes(defId) ? defId : obFetchedModels[0]
        $('obModel').value = pick
        sel.value = pick
      }
    } else {
      sel.hidden = true
      sel.innerHTML = ''
    }
  }
  if (hint) {
    if (hintText) {
      hint.textContent = hintText
    } else if (obFetchedModels.length > 0) {
      hint.textContent = `已拉取 ${obFetchedModels.length} 个可用模型`
    } else {
      hint.textContent = '支持手动输入或拉取后下拉选择'
    }
  }
}
async function fetchObModels({ btn, silent = false } = {}) {
  const seq = ++obFetchSeq
  const reqProvider = $('obProvider')?.value || 'deepseek'
  const reqApi = $('obApi')?.value || (OB_PRESET_HINTS[reqProvider] || OB_PRESET_HINTS.custom).api
  const box = $('obTestRes')
  const hint = $('obModelsHint')
  if (!silent && box) {
    box.className = 'ob-test-res on'
    box.textContent = '正在测试接口连通性并拉取可用模型列表（最多 8 秒）…'
  } else if (silent && hint) {
    hint.textContent = '正在拉取模型列表…'
  }
  const run = () => autoCall('/concierge/onboarding/test', {
    provider: reqProvider,
    api: reqApi,
    baseUrl: ($('obBaseUrl')?.value || '').trim(),
    apiKey: ($('obApiKey')?.value || '').trim(),
    model: ($('obModel')?.value || '').trim(),
  })
  const out = btn ? await withBusy(btn, run) : await run()
  if (out === undefined || seq !== obFetchSeq || ($('obProvider')?.value || 'deepseek') !== reqProvider) return out
  if (out?.ok) {
    renderObModelPicker(out.models || [], '')
    if (!silent && box) {
      box.className = 'ob-test-res on ok'
      box.textContent = '✓ ' + (out.detail || '连接成功')
    }
  } else {
    if (!silent && box) {
      box.className = 'ob-test-res on err'
      box.textContent = '✕ ' + (out?.detail || out?.error || '获取模型列表失败')
    } else if (silent) {
      renderObModelPicker([], '')
    }
  }
  return out
}
async function openOnboardingWizard() {
  const mask = $('obMask')
  if (!mask) return
  try {
    const r = await fetch('/concierge/onboarding')
    if (r.ok) lastOnboardingData = await r.json()
  } catch {}
  const ob = lastOnboardingData || { provider: 'deepseek', api: 'openai-completions', baseUrl: '', model: '', desktopMode: false }
  const provKey = OB_PRESET_HINTS[ob.provider] ? ob.provider : 'custom'
  if ($('obProvider')) $('obProvider').value = provKey
  if ($('obApi')) $('obApi').value = ob.api || OB_PRESET_HINTS[provKey].api
  if ($('obApiKey')) { $('obApiKey').value = ''; $('obApiKey').type = 'password' }
  if ($('obEyeBtn')) $('obEyeBtn').innerHTML = OB_EYE_SVG_SHOW
  if ($('obBaseUrl')) $('obBaseUrl').value = ob.baseUrl || ''
  if ($('obModel')) $('obModel').value = ob.model || ''
  if ($('obReasoningEffort')) $('obReasoningEffort').value = ob.reasoningEffort || ''
  if ($('obHttpProxy')) $('obHttpProxy').value = ob.httpProxy || ''
  if ($('obNoProxy')) $('obNoProxy').value = ob.noProxy || ''
  const adv = $('obAdvDetails')
  const hInit = OB_PRESET_HINTS[provKey] || OB_PRESET_HINTS.custom
  const hasAdv = provKey === 'custom'
    || Boolean((ob.baseUrl || '').trim())
    || Boolean(ob.api && ob.api !== hInit.api)
    || Boolean((ob.httpProxy || '').trim() || (ob.noProxy || '').trim())
  if (adv) adv.open = hasAdv
  syncObProxyBadge()
  renderObModelPicker([], '')
  const testRes = $('obTestRes')
  if (testRes) { testRes.className = 'ob-test-res'; testRes.textContent = '' }
  const reBtn = $('obRestartBtn')
  if (reBtn) reBtn.style.display = 'none'
  const autoRow = $('obAutoRestartRow')
  if (autoRow) autoRow.hidden = !ob.desktopMode
  const step1 = $('obStep1')
  const step3 = $('obStep3')
  if (step1) { step1.classList.toggle('done', Boolean(ob.configured)); step1.classList.toggle('on', !ob.configured) }
  if (step3) { step3.classList.toggle('on', Boolean(ob.configured)) }
  syncObPlaceholders()
  mask.classList.add('on')
  setTimeout(() => $('obApiKey')?.focus(), 40)
  // Auto-fetch available models in the background when the provider is already configured (or Ollama local).
  if (ob.configured || ob.provider === 'ollama') {
    void fetchObModels({ silent: true })
  }
}
$('obProvider')?.addEventListener('change', () => {
  obFetchSeq++
  const prov = $('obProvider')?.value || 'deepseek'
  const h = OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom
  if ($('obApi')) $('obApi').value = h.api
  if ($('obBaseUrl')) $('obBaseUrl').value = ''
  if ($('obModel')) $('obModel').value = ''
  renderObModelPicker([], '')
  syncObPlaceholders()
  syncObProxyBadge()
  const adv = $('obAdvDetails')
  if (adv && prov === 'custom') adv.open = true
  if (prov === 'ollama') {
    void fetchObModels({ silent: true })
  }
})
$('obApi')?.addEventListener('change', () => {
  obFetchSeq++
  renderObModelPicker([], '')
  syncObPlaceholders()
  syncObProxyBadge()
})
$('obBaseUrl')?.addEventListener('input', syncObProxyBadge)
$('obHttpProxy')?.addEventListener('input', syncObProxyBadge)
$('obNoProxy')?.addEventListener('input', syncObProxyBadge)
$('obModelSelect')?.addEventListener('change', e => {
  const val = e.currentTarget?.value || ''
  if (val && $('obModel')) $('obModel').value = val
})
$('obModel')?.addEventListener('input', e => {
  const sel = $('obModelSelect')
  if (!sel || sel.hidden) return
  const val = (e.currentTarget?.value || '').trim()
  sel.value = obFetchedModels.includes(val) ? val : ''
})
$('obEyeBtn')?.addEventListener('click', () => {
  const el = $('obApiKey')
  if (!el) return
  const nextShow = el.type === 'password'
  el.type = nextShow ? 'text' : 'password'
  if ($('obEyeBtn')) $('obEyeBtn').innerHTML = nextShow ? OB_EYE_SVG_HIDE : OB_EYE_SVG_SHOW
})
$('obClose')?.addEventListener('click', closeOnboardingWizard)
$('obMask')?.addEventListener('click', e => { if (e.target === $('obMask')) closeOnboardingWizard() })
$('obPickWs')?.addEventListener('click', () => { closeOnboardingWizard(); void fbOpen(ws()?.dir || '') })
$('obFetchModelsBtn')?.addEventListener('click', async e => {
  await fetchObModels({ btn: e.currentTarget, silent: false })
})
$('obTestBtn')?.addEventListener('click', async e => {
  await fetchObModels({ btn: e.currentTarget, silent: false })
})
$('obSaveBtn')?.addEventListener('click', async e => {
  const btn = e.currentTarget
  const out = await withBusy(btn, () => autoCall('/concierge/onboarding', {
    provider: $('obProvider')?.value || 'deepseek',
    api: $('obApi')?.value || '',
    baseUrl: ($('obBaseUrl')?.value || '').trim(),
    apiKey: ($('obApiKey')?.value || '').trim(),
    model: ($('obModel')?.value || '').trim(),
    reasoningEffort: ($('obReasoningEffort')?.value || '').trim(),
    httpProxy: ($('obHttpProxy')?.value || '').trim(),
    noProxy: ($('obNoProxy')?.value || '').trim(),
  }))
  if (out === undefined) return
  if (out?.error) { showToast(out.error, 'err'); return }
  showToast(out.restartHint || 'API 配置已保存', 'ok')
  const box = $('obTestRes')
  if (box) { box.className = 'ob-test-res on ok'; box.textContent = '✓ ' + (out.restartHint || '配置已写入本地 .env') }
  const reBtn = $('obRestartBtn')
  if (reBtn && out.desktopMode) reBtn.style.display = 'inline-flex'
  lastOnboardingData = null
  void load(true)
  if (view === 'system') void renderSystem()
  if (out.desktopMode && $('obAutoRestart')?.checked) {
    await triggerEngineRestart(btn)
  }
})
$('obRestartBtn')?.addEventListener('click', e => void triggerEngineRestart(e.currentTarget))

