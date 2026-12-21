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
    if (value === 'simple' && typeof sysTab !== 'undefined' && ['overview', 'prompts'].includes(sysTab)) sysTab = 'models'
    if (typeof paintEpoch === 'function') paintEpoch()
    if (typeof renderChat === 'function' && typeof view !== 'undefined' && view === 'chat') renderChat(true)
    if (typeof state !== 'undefined' && state.workspaces && state.workspaces.length && typeof renderNav === 'function') renderNav()
    if (typeof view !== 'undefined' && view === 'system' && typeof renderSystem === 'function') void renderSystem()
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
    if (typeof showToast === 'function') showToast(next === 'pro' ? '已切到专业版（工作记录 / 记忆 / 自动化）' : '已切回简洁模式', 'ok')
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
    if (isSimpleUiMode()) {
      // 简洁模式优先通用办公模板，程序员研发模板留在专业工作台。
      openMenu(rect.left, Math.max(12, rect.top - 220), [
        { label: '📋 写一份本周周报', onClick: () => fill('请根据我这周的工作内容，帮我写一份条理清晰的周报，分为「本周完成 / 进行中 / 下周计划」。\n') },
        { label: '📄 总结一份文档', onClick: () => fill('请帮我阅读当前文件夹里最重要的文档，用 5 条要点总结核心内容。') },
        { label: '✍️ 润色一段文字', onClick: () => fill('请帮我润色下面这段文字，让它更通顺、专业、简洁：\n') },
        { label: '🔎 对比两份文件', onClick: () => fill('请帮我对比当前文件夹里的两份文档，列出主要差异和修改建议：\n') },
        { label: '🧹 整理文件与资料', onClick: () => fill('请帮我整理当前文件夹里的文件，按类型归类并列出清晰的清单。') },
        { sep: true },
        { label: '⚙ 需要研发团队模板？切到专业版', onClick: () => window.__setUiMode?.('pro', true) },
      ])
      return
    }
    openMenu(rect.left, Math.max(12, rect.top - 220), [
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
// 面向普通用户的厂商卡片文案：首推 DeepSeek，每张卡片自带「3 步拿 Key」与费用预期。
const OB_PROVIDER_UI = {
  deepseek: {
    name: 'DeepSeek',
    badge: '新手推荐',
    desc: '国内直连 · 中文好 · 性价比高',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPh: 'sk-...',
    steps: ['打开 DeepSeek 开放平台并注册登录（手机号即可）', '进入「API Keys」页面，点击「创建 API Key」', '复制生成好的密钥（sk- 开头），粘贴到下方输入框'],
    cost: '按量付费：日常聊天通常每次只要几分钱，先充 5–10 元就能用很久；新用户常有赠送额度。',
  },
  openai: {
    name: 'OpenAI',
    badge: '',
    desc: 'GPT 系列 · 需要网络代理',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPh: 'sk-...',
    steps: ['打开 OpenAI 平台并登录', '进入 API Keys 页面，点击「Create new secret key」', '复制密钥粘贴到下方；国内网络通常需要在高级设置里填写代理地址'],
    cost: '按量付费：每次提问按字数与模型计费，建议先用便宜模型体验，并留意账户余额。',
  },
  anthropic: {
    name: 'Claude',
    badge: '',
    desc: '长文写作 · 需要网络代理',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPh: 'sk-ant-...',
    steps: ['打开 Anthropic Console 并登录', '进入 Settings → API Keys，点击「Create Key」', '复制密钥粘贴到下方；如访问缓慢，请在高级设置填写本地代理'],
    cost: '按量付费：按输入/输出字数计费，写作与长文整理效果较好。',
  },
  google: {
    name: 'Gemini',
    badge: '',
    desc: '多模态 · 需要网络代理',
    keyUrl: 'https://aistudio.google.com/app/apikey',
    keyPh: 'AIza...',
    steps: ['打开 Google AI Studio 并登录', '点击「Get API key」并创建密钥', '复制密钥粘贴到下方；如访问缓慢，请在高级设置填写本地代理'],
    cost: '有免费额度，超出后按量付费；适合处理图片、长文档等任务。',
  },
  siliconflow: {
    name: '硅基流动',
    badge: '',
    desc: '国内直连 · 多模型聚合',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    keyPh: 'sk-...',
    steps: ['打开硅基流动控制台并注册登录', '进入「账户与密钥」页面，点击新建密钥', '复制密钥粘贴到下方'],
    cost: '按量付费：常用开源模型价格较低，部分小模型有免费额度。',
  },
  ollama: {
    name: '本地 Ollama',
    badge: '免 Key · 离线',
    desc: '本地运行 · 不上传数据',
    keyUrl: 'https://ollama.com/download',
    keyPh: '本地 Ollama 可留空',
    steps: ['先在电脑上安装并启动 Ollama', '在终端执行一次 ollama pull qwen2.5:7b 下载模型', '回到这里点击「测试并保存」，无需填写 API Key'],
    cost: '免费，但会占用本机内存与显卡资源；首次下载模型需要一点时间。',
  },
  openrouter: {
    name: 'OpenRouter',
    badge: '',
    desc: '一个 Key 用多种模型',
    keyUrl: 'https://openrouter.ai/keys',
    keyPh: 'sk-or-v1-...',
    steps: ['打开 OpenRouter 并登录', '进入 Keys 页面，点击「Create Key」', '复制密钥粘贴到下方；访问海外服务可能需要代理'],
    cost: '按量付费：按所使用的模型计费，适合想对比不同模型的用户。',
  },
  custom: {
    name: '其他兼容服务',
    badge: '',
    desc: 'OneAPI / NewAPI 等网关',
    keyUrl: '',
    keyPh: 'sk-...',
    steps: ['在你的模型服务商控制台创建 API Key', '复制密钥并粘贴到下方', '展开「高级设置」填写接口地址（通常以 /v1 结尾）与接口协议'],
    cost: '费用取决于你的服务商与网关余额，请留意余额与限流。',
  },
}
const OB_EYE_SVG_SHOW = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
const OB_EYE_SVG_HIDE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>'
function obSavedMaskFor(prov) {
  const ob = lastOnboardingData
  if (!ob) return ''
  const byProv = ob.savedKeyMasks && typeof ob.savedKeyMasks === 'object' ? ob.savedKeyMasks[prov] : ''
  if (byProv) return String(byProv)
  return ob.provider === prov ? String(ob.apiKeyMasked || '') : ''
}
function renderObProviderGrid() {
  const grid = $('obProvGrid')
  if (!grid) return
  const cur = $('obProvider')?.value || 'deepseek'
  grid.innerHTML = Object.entries(OB_PROVIDER_UI).map(([id, p]) => `
    <button type="button" class="ob-prov-card${id === cur ? ' on' : ''}" data-ob-prov="${esc(id)}" role="radio" aria-checked="${id === cur ? 'true' : 'false'}">
      <span class="ob-prov-top"><b>${esc(p.name)}</b>${p.badge ? `<em class="ob-prov-badge">${esc(p.badge)}</em>` : ''}</span>
      <span class="ob-prov-desc">${esc(p.desc)}</span>
    </button>`).join('')
}
function syncObGuide() {
  const prov = $('obProvider')?.value || 'deepseek'
  const ui = OB_PROVIDER_UI[prov] || OB_PROVIDER_UI.custom
  const h = OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom
  const title = $('obGuideTitle')
  if (title) title.textContent = prov === 'ollama' ? '本地 Ollama 使用 3 步' : `如何获取 ${ui.name} API Key（3 步，约 2 分钟）`
  const steps = $('obGuideSteps')
  if (steps) steps.innerHTML = (ui.steps || []).map(s => `<li>${esc(s)}</li>`).join('')
  const cost = $('obGuideCost')
  if (cost) cost.textContent = ui.cost || ''
  const helpLink = $('obKeyHelpLink')
  if (helpLink) {
    if (ui.keyUrl) { helpLink.href = ui.keyUrl; helpLink.style.display = 'inline-flex' }
    else { helpLink.removeAttribute('href'); helpLink.style.display = 'none' }
  }
  const copyBtn = $('obCopyKeyUrlBtn')
  if (copyBtn) copyBtn.hidden = !ui.keyUrl
  void h
}
function syncObPlaceholders() {
  const prov = $('obProvider')?.value || 'deepseek'
  const api = $('obApi')?.value || (OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom).api
  const h = OB_PRESET_HINTS[prov] || OB_PRESET_HINTS.custom
  const ui = OB_PROVIDER_UI[prov] || OB_PROVIDER_UI.custom
  const defaultUrl = prov === 'custom'
    ? (api === 'anthropic-messages' ? 'https://api.anthropic.com' : api === 'google-generative-ai' ? 'https://generativelanguage.googleapis.com/v1beta' : h.url)
    : h.url
  const defaultModel = prov === 'custom'
    ? (api === 'anthropic-messages' ? 'claude-sonnet-4-20250514' : api === 'google-generative-ai' ? 'gemini-2.5-pro' : h.model)
    : h.model
  if ($('obBaseUrl')) $('obBaseUrl').placeholder = '留空默认：' + defaultUrl
  if ($('obModel')) $('obModel').placeholder = '留空默认：' + defaultModel
  const masked = obSavedMaskFor(prov)
  if ($('obApiKey')) $('obApiKey').placeholder = masked ? `已保存密钥：${masked}（留空保持不变）` : (ui.keyPh || h.keyPh)
  const hint = $('obKeyStatusHint')
  if (hint) {
    hint.textContent = masked
      ? `已保存 ${masked} · 留空沿用，或粘贴新 Key 覆盖`
      : (prov === 'ollama' ? '本地 Ollama 免 Key，可直接点「测试并保存」' : '还没有保存过密钥，粘贴后点「测试并保存」')
  }
  const clearBtn = $('obClearKeyBtn')
  if (clearBtn) {
    clearBtn.disabled = !masked
    clearBtn.textContent = masked ? `清除 ${ui.name} 已保存的 Key` : '清除当前厂商已保存 Key'
  }
  if ($('obEnvPathInline')) {
    const envPath = lastOnboardingData?.envFile || (lastOnboardingData?.desktopMode ? 'data/studio.env' : '~/.dsh/.env')
    $('obEnvPathInline').textContent = envPath
  }
  syncObGuide()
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
    httpProxy: ($('obHttpProxy')?.value || '').trim(),
    noProxy: ($('obNoProxy')?.value || '').trim(),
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
function obFormPayload() {
  return {
    provider: $('obProvider')?.value || 'deepseek',
    api: $('obApi')?.value || '',
    baseUrl: ($('obBaseUrl')?.value || '').trim(),
    apiKey: ($('obApiKey')?.value || '').trim(),
    model: ($('obModel')?.value || '').trim(),
    reasoningEffort: ($('obReasoningEffort')?.value || '').trim(),
    httpProxy: ($('obHttpProxy')?.value || '').trim(),
    noProxy: ($('obNoProxy')?.value || '').trim(),
  }
}
function showObTestResult(kind, text) {
  const box = $('obTestRes')
  if (!box) return
  box.className = 'ob-test-res on' + (kind ? ' ' + kind : '')
  box.textContent = text
}
function validateObKey(provider, apiKey) {
  if (provider === 'ollama' || apiKey || obSavedMaskFor(provider)) return true
  const ui = OB_PROVIDER_UI[provider] || OB_PROVIDER_UI.custom
  showObTestResult('err', `✕ 还没有填写 API Key。请先按上方 3 步指引，从 ${ui.name} 官网复制一个密钥粘贴进来。`)
  $('obApiKey')?.focus()
  return false
}
async function refreshOnboardingSummary() {
  try {
    const r = await fetch('/concierge/onboarding')
    if (r.ok) lastOnboardingData = await r.json()
  } catch {}
}
function applyObProvider(prov) {
  obFetchSeq++
  const safeProv = OB_PRESET_HINTS[prov] ? prov : 'custom'
  const h = OB_PRESET_HINTS[safeProv] || OB_PRESET_HINTS.custom
  if ($('obProvider')) $('obProvider').value = safeProv
  if ($('obApi')) $('obApi').value = h.api
  if ($('obBaseUrl')) $('obBaseUrl').value = ''
  if ($('obModel')) $('obModel').value = ''
  if ($('obApiKey')) { $('obApiKey').value = ''; $('obApiKey').type = 'password' }
  if ($('obEyeBtn')) { $('obEyeBtn').innerHTML = OB_EYE_SVG_SHOW; $('obEyeBtn').setAttribute('aria-pressed', 'false') }
  renderObProviderGrid()
  renderObModelPicker([], '')
  const testRes = $('obTestRes')
  if (testRes) { testRes.className = 'ob-test-res'; testRes.textContent = '' }
  syncObPlaceholders()
  syncObProxyBadge()
  const adv = $('obAdvDetails')
  if (adv && safeProv === 'custom') adv.open = true
  if (safeProv === 'ollama' || obSavedMaskFor(safeProv)) {
    void fetchObModels({ silent: true })
  }
}
async function openOnboardingWizard() {
  const mask = $('obMask')
  if (!mask) return
  await refreshOnboardingSummary()
  const ob = lastOnboardingData || { provider: 'deepseek', api: 'openai-completions', baseUrl: '', model: '', desktopMode: false }
  const provKey = OB_PRESET_HINTS[ob.provider] ? ob.provider : 'custom'
  if ($('obProvider')) $('obProvider').value = provKey
  if ($('obApi')) $('obApi').value = ob.api || OB_PRESET_HINTS[provKey].api
  if ($('obApiKey')) { $('obApiKey').value = ''; $('obApiKey').type = 'password' }
  if ($('obEyeBtn')) { $('obEyeBtn').innerHTML = OB_EYE_SVG_SHOW; $('obEyeBtn').setAttribute('aria-pressed', 'false') }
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
  renderObProviderGrid()
  syncObPlaceholders()
  syncObProxyBadge()
  renderObModelPicker([], '')
  const testRes = $('obTestRes')
  if (testRes) { testRes.className = 'ob-test-res'; testRes.textContent = '' }
  const reBtn = $('obRestartBtn')
  if (reBtn) reBtn.style.display = 'none'
  const autoRow = $('obAutoRestartRow')
  if (autoRow) autoRow.hidden = !ob.desktopMode
  mask.classList.add('on')
  // 已保存过密钥的厂商直接聚焦主按钮；新用户聚焦密钥输入框。
  setTimeout(() => {
    if (!obSavedMaskFor(provKey) && provKey !== 'ollama') $('obApiKey')?.focus()
    else $('obSaveBtn')?.focus()
  }, 40)
  // Auto-fetch available models in the background when the provider is already configured (or Ollama local).
  if (ob.configured || ob.provider === 'ollama' || obSavedMaskFor(provKey)) {
    void fetchObModels({ silent: true })
  }
}
$('obProvGrid')?.addEventListener('click', e => {
  const card = e.target.closest('[data-ob-prov]')
  if (!card) return
  const prov = card.dataset.obProv || 'deepseek'
  if (prov === ($('obProvider')?.value || '')) return
  applyObProvider(prov)
})
$('obProvider')?.addEventListener('change', () => applyObProvider($('obProvider')?.value || 'deepseek'))
$('obCopyKeyUrlBtn')?.addEventListener('click', async () => {
  const prov = $('obProvider')?.value || 'deepseek'
  const url = (OB_PROVIDER_UI[prov] || OB_PROVIDER_UI.custom).keyUrl || ''
  if (!url) return
  let copied = false
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(url)
      copied = true
    }
  } catch {}
  if (!copied) {
    try {
      const ta = document.createElement('textarea')
      ta.value = url
      ta.setAttribute('readonly', '')
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
      document.body.appendChild(ta)
      ta.select()
      copied = Boolean(document.execCommand('copy'))
      ta.remove()
    } catch {}
  }
  if (copied) showToast('官网网址已复制：' + url, 'ok')
  else showObTestResult('err', '复制失败，请手动在浏览器打开：' + url)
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
  if ($('obEyeBtn')) {
    $('obEyeBtn').innerHTML = nextShow ? OB_EYE_SVG_HIDE : OB_EYE_SVG_SHOW
    $('obEyeBtn').setAttribute('aria-pressed', nextShow ? 'true' : 'false')
  }
})
$('obMask')?.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key !== 'Enter') return
  const t = e.target
  if (!t || t.tagName !== 'INPUT' || t.type === 'checkbox' || t.type === 'radio') return
  const saveBtn = $('obSaveBtn')
  if (saveBtn && !saveBtn.disabled && !saveBtn.dataset.busy) { e.preventDefault(); saveBtn.click() }
})
$('obClose')?.addEventListener('click', closeOnboardingWizard)
$('obMask')?.addEventListener('click', e => { if (e.target === $('obMask')) closeOnboardingWizard() })
$('obPickWs')?.addEventListener('click', () => { closeOnboardingWizard(); void fbOpen(ws()?.dir || '') })
$('obFetchModelsBtn')?.addEventListener('click', async e => {
  const payload = obFormPayload()
  if (!validateObKey(payload.provider, payload.apiKey)) return
  await fetchObModels({ btn: e.currentTarget, silent: false })
})
$('obTestBtn')?.addEventListener('click', async e => {
  const payload = obFormPayload()
  if (!validateObKey(payload.provider, payload.apiKey)) return
  await fetchObModels({ btn: e.currentTarget, silent: false })
})
async function saveOnboardingConfig(btn) {
  const out = await withBusy(btn, () => autoCall('/concierge/onboarding', obFormPayload()))
  if (out === undefined) return null
  if (out?.error) {
    showObTestResult('err', '✕ ' + out.error)
    showToast(out.error, 'err')
    return null
  }
  showToast(out.restartHint || 'API 配置已保存', 'ok')
  showObTestResult('ok', '✓ ' + (out.restartHint || '配置已保存'))
  const reBtn = $('obRestartBtn')
  if (reBtn && out.desktopMode) reBtn.style.display = 'inline-flex'
  if ($('obApiKey')) $('obApiKey').value = ''
  await refreshOnboardingSummary()
  renderObProviderGrid()
  syncObPlaceholders()
  syncObProxyBadge()
  void load(true)
  if (view === 'system') void renderSystem()
  if (out.desktopMode && $('obAutoRestart')?.checked) {
    await triggerEngineRestart(btn)
  }
  return out
}
$('obSaveBtn')?.addEventListener('click', async e => {
  const btn = e.currentTarget
  const payload = obFormPayload()
  if (!validateObKey(payload.provider, payload.apiKey)) return
  showObTestResult('', '正在测试连接，通过后会自动保存配置…')
  const test = await withBusy(btn, () => autoCall('/concierge/onboarding/test', payload))
  if (test === undefined) return
  if (test?.error) { showObTestResult('err', '✕ ' + test.error); return }
  if (!test?.ok) {
    showObTestResult('err', '✕ ' + (test?.detail || '连接测试未通过，请检查 Key 与网络后重试') +
      '\n如果只想先把配置写入本机，可展开「高级设置」点「跳过测试直接保存」。')
    return
  }
  renderObModelPicker(test.models || [], '')
  showObTestResult('ok', '✓ 连接成功，正在保存配置…' + (test.detail ? `（${test.detail}）` : ''))
  await saveOnboardingConfig(btn)
})
$('obSaveDirectBtn')?.addEventListener('click', async e => {
  const payload = obFormPayload()
  if (!validateObKey(payload.provider, payload.apiKey)) return
  await saveOnboardingConfig(e.currentTarget)
})
$('obClearKeyBtn')?.addEventListener('click', async e => {
  const btn = e.currentTarget
  if (btn.disabled) return
  const prov = $('obProvider')?.value || 'deepseek'
  const ui = OB_PROVIDER_UI[prov] || OB_PROVIDER_UI.custom
  const ok = await openModal({
    title: `清除 ${ui.name} 已保存的 API Key？`,
    message: '清除后只移除保存在本机的这一个厂商密钥，其他厂商的密钥不受影响；已有模型暂时无法使用，直到重新填写。',
    okText: '确认清除',
    danger: true,
  })
  if (!ok) return
  const out = await withBusy(btn, () => autoCall('/concierge/onboarding', { provider: prov, clearApiKey: true }))
  if (out === undefined) return
  if (out?.error) { showToast(out.error, 'err'); return }
  showToast(`已清除 ${ui.name} 的本地密钥`, 'ok')
  showObTestResult('ok', `✓ 已清除 ${ui.name} 的本地 API Key`)
  if ($('obApiKey')) $('obApiKey').value = ''
  await refreshOnboardingSummary()
  renderObProviderGrid()
  syncObPlaceholders()
  syncObProxyBadge()
  if (view === 'system') void renderSystem()
})
$('obRestartBtn')?.addEventListener('click', e => void triggerEngineRestart(e.currentTarget))

// ── 首次启动 3 步新手引导（是什么 → 怎么用 → 立即去配置 API Key / 先看界面）──
let guideStep = 0
let guideOpen = false
let guideAutoChecked = false
const GUIDE_PAGES = [
  {
    title: '欢迎使用 Superagent Studio',
    sub: '你电脑上的 AI 协作助手，30 秒了解它能帮你做什么',
    html: `<div class="guide-hero">
        <div class="guide-hero-ic">✦</div>
        <p>Superagent Studio 是你电脑上的 AI 协作助手，可以直接帮你读文件夹、写方案、做 PPT、整理资料。</p>
      </div>
      <div class="guide-grid">
        <div class="guide-card"><b>📂 会读你的文件</b><span>把文件夹交给它，帮你梳理目录、总结文档、找重点。</span></div>
        <div class="guide-card"><b>📝 帮你出成果</b><span>起草方案、周报、PPT 大纲，右侧可以直接预览。</span></div>
        <div class="guide-card"><b>🛡 改文件可撤回</b><span>每次改动都能先看差异，不满意可一键撤回。</span></div>
      </div>
      <div class="guide-note">所有对话与数据都保存在你自己的电脑上。</div>`,
  },
  {
    title: '3 步就能开始用',
    sub: '像聊天一样提需求，剩下的交给助手',
    html: `<ol class="guide-steps-big">
        <li><b>接入一个 AI 模型</b><span>打开左侧「设置 → 模型设置」，粘贴一次 API Key 即可（推荐 DeepSeek，2 分钟拿到）。</span></li>
        <li><b>用大白话提需求</b><span>在输入框直接说你想做什么，或点击空页面上的示例卡片。</span></li>
        <li><b>看结果、可撤回</b><span>生成的文档可在右侧画布预览；文件改动前可先「查看改动」，不满意可一键撤回。</span></li>
      </ol>`,
  },
  {
    title: '准备好开始了吗？',
    sub: '推荐先用 DeepSeek，注册后按 3 步指引即可拿到 API Key',
    html: `<div class="guide-start">
        <div class="guide-start-card"><b>还没有接入 AI 模型？</b><span>推荐 DeepSeek，国内直连、按量付费，先充几元就能用很久。</span></div>
        <div class="guide-start-card"><b>想先熟悉一下界面？</b><span>可以先看看示例卡片和知识库；随时可在左侧「引导」或「设置」里重新打开本引导。</span></div>
      </div>`,
  },
]
function paintBeginnerGuide() {
  const page = GUIDE_PAGES[guideStep] || GUIDE_PAGES[0]
  if ($('guideHeading')) $('guideHeading').textContent = page.title
  if ($('guideSub')) $('guideSub').textContent = page.sub
  if ($('guideBody')) $('guideBody').innerHTML = page.html
  document.querySelectorAll('#guideDots .guide-dot').forEach(el => {
    const i = Number(el.dataset.gstep)
    el.classList.toggle('on', i === guideStep)
    el.classList.toggle('done', i < guideStep)
  })
  const foot = $('guideFoot')
  if (!foot) return
  if (guideStep >= GUIDE_PAGES.length - 1) {
    foot.innerHTML = `<button type="button" class="mini" data-guide-act="prev">← 上一步</button>
      <button type="button" data-guide-act="explore">先看看界面</button>
      <button type="button" class="primary" data-guide-act="config">⚡ 去配置 AI 模型（推荐 DeepSeek）</button>`
  } else {
    foot.innerHTML = `<button type="button" data-guide-act="skip">跳过引导</button>
      <button type="button" class="primary" data-guide-act="next">下一步 →</button>`
  }
}
function markGuideDone() {
  onboardingDonePref = true
  try { localStorage.setItem('concierge-onboarding-done', '1') } catch {}
  if (typeof savePrefsToServer === 'function') savePrefsToServer({ onboardingDone: true })
}
function openBeginnerGuide(step = 0) {
  const mask = $('guideMask')
  if (!mask) return
  guideStep = Math.max(0, Math.min(GUIDE_PAGES.length - 1, Number(step) || 0))
  guideOpen = true
  paintBeginnerGuide()
  mask.classList.add('on')
}
function closeBeginnerGuide(markDone = true) {
  $('guideMask')?.classList.remove('on')
  guideOpen = false
  if (markDone) markGuideDone()
}
function maybeOpenBeginnerGuide() {
  if (guideAutoChecked || guideOpen) return
  if (!state || !state.ready) return
  guideAutoChecked = true
  if (state.prefs && state.prefs.onboardingDone === true) onboardingDonePref = true
  const hasHistory = ((state.sent?.length || 0) + (state.replies?.length || 0) + (state.tickets?.length || 0)) > 0
    || (state.workspaces?.length || 0) > 1
  if (onboardingDonePref || state.ready.apiConfigured === true || hasHistory) {
    if (!onboardingDonePref && (state.ready.apiConfigured === true || hasHistory)) markGuideDone()
    return
  }
  setTimeout(() => { if (!guideOpen && !onboardingDonePref) openBeginnerGuide(0) }, 320)
}
$('railGuide')?.addEventListener('click', () => openBeginnerGuide(0))
$('sysGuideBtn')?.addEventListener('click', () => openBeginnerGuide(0))
$('guideClose')?.addEventListener('click', () => closeBeginnerGuide(true))
$('guideMask')?.addEventListener('click', e => { if (e.target === $('guideMask')) closeBeginnerGuide(true) })
$('guideDots')?.addEventListener('click', e => {
  const dot = e.target.closest('[data-gstep]')
  if (!dot) return
  guideStep = Number(dot.dataset.gstep) || 0
  paintBeginnerGuide()
})
$('guideFoot')?.addEventListener('click', e => {
  const btn = e.target.closest('[data-guide-act]')
  if (!btn) return
  const act = btn.dataset.guideAct
  if (act === 'next') { guideStep = Math.min(GUIDE_PAGES.length - 1, guideStep + 1); paintBeginnerGuide(); return }
  if (act === 'prev') { guideStep = Math.max(0, guideStep - 1); paintBeginnerGuide(); return }
  if (act === 'skip' || act === 'explore') { closeBeginnerGuide(true); return }
  if (act === 'config') { closeBeginnerGuide(true); void openOnboardingWizard(); return }
})

// ── 窄屏温和提示（<640px 建议使用电脑端，可记住选择）──
function paintNarrowBanner() {
  const bar = $('narrowBanner')
  if (!bar) return
  const narrow = window.innerWidth < 640
  bar.hidden = !(narrow && !narrowWarnDismissed)
}
$('narrowBannerClose')?.addEventListener('click', () => {
  narrowWarnDismissed = true
  try { localStorage.setItem('concierge-narrow-dismissed', '1') } catch {}
  if (typeof savePrefsToServer === 'function') savePrefsToServer({ narrowWarnDismissed: true })
  paintNarrowBanner()
})
window.addEventListener('resize', () => { if (typeof paintNarrowBanner === 'function') paintNarrowBanner() })
