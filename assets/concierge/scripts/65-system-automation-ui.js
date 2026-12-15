// ── 设置视图（简洁模式：模型设置 / 外观与通知 / 数据与维护；专业模式追加概览与健康 / 系统提示词）──
let sysSeq = 0
let sysTab = 'models'
let lastSysData = null
let lastCleanupData = null
let lastOnboardingData = null
let lastMcpData = null
let lastPromptsData = null
let lastBackupData = null
let promptDraft = null
let promptDirty = false
let promptPartSel = 'runtime/shared'
let promptPartFilter = 'all'
let promptShowDefault = false
let promptPreviewData = null
let promptPreviewRole = 'orchestrator'
const PROMPT_PART_META = {
  'runtime/shared': { title: '全局共享约束', desc: '对话助手与所有任务执行共同遵守的底层原则' },
  'runtime/orchestrator': { title: '对话助手角色', desc: '负责理解需求、评估请求与汇总回复的主会话人设' },
  'runtime/worker': { title: '任务执行角色', desc: '在独立临时副本中执行具体任务的后台角色人设' },
  'runtime/subscriptions': { title: '线索订阅规范', desc: '如何关联与跟踪相关会话线程上下文' },
  'runtime/replies': { title: '回复与通知规范', desc: '何时发消息、回复字数与表达方式' },
  'runtime/dispatch': { title: '任务安排规范', desc: '对话助手如何安排、关联或忽略任务' },
  'runtime/work': { title: '任务执行规范', desc: '任务执行角色接单、确认、提问与交接的工作流' },
  'runtime/admission': { title: '主动评估准入', desc: '主动候选事件的筛选与忽略标准' },
  'runtime/handoff/orchestrator': { title: '对话助手交接指令', desc: '对话助手处理子任务交接时的指导' },
  'runtime/handoff/worker': { title: '任务执行交接指令', desc: '任务执行角色移交或退回越界请求时的指导' },
  'runtime/environment': { title: '运行环境模板', desc: '动态注入当前环境变量的模板（须保留占位符）' },
  'runtime/policy': { title: '策略规则模板', desc: '启用主动规则时的模板（须保留占位符）' },
  'runtime/policy/none': { title: '无规则策略模板', desc: '未启用任何主动规则时的模板（须保留占位符）' },
  'skill/feishu': { title: '飞书内置技能', desc: '操作飞书消息/文档时的内置说明' },
  'skill/github': { title: 'GitHub 内置技能', desc: '操作 GitHub Issue/PR 时的内置说明' },
}
function clonePromptConfig(cfg) {
  const c = cfg || {}
  const overrides = {}
  for (const [k, v] of Object.entries(c.overrides || {})) {
    if (v && typeof v.text === 'string') overrides[k] = { text: v.text, ...(v.base ? { base: v.base } : {}) }
  }
  return {
    communication: String(c.communication ?? ''),
    scope: String(c.scope ?? ''),
    delivery: String(c.delivery ?? ''),
    skills: { ...(c.skills || {}) },
    ...(Object.keys(overrides).length ? { overrides } : {}),
  }
}
function ensurePromptDraft() {
  if (!promptDraft && lastPromptsData?.current?.config) {
    promptDraft = clonePromptConfig(lastPromptsData.current.config)
    promptDirty = false
  }
  return promptDraft
}
async function loadPromptsData(force = false) {
  if (lastPromptsData && !force) return lastPromptsData
  const res = await fetch('/concierge/prompts')
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || ('HTTP ' + res.status))
  lastPromptsData = data
  if (!promptDirty || force) {
    promptDraft = clonePromptConfig(data.current?.config)
    promptDirty = false
  }
  return data
}
function promptPayloadForSave(draft) {
  const out = {
    communication: String(draft.communication ?? ''),
    scope: String(draft.scope ?? ''),
    delivery: String(draft.delivery ?? ''),
    skills: { ...(draft.skills || {}) },
  }
  const cleanOverrides = {}
  const partMap = new Map((lastPromptsData?.parts || []).map(p => [p.key, p]))
  for (const [k, v] of Object.entries(draft.overrides || {})) {
    const built = partMap.get(k)
    if (!built || !v || typeof v.text !== 'string') continue
    if (v.text === built.text) continue
    cleanOverrides[k] = { text: v.text, ...(v.base ? { base: v.base } : { base: built.base }) }
  }
  if (Object.keys(cleanOverrides).length) out.overrides = cleanOverrides
  return out
}
function updatePromptQuotaUI() {
  const draft = ensurePromptDraft()
  if (!draft || !lastPromptsData) return
  const used = JSON.stringify(promptPayloadForSave(draft)).length
  const max = lastPromptsData.maxChars || 60000
  const pct = Math.min(100, Math.round((used / max) * 100))
  const txt = $('promptQuotaText')
  if (txt) txt.textContent = `${used.toLocaleString()} / ${max.toLocaleString()} 字符 (${pct}%)`
  const fill = $('promptQuotaFill')
  if (fill) {
    fill.style.width = Math.max(2, pct) + '%'
    fill.classList.toggle('warn', pct >= 75 && pct < 95)
    fill.classList.toggle('hot', pct >= 95)
  }
  const badge = $('promptDirtyBadge')
  if (badge) {
    badge.textContent = promptDirty ? '有未保存修改' : `已同步 · Rev #${lastPromptsData.current?.revision ?? 0}`
    badge.className = 'sys-pill ' + (promptDirty ? 'warn' : 'ok')
  }
}
function fmtBytes(b) {
  const n = Number(b) || 0
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  if (n >= 1024) return Math.round(n / 1024) + ' KB'
  return n + ' B'
}
function formatAgeHours(h) {
  const n = Number(h) || 0
  if (n >= 24) return Math.round(n / 24) + ' 天前'
  if (n >= 1) return n + ' 小时前'
  return '刚刚'
}
function paintSystemTab() {
  const body = $('sysBody')
  if (!body || !lastSysData) return
  const pro = document.documentElement.getAttribute('data-ui-mode') === 'pro'
  if (!pro && (sysTab === 'overview' || sysTab === 'prompts')) sysTab = 'models'
  const sys = lastSysData
  const healthEntries = Object.entries(sys.health || {})
  const errCount = healthEntries.filter(([, v]) => v && v.state === 'error').length + (sys.setupProblem ? 1 : 0)
  const okCount = healthEntries.filter(([, v]) => v && v.state === 'ready').length
  const pendingHist = sys.pendingHistory || state.pendingHistory || []
  const badgeCount = errCount + pendingHist.length
  const sb = $('railSysBadge')
  if (sb) { sb.textContent = String(badgeCount); sb.classList.toggle('on', badgeCount > 0); sb.classList.toggle('err', errCount > 0); }
  const ex = sys.executor || {}
  const ctx = sys.context || state.context
  const ctxPct = ctx && typeof ctx.ratio === 'number' ? Math.round(ctx.ratio * 100) : null
  const pastEpochs = (ws()?.epochs ?? []).slice().sort((a, b) => b.epoch - a.epoch)
  const defModel = modelCatalog?.default
  const stateLabel = st => st === 'ready' ? ['ok', '正常'] : st === 'paused' ? ['warn', '暂停'] : st === 'starting' ? ['', '启动中'] : ['bad', '异常']
  const COMP_NAMES = {
    runtime: '运行引擎', context: '上下文计量', relay: '消息中继', notice: '状态通知',
    launch: '任务启动', delivery: '结果投递', assessment: '意图评估队列', reply: '自动回复',
    evals: '评估健康度', models: '模型额度', github: 'GitHub 来源', chat: '对话来源', feishu: '飞书来源',
  }
  const ap = window.__getAppearance ? window.__getAppearance() : { skin: 'studio', themePref: 'auto', font: 'system', fontSize: 14 }
  const fontOpts = window.__FONT_OPTIONS || []
  const hasEvalErr = sys.health?.evals?.state === 'error'
  document.querySelectorAll('#sysTabs .auto-tab').forEach(b => b.classList.toggle('on', b.dataset.systab === sysTab))

  if (sysTab === 'appearance') {
    const curFontName = (fontOpts.find(f => f.id === ap.font) || { name: '系统无衬线' }).name
    body.innerHTML = `<div class="sys-stack">
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>主题与风格</h3>
          <span class="sys-pill">${ap.skin === 'amber' ? 'Amber 控制台' : 'Studio 现代风'}</span>
        </div>
        <div class="set-list">
          <div class="set-row">
            <div class="set-info">
              <b>界面模式</b>
              <small>简洁模式只保留对话、知识库与设置；专业工作台额外展示工作记录、记忆中心与自动化</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${document.documentElement.getAttribute('data-ui-mode') !== 'pro' ? 'on' : ''}" data-sys="uimode" data-val="simple">简洁模式</button>
                <button class="${document.documentElement.getAttribute('data-ui-mode') === 'pro' ? 'on' : ''}" data-sys="uimode" data-val="pro">专业工作台</button>
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>明暗模式</b>
              <small>可跟随操作系统自动切换，或手动锁定浅色 / 深色</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${ap.themePref === 'auto' ? 'on' : ''}" data-sys="theme" data-val="auto">跟随系统</button>
                <button class="${ap.themePref === 'light' ? 'on' : ''}" data-sys="theme" data-val="light">浅色</button>
                <button class="${ap.themePref === 'dark' ? 'on' : ''}" data-sys="theme" data-val="dark">深色</button>
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>视觉风格</b>
              <small>Studio 为现代柔和桌面风；Amber 为高对比度控制台风</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${ap.skin === 'studio' ? 'on' : ''}" data-sys="skin" data-val="studio">Studio 现代风</button>
                <button class="${ap.skin === 'amber' ? 'on' : ''}" data-sys="skin" data-val="amber">Amber 控制台</button>
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>消息列布局</b>
              <small>调整对话区域的阅读宽度与对齐方式</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${document.documentElement.getAttribute('data-width') !== 'full' ? 'on' : ''}" data-sys="width" data-val="center">居中阅读列</button>
                <button class="${document.documentElement.getAttribute('data-width') === 'full' ? 'on' : ''}" data-sys="width" data-val="full">满宽铺开</button>
              </div>
              <div class="seg">
                <button class="${document.documentElement.getAttribute('data-align') !== 'left' ? 'on' : ''}" data-sys="align" data-val="center">居中对齐</button>
                <button class="${document.documentElement.getAttribute('data-align') === 'left' ? 'on' : ''}" data-sys="align" data-val="left">靠左对齐</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>字体与字号</h3>
          <span class="sys-pill">${esc(curFontName)} · ${ap.fontSize}px</span>
        </div>
        <div class="set-list">
          <div class="set-row">
            <div class="set-info">
              <b>界面字体</b>
              <small>立即应用于侧栏、对话气泡、任务卡与设置页</small>
            </div>
            <div class="set-ctrl">
              <div class="font-grid">
                ${fontOpts.map(f => `<button class="font-chip ${ap.font === f.id ? 'on' : ''}" data-sys="font" data-val="${esc(f.id)}">${esc(f.name)}</button>`).join('')}
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>基础字号</b>
              <small>12px – 18px 连续调节，输入框与按钮高度自动等比匹配</small>
            </div>
            <div class="set-ctrl">
              <div class="size-bar">
                <button class="mini" data-sys="fontsize" data-val="${Math.max(12, ap.fontSize - 0.5)}">A-</button>
                <input class="size-slider" id="sysFontSlider" type="range" min="12" max="18" step="0.5" value="${ap.fontSize}" />
                <button class="mini" data-sys="fontsize" data-val="${Math.min(18, ap.fontSize + 0.5)}">A+</button>
                <span class="size-val" id="sysFontVal">${ap.fontSize}px</span>
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>快捷档位</b>
              <small>一键切换常用阅读密度</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${ap.fontSize === 12.5 ? 'on' : ''}" data-sys="fontsize" data-val="12.5">紧凑</button>
                <button class="${ap.fontSize === 14 ? 'on' : ''}" data-sys="fontsize" data-val="14">标准</button>
                <button class="${ap.fontSize === 15.5 ? 'on' : ''}" data-sys="fontsize" data-val="15.5">舒适</button>
                <button class="${ap.fontSize === 17 ? 'on' : ''}" data-sys="fontsize" data-val="17">大号</button>
              </div>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>系统桌面通知</b>
              <small>窗口最小化或切到后台时，任务完成、失败或需要你确认时弹出系统提醒（点击直达任务）</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${isDesktopNotifyEnabled() ? 'on' : ''}" data-sys="notify-toggle" data-val="on">开启</button>
                <button class="${!isDesktopNotifyEnabled() ? 'on' : ''}" data-sys="notify-toggle" data-val="off">关闭</button>
              </div>
              <button class="mini" data-sys="notify-test">发测试通知</button>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>关闭窗口时（Windows 桌面版）</b>
              <small>智能模式：没有启用的定时任务或订阅源时，点右上角 × 会直接退出；有任务在后台运行时最小化到系统托盘并提醒你。也可以固定为其中一种。</small>
            </div>
            <div class="set-ctrl">
              <div class="seg">
                <button class="${closeActionPref === 'auto' ? 'on' : ''}" data-sys="close-action" data-val="auto">智能（推荐）</button>
                <button class="${closeActionPref === 'tray' ? 'on' : ''}" data-sys="close-action" data-val="tray">最小化到托盘</button>
                <button class="${closeActionPref === 'exit' ? 'on' : ''}" data-sys="close-action" data-val="exit">直接退出</button>
              </div>
            </div>
          </div>
        </div>
        <div class="preview-box">
          <div class="dnote">实时排版预览</div>
          <div class="row bot" style="margin:0">
            <div class="av" style="--role:#6366f1">开</div>
            <div class="stack" style="max-width:100%">
              <div class="bubble">已完成代码修改并通过 28 条单元测试，文字大小、行距与按钮高度会随上方设置即时联动。</div>
            </div>
          </div>
        </div>
      </div>
    </div>`
    return
  }

  if (sysTab === 'models') {
    const ob = lastOnboardingData || { configured: false, provider: 'deepseek', baseUrl: '', model: '', reasoningEffort: '', apiKeyMasked: '', envFile: '', hasGit: true }
    const effVal = ob.reasoningEffort || defModel?.reasoningEffort || ''
    const evalOv = modelCatalog?.overrides?.evalModel || null
    const execOv = modelCatalog?.overrides?.executorModel || null
    const fmtOv = ov => ov ? (ov.model + (ov.reasoningEffort ? ' · ' + effortLabel(ov.reasoningEffort) : '')) : '跟随部署默认'
    const envPath = ob.envFile || (ob.desktopMode ? 'data/studio.env' : '~/.dsh/.env')
    body.innerHTML = `<div class="sys-stack">
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>AI 模型接入</h3>
          <span class="sys-pill ${ob.configured ? 'ok' : 'warn'}">${defModel ? esc(defModel.provider + ' / ' + defModel.model) : (ob.configured ? '已配置密钥' : '待配置 API Key')}</span>
        </div>
        <div class="dnote">首次使用或更换模型服务商时，点下方按钮打开配置向导：选厂商 → 粘贴 API Key → 测试并保存。密钥会以<b>明文</b>保存在本机 <span class="mono">${esc(envPath)}</span>，不会上传给第三方；<b>切勿把整个 data/ 文件夹或 studio.env 分享给别人</b>。</div>
        <div class="sys-actions">
          <button class="mini brand" data-sys="onboarding-edit">${ob.configured ? '修改模型 / 密钥' : '⚡ 立即配置 API Key'}</button>
          ${ob.desktopMode ? `<button class="mini" data-sys="restart-engine">🔄 重启后台服务</button>` : ''}
          <span class="sys-pill">思考强度：${esc(effVal ? effortLabel(effVal) : '默认（跟随模型）')}</span>
          ${ob.apiKeyMasked ? `<span class="sys-pill">当前密钥：${esc(ob.apiKeyMasked)}</span>` : ''}
          ${ob.baseUrl ? `<span class="sys-pill mono">${esc(ob.baseUrl)}</span>` : ''}
        </div>
      </div>
      ${pro ? `<div class="sys-card">
        <div class="sys-card-head">
          <h3>对话助手与任务执行的思考强度</h3>
          <span class="sys-pill">保存即生效</span>
        </div>
        <div class="set-list">
          <div class="set-row">
            <div class="set-info">
              <b>对话助手（回复与安排任务）</b>
              <small>建议设为「关闭」或「轻量思考」，大幅缩短等待首字时间</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${esc(fmtOv(evalOv))}</span>
              <button class="mini" data-sys="role-override" data-target="eval">配置</button>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>任务执行（读写文件与运行命令）</b>
              <small>负责实际开发、调试与排查，可按需选择「适中」或「深度思考」</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${esc(fmtOv(execOv))}</span>
              <button class="mini" data-sys="role-override" data-target="executor">配置</button>
            </div>
          </div>
        </div>
      </div>
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>成员级模型与思考强度覆盖</h3>
          <span class="sys-pill">${(state.roles || []).length} 位成员</span>
        </div>
        <div class="set-list">
          ${(state.roles || []).map(role => `<div class="set-row">
            <div style="display:flex;align-items:center;gap:12px;flex:1 1 240px;min-width:0">
              <span class="nav-av" style="--role:${esc(safeColor(role.color))}">${esc((role.name || '?')[0])}</span>
              <div class="set-info">
                <b>${esc(role.name)}</b>
                <small>${esc((role.prompt || '').slice(0, 72) || '未填写职责说明')}</small>
              </div>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${esc(role.model ? (role.model.model + (role.model.reasoningEffort ? ' · ' + effortLabel(role.model.reasoningEffort) : '')) : '跟随默认')}</span>
              <button class="mini" data-sys="role-prompt" data-role="${esc(role.id)}">改职责</button>
              <button class="mini" data-sys="role-model" data-role="${esc(role.id)}">改模型</button>
            </div>
          </div>`).join('')}
        </div>
      </div>` : `<div class="sys-card">
        <div class="sys-card-head">
          <h3>需要更细的模型分配？</h3>
          <span class="sys-pill">专业版</span>
        </div>
        <div class="dnote">切到「专业版」后，可以为对话助手、任务执行器和每位成员分别指定模型与思考强度。</div>
      </div>`}
    </div>`
    return
  }

  if (sysTab === 'prompts') {
    if (!lastPromptsData) {
      body.innerHTML = '<div class="auto-empty">读取系统提示词配置…</div>'
      void loadPromptsData(false).then(() => { if (sysTab === 'prompts') paintSystemTab() })
        .catch(err => { if (sysTab === 'prompts') body.innerHTML = `<div class="sys-stack"><div class="sys-card"><div class="card-warn">读取系统提示词失败：${esc(err.message)}</div></div></div>` })
      return
    }
    const pdata = lastPromptsData
    const draft = ensurePromptDraft()
    const defaults = pdata.defaults || { communication: '', scope: '', delivery: '' }
    const parts = pdata.parts || []
    const overrides = draft.overrides || {}
    const overrideKeys = new Set(Object.keys(overrides).filter(k => {
      const built = parts.find(p => p.key === k)
      return built && overrides[k]?.text !== built.text
    }))
    const filteredParts = parts.filter(p => {
      if (promptPartFilter === 'orchestrator') return (p.roles || []).includes('orchestrator')
      if (promptPartFilter === 'worker') return (p.roles || []).includes('worker')
      if (promptPartFilter === 'modified') return overrideKeys.has(p.key)
      return true
    })
    const activePart = filteredParts.find(p => p.key === promptPartSel) || parts.find(p => p.key === promptPartSel) || filteredParts[0] || parts[0]
    if (activePart) promptPartSel = activePart.key
    const activeMeta = activePart ? (PROMPT_PART_META[activePart.key] || { title: activePart.key, desc: '' }) : null
    const activeText = activePart ? (overrides[activePart.key]?.text ?? activePart.text) : ''
    const activeModified = activePart ? overrideKeys.has(activePart.key) : false
    const payloadLen = JSON.stringify(promptPayloadForSave(draft)).length
    const maxChars = pdata.maxChars || 60000
    const pct = Math.min(100, Math.round((payloadLen / maxChars) * 100))
    const revisions = pdata.revisions || []
    const teamDefs = [
      { key: 'communication', title: '沟通风格与回复规范', hint: '控制 AI 如何组织语言、何时发言以及是否附带固定前缀说明' },
      { key: 'scope', title: '任务边界与停手条件', hint: '规定任务可以推进到哪一步、什么时候应暂停并交给人确认' },
      { key: 'delivery', title: '交付标准与验收要求', hint: '定义代码/文档提交、验证证据与自动合并前必须满足的条件' },
    ]
    body.innerHTML = `<div class="sys-stack">
      <div class="prompt-bar">
        <span class="sys-pill ${promptDirty ? 'warn' : 'ok'}" id="promptDirtyBadge">${promptDirty ? '有未保存修改' : '已同步 · Rev #' + (pdata.current?.revision ?? 0)}</span>
        <div class="prompt-quota">
          <div class="dock-bar" style="width:110px;height:6px;flex:none"><div class="dock-fill ${pct >= 95 ? 'hot' : pct >= 75 ? 'warn' : ''}" id="promptQuotaFill" style="width:${Math.max(2, pct)}%"></div></div>
          <span id="promptQuotaText">${payloadLen.toLocaleString()} / ${maxChars.toLocaleString()} 字符 (${pct}%)</span>
        </div>
        <div class="sys-actions">
          <button class="mini" data-sys="prompt-preview">预览完整提示词</button>
          <button class="mini" data-sys="prompt-reload">放弃草稿</button>
          <button class="mini danger" data-sys="prompt-restore-all">恢复全部默认</button>
          <button class="mini brand" data-sys="prompt-save">保存并立即生效</button>
        </div>
      </div>

      ${promptPreviewData ? `<div class="sys-card">
        <div class="sys-card-head">
          <h3>组装后完整系统提示词预览</h3>
          <div class="sys-actions">
            <div class="seg">
              <button class="${promptPreviewRole === 'orchestrator' ? 'on' : ''}" data-sys="prompt-prev-role" data-val="orchestrator">对话助手 (${(promptPreviewData.orchestrator || '').length} 字)</button>
              <button class="${promptPreviewRole === 'worker' ? 'on' : ''}" data-sys="prompt-prev-role" data-val="worker">任务执行 (${(promptPreviewData.worker || '').length} 字)</button>
            </div>
            <button class="mini" data-sys="prompt-prev-close">收起预览</button>
          </div>
        </div>
        <pre class="prompt-pre">${esc(promptPreviewRole === 'worker' ? (promptPreviewData.worker || '') : (promptPreviewData.orchestrator || ''))}</pre>
      </div>` : ''}

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>团队行为规则（常用）</h3>
          <span class="sys-pill">下一次模型请求即刻生效 · 无需重启</span>
        </div>
        <div class="dnote">这三段规则会直接注入对话助手与所有任务执行的系统提示词中，且不破坏底层工具权限与安全门禁。</div>
        <div style="display:flex;flex-direction:column;gap:12px">
          ${teamDefs.map(sec => {
            const val = String(draft[sec.key] ?? '')
            const def = String(defaults[sec.key] ?? '')
            const changed = val !== def
            return `<div style="display:flex;flex-direction:column;gap:6px">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <div><b style="font-size:13px">${sec.title}</b> <span class="mono" style="font-size:11px;color:var(--text-3)">${sec.key}</span> ${changed ? '<span class="sys-pill warn" style="margin-left:4px">已自定义</span>' : ''}</div>
                <div class="sys-actions">
                  <span style="font-size:11.5px;color:var(--text-3)">${val.length} 字</span>
                  ${changed ? `<button class="mini" data-sys="prompt-reset-sec" data-sec="${sec.key}">恢复默认</button>` : ''}
                </div>
              </div>
              <small style="font-size:11.5px;color:var(--text-3)">${sec.hint}</small>
              <textarea class="prompt-ta" data-prompt-sec="${sec.key}" rows="5">${esc(val)}</textarea>
            </div>`
          }).join('')}
        </div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>系统内置模块覆盖（高级）</h3>
          <div class="seg">
            <button class="${promptPartFilter === 'all' ? 'on' : ''}" data-sys="prompt-filter" data-val="all">全部 (${parts.length})</button>
            <button class="${promptPartFilter === 'orchestrator' ? 'on' : ''}" data-sys="prompt-filter" data-val="orchestrator">对话助手</button>
            <button class="${promptPartFilter === 'worker' ? 'on' : ''}" data-sys="prompt-filter" data-val="worker">任务执行</button>
            <button class="${promptPartFilter === 'modified' ? 'on' : ''}" data-sys="prompt-filter" data-val="modified">已修改 (${overrideKeys.size})</button>
          </div>
        </div>
        <div class="prompt-master">
          <div class="prompt-nav">
            ${filteredParts.length ? filteredParts.map(p => {
              const meta = PROMPT_PART_META[p.key] || { title: p.key, desc: '' }
              const mod = overrideKeys.has(p.key)
    const roleTxt = (p.roles || []).length === 2 ? '通用' : (p.roles || []).includes('orchestrator') ? '对话助手' : '任务执行'
              return `<button class="prompt-nav-item ${activePart?.key === p.key ? 'on' : ''}" data-sys="prompt-pick" data-key="${esc(p.key)}">
                <div class="prompt-nav-top">
                  <span>${esc(meta.title)}</span>
                  <span class="sys-pill ${mod ? 'warn' : ''}" style="font-size:10px;padding:1px 6px">${mod ? '已覆盖' : roleTxt}</span>
                </div>
                <div class="prompt-nav-key">${esc(p.key)}</div>
              </button>`
            }).join('') : '<div class="auto-empty" style="padding:18px 8px">当前筛选下没有模块</div>'}
          </div>
          <div class="prompt-editor">
            ${activePart ? `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <div>
                  <b style="font-size:13.5px">${esc(activeMeta.title)}</b>
                  <span class="mono" style="font-size:11px;color:var(--text-3);margin-left:6px">${esc(activePart.key)}</span>
                  ${activeModified ? '<span class="sys-pill warn" style="margin-left:6px">已覆盖默认</span>' : '<span class="sys-pill ok" style="margin-left:6px">跟随内置默认</span>'}
                </div>
                <div class="sys-actions">
                  <button class="mini" data-sys="prompt-toggle-def">${promptShowDefault ? '隐藏内置原文' : '对照内置原文'}</button>
                  ${activeModified ? `<button class="mini" data-sys="prompt-reset-part" data-key="${esc(activePart.key)}">恢复该项默认</button>` : ''}
                </div>
              </div>
              ${activeMeta.desc ? `<small style="font-size:12px;color:var(--text-2)">${esc(activeMeta.desc)}</small>` : ''}
              ${(activePart.placeholders || []).length ? `<div class="card-warn" style="margin:0">模板必需占位符（保存时不可删除）：<span class="mono">${esc(activePart.placeholders.join('  '))}</span></div>` : ''}
              <textarea class="prompt-ta tall" data-prompt-part="${esc(activePart.key)}" rows="14">${esc(activeText)}</textarea>
              ${promptShowDefault ? `<div style="display:flex;flex-direction:column;gap:4px">
                <span style="font-size:11.5px;color:var(--text-3)">内置默认文本（只读参考）</span>
                <pre class="prompt-pre" style="max-height:200px">${esc(activePart.text)}</pre>
              </div>` : ''}
            ` : '<div class="auto-empty">请从左侧选择一个提示词模块</div>'}
          </div>
        </div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>版本历史与一键回滚</h3>
          <span class="sys-pill">共 ${revisions.length} 条记录</span>
        </div>
        <div class="set-list">
          ${revisions.length ? revisions.slice(0, 10).map(r => `<div class="set-row">
            <div class="set-info">
              <b>Rev #${r.revision} ${r.revision === pdata.latestRevision ? '<span class="sys-pill ok" style="margin-left:6px">当前生效</span>' : ''}</b>
              <small>${esc(r.savedAt ? r.savedAt.replace('T', ' ').slice(0, 19) : '内置初始版本')} · 来源：${esc(r.source || 'defaults')}${(r.changed || []).length ? ' · 改动：' + esc(r.changed.join(', ')) : ''}</small>
            </div>
            <div class="set-ctrl">
              ${r.revision !== pdata.latestRevision ? `<button class="mini" data-sys="prompt-restore-rev" data-rev="${r.revision}">回滚到此版</button>` : ''}
            </div>
          </div>`).join('') : '<div class="dnote">当前使用内置默认提示词，保存首次修改后将自动记录版本历史。</div>'}
        </div>
      </div>
    </div>`
    return
  }

  if (sysTab === 'env') {
    const cl = lastCleanupData || { dshWorkspaces: 0, endedSessions: 0, workDirs: 0, workDirBytes: 0, verifyFiles: 0, verifyBytes: 0 }
    const totalCleanable = (cl.dshWorkspaces || 0) + (cl.endedSessions || 0) + (cl.workDirs || 0) + (cl.verifyFiles || 0)
    const bk = lastBackupData || {}
    const dataDir = bk.dataDir || lastOnboardingData?.dataDir || sys.stateDir || '—'
    const backups = Array.isArray(bk.backups) ? bk.backups : []
    const backupKind = { auto: '自动备份', 'pre-restore': '恢复前保护备份', manual: '手动备份' }
    const fmtBackupTime = iso => {
      const d = new Date(iso)
      if (isNaN(d.getTime())) return ''
      const p = n => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    body.innerHTML = `<div class="sys-stack">
      <div class="sys-card" id="dataHomeCard">
        <div class="sys-card-head">
          <h3>我的数据存在哪里？</h3>
          <span class="sys-pill ok">只保存在本机</span>
        </div>
        <div class="dnote">所有对话、长期记忆、知识库与设置都保存在下面这个文件夹里（API 密钥单独保存在 studio.env）。换电脑时先彻底退出程序，再把整个 data 文件夹复制过去即可；<b>删除这个文件夹会一并清空全部数据</b>，请不要直接删除它。</div>
        <div class="data-path-row">
          <code class="data-path" id="dataDirPath">${esc(dataDir)}</code>
          <div class="sys-actions">
            <button class="mini" data-sys="data-copy">📋 复制路径</button>
            <button class="mini brand" data-sys="data-open">📂 打开数据文件夹</button>
          </div>
        </div>
        <div class="dnote">日志文件：<span class="mono">${esc(lastOnboardingData?.logFile || (String(dataDir).replace(/[\\\\/]$/, '') + '/logs/engine.log'))}</span>（排查问题时使用）</div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>备份与恢复</h3>
          <span class="sys-pill">自动备份保留最近 ${bk.maxAutoBackups || 7} 份</span>
        </div>
        <div class="dnote">每次启动会自动备份核心数据（对话、记忆、知识库与设置，<b>不含 API Key</b>），只保留最近 ${bk.maxAutoBackups || 7} 份。也可以随时手动备份、导出完整备份文件换电脑使用；恢复前会自动再做一份安全备份。</div>
        <div class="sys-actions">
          <button class="mini brand" data-sys="backup-snapshot">💾 立即备份一份</button>
          <button class="mini" data-sys="backup-export">⬇ 导出全部数据（不含密钥）</button>
          <button class="mini" data-sys="backup-restore">⬆ 从备份恢复…</button>
        </div>
        <div class="backup-list">
          ${backups.length ? backups.slice(0, 8).map(b => `<div class="backup-row">
            <span>${esc(backupKind[b.kind] || '备份')} · ${esc(String(b.name || '').replace(/^(auto|pre-restore|manual)-/, ''))}</span>
            <span>${fmtBytes(b.sizeBytes)} · ${esc(fmtBackupTime(b.createdAt))}</span>
          </div>`).join('') : '<div class="dnote">还没有本地备份，点击「立即备份一份」即可创建第一份。</div>'}
        </div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>清理临时文件与历史记录</h3>
          <div class="sys-actions">
            <span class="sys-pill ${totalCleanable ? 'warn' : 'ok'}">${totalCleanable ? '可清理 ' + totalCleanable + ' 项' : '非常干净'}</span>
            <button class="mini brand" data-sys="cleanup" data-scope="all" ${totalCleanable ? '' : 'disabled'}>一键全部清理</button>
          </div>
        </div>
        <div class="dnote">只清理已经结束的任务留下的临时副本、旧记录和检查缓存；正在运行的任务、你的项目文件夹以及有未保存改动的文件会自动跳过保护。</div>
        <div class="set-list">
          <div class="set-row">
            <div class="set-info">
              <b>旧任务的临时文件夹</b>
              <small>移除底层工作区里旧任务留下的临时目录登记（不影响你的项目文件）</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${cl.dshWorkspaces ?? 0} 个</span>
              <button class="mini" data-sys="cleanup" data-scope="dsh-workspaces" ${cl.dshWorkspaces ? '' : 'disabled'}>清理</button>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>已完成任务的历史记录</b>
              <small>把已完成任务的旧记录归档隐藏，不再刷满历史列表</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${cl.endedSessions ?? 0} 条</span>
              <button class="mini" data-sys="cleanup" data-scope="ended-sessions" ${cl.endedSessions ? '' : 'disabled'}>归档隐藏</button>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>已完成任务的临时副本</b>
              <small>清理已结束任务留下的临时副本（存在未保存改动时自动跳过）</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${cl.workDirs ?? 0} 个 · ${fmtBytes(cl.workDirBytes)}</span>
              <button class="mini" data-sys="cleanup" data-scope="work-dirs" ${cl.workDirs ? '' : 'disabled'}>清理</button>
            </div>
          </div>
          <div class="set-row">
            <div class="set-info">
              <b>旧的检查结果缓存</b>
              <small>删除已完成任务留下的历史检查记录</small>
            </div>
            <div class="set-ctrl">
              <span class="sys-pill">${cl.verifyFiles ?? 0} 个 · ${fmtBytes(cl.verifyBytes)}</span>
              <button class="mini" data-sys="cleanup" data-scope="verify-cache" ${cl.verifyFiles ? '' : 'disabled'}>清理缓存</button>
            </div>
          </div>
        </div>
      </div>

      <div class="sys-card pro-only">
        <div class="sys-card-head">
          <h3>MCP 外部工具服务器</h3>
          <div class="sys-actions">
            <span class="sys-pill ${lastMcpData?.available ? 'ok' : ''}">${lastMcpData?.available ? '已接管 ' + (lastMcpData?.configured?.length ?? 0) + ' 个' : '未挂载管理器'}</span>
            <button class="mini brand" data-sys="mcp-add" ${lastMcpData?.available ? '' : 'disabled'}>＋ 新增 MCP</button>
          </div>
        </div>
        <div class="dnote">接入外部 MCP 工具（数据库、文档、浏览器、企业系统等），启用后所有任务自动获得对应的 <span class="mono">mcp__*</span> 工具。</div>
        <div class="set-list">
          ${(lastMcpData?.configured || []).length ? (lastMcpData.configured || []).map(srv => {
            const rt = (lastMcpData?.runtime || []).find(x => x.name === srv.name)
            const st = rt?.status?.state || (srv.enabled ? 'starting' : 'disabled')
            const pillCls = st === 'ready' || st === 'connected' ? 'ok' : st === 'disabled' ? '' : st === 'error' || st === 'failed' ? 'bad' : 'warn'
            const endpoint = srv.transport === 'stdio' ? `${srv.command || ''} ${(srv.args || []).join(' ')}`.trim() : (srv.url || '')
            return `<div class="set-row">
              <div class="set-info">
                <b>${esc(srv.name)} <span class="sys-pill ${pillCls}" style="margin-left:6px">${esc(st)}</span></b>
                <small class="mono">${esc(srv.transport)} · ${esc(endpoint)}</small>
              </div>
              <div class="set-ctrl" style="gap:6px">
                <button class="mini" data-sys="mcp-toggle" data-name="${esc(srv.name)}" data-enabled="${!srv.enabled}">${srv.enabled ? '停用' : '启用'}</button>
                ${srv.enabled ? `<button class="mini" data-sys="mcp-probe" data-name="${esc(srv.name)}">探活</button><button class="mini" data-sys="mcp-restart" data-name="${esc(srv.name)}">重启</button>` : ''}
                <button class="mini" data-sys="mcp-remove" data-name="${esc(srv.name)}">移除</button>
              </div>
            </div>`
          }).join('') : '<div class="dnote">暂未配置自定义 MCP 服务器。</div>'}
        </div>
      </div>

      <div class="sys-card pro-only">
        <div class="sys-card-head">
          <h3>运行路径与资源统计</h3>
          <span class="sys-pill">对话 #${sys.epoch ?? currentEpoch()}</span>
        </div>
        <dl class="sys-kv">
          <dt>状态目录</dt><dd>${esc(sys.stateDir || '—')}</dd>
          <dt>消息通道</dt><dd>${esc(sys.dropDir || '—')}</dd>
          <dt>隔离脚本</dt><dd>${esc(ex.prepareFile || '—')}（${ex.prepareInstalled ? '已安装' : '未安装'}）</dd>
          <dt>当前规模</dt><dd>工作区 ${sys.counts?.workspaces ?? 0} · 频道 ${sys.counts?.channels ?? 0} · 成员 ${sys.counts?.roles ?? 0} · 定时 ${sys.counts?.schedules ?? 0} · 订阅 ${sys.counts?.feeds ?? 0}</dd>
        </dl>
      </div>
      ${pro ? (lastOnboardingData?.desktopMode ? `<div class="sys-card">
        <div class="sys-card-head">
          <h3>桌面引擎维护与日志</h3>
          <button class="mini" data-sys="restart-engine">🔄 重启后台引擎</button>
        </div>
        <div class="dnote">日志文件：<span class="mono">${esc(lastOnboardingData.logFile || 'data/logs/engine.log')}</span>。也可在系统托盘右键随时重启引擎或打开数据目录。</div>
      </div>` : `<div class="sys-card">
        <div class="sys-card-head">
          <h3>DSH 底层管理台说明</h3>
          <button class="mini" onclick="document.getElementById('openDshConsole')?.click()">打开管理台 ↗</button>
        </div>
        <div class="dnote">DSH 底层管理台启用了独立启动令牌保护。首次在当前浏览器登录时，请打开服务启动日志里打印的 <span class="mono">dsh web: http://127.0.0.1:3082/?token=...</span> 链接写入 Cookie，此后点击右上角按钮即可免密直达。</div>
      </div>`) : ''}
    </div>`
    return
  }

  // Default tab: overview (概览与健康)
  body.innerHTML = `<div class="sys-stack">
    ${pendingHist.length ? `<div class="sys-card" style="border-color:var(--warn-line)">
      <div class="sys-card-head">
        <h3>历史任务待确认（不自动执行）</h3>
        <div class="sys-actions">
          <span class="sys-pill warn">${pendingHist.length} 条未执行</span>
          <button class="mini" data-sys="hist-dismiss-all">全部忽略</button>
        </div>
      </div>
      <div class="dnote">以下任务是在服务离线期间错过的历史定时任务或过期旧刊。系统已拦下它们以防挤爆队列，请由你决定逐条补跑还是忽略：</div>
      <div class="sys-stack" style="gap:8px">
        ${pendingHist.map(item => `<div class="hist-item">
          <div class="hist-item-main">
            <b>${esc(item.title || item.sourceName)}</b>
            <small>${item.kind === 'schedule' ? '定时任务' : 'RSS 旧刊'} · ${esc(item.sourceName)} · ${formatAgeHours(item.ageHours)}${item.itemCount ? ' · ' + item.itemCount + ' 条' : ''}</small>
          </div>
          <div class="sys-actions">
            <button class="mini brand" data-sys="hist-run" data-id="${esc(item.id)}">执行这条</button>
            <button class="mini" data-sys="hist-dismiss" data-id="${esc(item.id)}">忽略</button>
          </div>
        </div>`).join('')}
      </div>
    </div>` : ''}

    <div class="sys-kpis">
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>执行器状态</span><span class="sys-pill ${ex.paused ? 'warn' : 'ok'}">${ex.paused ? '已暂停' : '运行中'}</span></div>
        <div class="sys-kpi-val">${ex.running ?? 0} / ${ex.maxWorkers ?? 3}</div>
        <div class="sys-kpi-sub">正在执行 / 并发槽位</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>排队任务</span></div>
        <div class="sys-kpi-val">${ex.queued ?? 0}</div>
        <div class="sys-kpi-sub">${pendingHist.length ? '另有 ' + pendingHist.length + ' 条历史待确认' : '当前无历史积压'}</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>组件健康</span><span class="sys-pill ${errCount ? 'bad' : 'ok'}">${errCount ? errCount + ' 异常' : '全绿'}</span></div>
        <div class="sys-kpi-val">${okCount} / ${healthEntries.length}</div>
        <div class="sys-kpi-sub">${errCount ? '请看下方标红组件' : '核心引擎与通道正常'}</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>上下文占用</span><span class="sys-pill">对话 #${sys.epoch ?? currentEpoch()}</span></div>
        <div class="sys-kpi-val">${ctxPct !== null ? ctxPct + '%' : '—'}</div>
        <div class="sys-kpi-sub">${ctx?.compactions ? '已自动压缩 ' + ctx.compactions + ' 次' : '主会话窗口健康'}</div>
      </div>
    </div>

    <div class="sys-split">
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>任务执行与分支隔离</h3>
          <span class="sys-pill ${ex.prepareEnabled ? 'ok' : ''}">${ex.prepareEnabled ? '独立分支已开' : '独立分支未开'}</span>
        </div>
        <div class="dnote">暂停后不再接新任务，正在运行的任务不受影响；开启独立分支后，每个代码任务会在单独分支中完成，不直接改动主分支。</div>
        <div class="sys-actions" style="margin-top:auto">
          <button class="mini ${ex.paused ? 'brand' : ''}" data-sys="pause" data-paused="${!ex.paused}">${ex.paused ? '恢复执行' : '暂停执行'}</button>
          <button class="mini ${ex.prepareEnabled ? '' : 'brand'}" data-sys="prepare" data-enable="${!ex.prepareEnabled}">
            ${ex.prepareEnabled ? '关闭独立分支' : '开启独立分支'}
          </button>
          <button class="mini ${ex.sandbox === 'workspace-write' ? 'brand' : ''}" data-sys="sandbox" data-sandbox="${ex.sandbox === 'workspace-write' ? 'danger-full-access' : 'workspace-write'}" title="切换执行器权限档位：严格写隔离仅允许写入当前任务目录">
            ${ex.sandbox === 'workspace-write' ? '🛡 严格写隔离：已开' : '写隔离：宽松'}
          </button>
          ${ex.persistentPwshSupported ? `<button class="mini ${ex.persistentPwshEnabled ? 'brand' : ''}" data-sys="persistent-pwsh" data-enable="${!ex.persistentPwshEnabled}" title="开启后 Windows 执行器保持同一个 PowerShell 会话（跨命令保留 cd 与环境变量），需重启引擎生效">
            ${ex.persistentPwshActive && ex.persistentPwshEnabled ? '持久终端：运行中' : ex.persistentPwshEnabled ? '持久终端：待重启生效' : ex.persistentPwshActive ? '持久终端：重启后关闭' : '持久终端：关'}
          </button>` : ''}
        </div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>对话归档与交接</h3>
          <span class="sys-pill">当前对话 #${sys.epoch ?? currentEpoch()}</span>
        </div>
        <div class="dock-bar" style="height:7px"><div class="dock-fill ${ctxPct !== null && ctxPct >= 80 ? 'hot' : ctxPct !== null && ctxPct >= 60 ? 'warn' : ''}" style="width:${ctxPct !== null ? Math.min(100, Math.max(3, ctxPct)) : 0}%"></div></div>
        <div class="dnote">将当前对话存为只读记录，带着核心摘要开启一段新对话，保持上下文轻快。</div>
        <div class="sys-actions" style="margin-top:auto">
          <button class="mini brand" data-sys="archive" ${viewingEpoch !== null ? 'disabled' : ''}>开启新对话（保留摘要）</button>
          ${pastEpochs.slice(0, 4).map(p => `<button class="mini" data-sys="view-epoch" data-epoch="${p.epoch}">回看历史对话 #${p.epoch}</button>`).join('')}
        </div>
      </div>
    </div>

    <div class="sys-card">
      <div class="sys-card-head">
        <h3>运行状态明细</h3>
        <span class="sys-pill ${errCount ? 'bad' : 'ok'}">${errCount ? errCount + ' 项需关注' : '全部正常'}</span>
      </div>
      ${sys.setupProblem ? `<div class="card-warn">待完成初始化：${esc(sys.setupProblem.detail || sys.setupProblem.code || '')}</div>` : ''}
      ${hasEvalErr ? `<div class="card-warn">评估健康度显示异常表示过去 1 小时内曾有模型评估失败且尚无新的成功记录；在对话中发一条新消息评估通过后会自动恢复。</div>` : ''}
      <div class="sys-health-grid">
        ${healthEntries.length ? healthEntries.map(([name, info]) => {
          const [cls, txt] = stateLabel(info?.state)
          const zh = COMP_NAMES[name] || name
          return `<div class="sys-health-item ${cls}">
            <div class="sys-health-top">
              <span class="sch-dot ${cls === 'bad' ? 'bad' : cls === 'warn' ? 'off' : ''}"></span>
              <b>${esc(zh)}</b>
              <span class="sys-key">${esc(name)}</span>
              <span class="sys-pill ${cls}">${txt}</span>
            </div>
            ${info?.detail ? `<div class="sys-health-detail">${esc(info.detail)}</div>` : ''}
          </div>`
        }).join('') : '<div class="auto-empty" style="padding:8px 0">暂无健康数据</div>'}
      </div>
    </div>
  </div>`
}
async function renderSystem() {
  const seq = ++sysSeq
  const body = $('sysBody')
  if (!body) return
  if (!lastSysData) body.innerHTML = '<div class="auto-empty">读取设置中…</div>'
  try {
    const [sysRes, clRes, obRes, mcpRes, bkRes] = await Promise.all([
      fetch('/concierge/system'),
      fetch('/concierge/cleanup').catch(() => null),
      fetch('/concierge/onboarding').catch(() => null),
      fetch('/concierge/mcp').catch(() => null),
      fetch('/concierge/backup/info').catch(() => null),
      modelCatalog ? Promise.resolve() : loadModels(),
      // 绝不用 force=true 抹掉未保存的系统提示词草稿！
      sysTab === 'prompts' ? loadPromptsData(false).catch(() => null) : Promise.resolve(),
    ])
    if (seq !== sysSeq) return
    if (!sysRes.ok) throw new Error('HTTP ' + sysRes.status)
    lastSysData = await sysRes.json()
    if (clRes && clRes.ok) lastCleanupData = await clRes.json().catch(() => lastCleanupData)
    if (obRes && obRes.ok) lastOnboardingData = await obRes.json().catch(() => lastOnboardingData)
    if (mcpRes && mcpRes.ok) lastMcpData = await mcpRes.json().catch(() => lastMcpData)
    if (bkRes && bkRes.ok) lastBackupData = await bkRes.json().catch(() => lastBackupData)
    if (seq !== sysSeq) return
    paintSystemTab()
  } catch (e) {
    if (seq === sysSeq) body.innerHTML = '<div class="auto-empty" style="color:var(--err)">读取设置失败：' + esc(e.message) + '</div>'
  }
}
$('sysTabs')?.addEventListener('click', e => {
  const btn = e.target.closest('[data-systab]')
  if (!btn) return
  sysTab = btn.dataset.systab || 'overview'
  if (lastSysData) paintSystemTab()
  else void renderSystem()
})
$('historyBanner')?.addEventListener('click', async e => {
  if (e.target.closest('#histOpenBtn')) {
    sysTab = 'overview'
    switchView('system')
    return
  }
  if (e.target.closest('#histDismissAllBtn')) {
    const out = await autoCall('/concierge/history-pending', { action: 'dismiss-all' })
    if (out?.error) showToast(out.error, 'err')
    else { showToast('已忽略全部历史积压任务', 'ok'); void load(true); }
  }
})
$('sysRefresh')?.addEventListener('click', async () => {
  if (sysTab === 'prompts') {
    try {
      const r = await fetch('/concierge/prompts')
      if (r.ok) {
        const fresh = await r.json()
        lastPromptsData = fresh
        if (!promptDirty) promptDraft = null
        showToast(`已刷新系统提示词版本（当前 Rev #${fresh.current?.revision ?? 0}）`, 'ok')
      }
    } catch {}
  }
  void renderSystem()
})
$('sysBody')?.addEventListener('click', async e => {
  const btn = e.target.closest('[data-sys]')
  if (!btn) return
  const act = btn.dataset.sys
  if (act === 'pause') {
    const paused = btn.dataset.paused === 'true'
    const out = await withBusy(btn, async () => autoCall('/concierge/executor/pause', { paused }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast(paused ? '执行器已暂停' : '执行器已恢复', 'ok'); await renderSystem(); }
    return
  }
  if (act === 'mcp-add') {
    const r = await openModal({
      title: '新增 MCP 外部工具服务器',
      message: '支持 stdio（本地命令）或 streamable-http（远程地址）。保存后自动挂载到 DSH MCP 管理器并开放给执行器。',
      fields: [
        { label: '服务器标识（字母/数字/短横线，如 docs-mcp）', value: '' },
        {
          label: '传输类型',
          type: 'select',
          value: 'stdio',
          options: [
            { value: 'stdio', label: 'stdio（本地命令）' },
            { value: 'streamable-http', label: 'streamable-http（远程 HTTP）' },
          ],
        },
        { label: 'stdio 命令 或 HTTP URL（如 npx 或 http://127.0.0.1:8080/mcp）', value: '' },
        { label: 'stdio 参数（空格分隔，含空格路径可用引号包裹；HTTP 模式可留空）', value: '' },
      ],
      okText: '保存并挂载',
    })
    if (!r) return
    const name = String(r.f0 || '').trim()
    const transport = String(r.f1 || '').trim() === 'streamable-http' ? 'streamable-http' : 'stdio'
    const target = String(r.f2 || '').trim()
    const argsStr = String(r.f3 || '').trim()
    const parseCliArgs = (raw) => {
      const out = []
      const re = /"([^"]*)"|'([^']*)'|(\S+)/g
      let m
      while ((m = re.exec(raw)) !== null) out.push(m[1] ?? m[2] ?? m[3])
      return out
    }
    const payload = transport === 'stdio'
      ? { action: 'add', name, transport, command: target, args: argsStr ? parseCliArgs(argsStr) : [] }
      : { action: 'add', name, transport, url: target }
    const out = await withBusy(btn, () => autoCall('/concierge/mcp', payload))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(`已挂载 MCP 服务器「${name}」`, 'ok')
    void renderSystem()
    return
  }
  if (act === 'mcp-toggle') {
    const name = btn.dataset.name || ''
    const enabled = btn.dataset.enabled === 'true'
    const out = await withBusy(btn, () => autoCall('/concierge/mcp', { action: 'toggle', name, enabled }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(`${enabled ? '已启用' : '已停用'} MCP「${name}」`, 'ok')
    void renderSystem()
    return
  }
  if (act === 'mcp-probe') {
    const name = btn.dataset.name || ''
    const out = await withBusy(btn, () => autoCall('/concierge/mcp', { action: 'probe', name }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    const ok = out?.probe?.ok !== false
    showToast(ok ? `MCP「${name}」探活正常` : `MCP「${name}」探活失败：${out?.probe?.error || '未知错误'}`, ok ? 'ok' : 'err')
    void renderSystem()
    return
  }
  if (act === 'mcp-restart') {
    const name = btn.dataset.name || ''
    const out = await withBusy(btn, () => autoCall('/concierge/mcp', { action: 'restart', name }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(`已重启 MCP「${name}」`, 'ok')
    void renderSystem()
    return
  }
  if (act === 'mcp-remove') {
    const name = btn.dataset.name || ''
    const ok = await openModal({ title: `移除 MCP「${name}」？`, message: '将立即卸载该 MCP 服务器及其工具。', okText: '确认移除', danger: true })
    if (!ok) return
    const out = await withBusy(btn, () => autoCall('/concierge/mcp', { action: 'remove', name }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(`已移除 MCP「${name}」`, 'ok')
    void renderSystem()
    return
  }
  if (act === 'sandbox') {
    const nextMode = btn.dataset.sandbox === 'workspace-write' ? 'workspace-write' : 'danger-full-access'
    const out = await withBusy(btn, async () => autoCall('/concierge/executor/sandbox', { sandbox: nextMode }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(nextMode === 'workspace-write' ? '已开启严格工作区写隔离（新任务生效）' : '已切回宽松执行模式（新任务生效）', 'ok')
    void renderSystem()
    return
  }
  if (act === 'persistent-pwsh') {
    const enable = btn.dataset.enable === 'true'
    const out = await withBusy(btn, async () => autoCall('/concierge/executor/persistent-pwsh', { enabled: enable }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast(out?.restartRequired ? (enable ? '已开启持久 PowerShell，请重启引擎后生效' : '已关闭持久 PowerShell，请重启引擎后生效') : '持久 PowerShell 设置已更新', 'ok')
    void renderSystem()
    return
  }
  if (act === 'prepare') {
    const enable = btn.dataset.enable === 'true'
    if (lastSysData?.executor?.prepareCustom) {
      const ok = await openModal({
        title: '检测到自定义准备脚本',
        message: '底层管理台当前配置了自定义的 executor.prepare 命令，继续操作会将其覆盖或清空。确认继续？',
        okText: enable ? '覆盖为托管临时副本脚本' : '清空准备脚本',
        danger: true,
      })
      if (!ok) return
    }
    const out = await withBusy(btn, async () => autoCall('/concierge/prepare', { action: enable ? 'enable' : 'disable' }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else { showToast(enable ? '已开启独立副本隔离' : '已关闭独立副本隔离', 'ok'); await renderSystem(); }
    return
  }
  if (act === 'hist-run') {
    const out = await withBusy(btn, async () => autoCall('/concierge/history-pending', { action: 'run', id: btn.dataset.id }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast('已按你的决定派发这条历史任务', 'ok'); void load(true); await renderSystem(); }
    return
  }
  if (act === 'hist-dismiss') {
    const out = await withBusy(btn, async () => autoCall('/concierge/history-pending', { action: 'dismiss', id: btn.dataset.id }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast('已忽略这条历史任务', 'ok'); void load(true); await renderSystem(); }
    return
  }
  if (act === 'hist-dismiss-all') {
    const out = await withBusy(btn, async () => autoCall('/concierge/history-pending', { action: 'dismiss-all' }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast('已忽略全部历史任务', 'ok'); void load(true); await renderSystem(); }
    return
  }
  if (act === 'cleanup') {
    const scope = btn.dataset.scope || 'all'
    const labelMap = {
      all: '全部可清理项（旧任务临时文件夹、历史记录、临时副本与旧检查缓存）',
      'dsh-workspaces': '旧任务的临时文件夹',
      'ended-sessions': '已完成任务的历史记录（归档隐藏）',
      'work-dirs': '已完成任务的临时副本',
      'verify-cache': '旧的检查结果缓存',
    }
    const ok = await openModal({
      title: '确认清理',
      message: '即将清理：' + (labelMap[scope] || scope) + '。\n\n正在运行的任务、你的项目文件夹以及有未保存改动的文件都会自动跳过保护。',
      okText: '开始清理',
    })
    if (!ok) return
    const out = await withBusy(btn, async () => autoCall('/concierge/cleanup', { scope }))
    if (out?.error) showToast(out.error, 'err')
    else {
      const parts = []
      if (out.removedWorkspaces) parts.push('工作区 ' + out.removedWorkspaces + ' 个')
      if (out.archivedSessions) parts.push('归档历史记录 ' + out.archivedSessions + ' 条')
      if (out.removedWorkDirs) parts.push('临时副本 ' + out.removedWorkDirs + ' 个')
      if (out.removedVerify) parts.push('缓存 ' + out.removedVerify + ' 个')
      if (out.skippedDirty) parts.push('跳过含未提交改动 ' + out.skippedDirty + ' 个')
      showToast(parts.length ? '清理完成：' + parts.join(' · ') : '无需清理，当前很干净', 'ok')
      await renderSystem()
    }
    return
  }
  if (act === 'width') {
    const want = btn.dataset.val === 'full' ? 'full' : 'center';
    if ((document.documentElement.getAttribute('data-width') === 'full' ? 'full' : 'center') !== want) window.__toggleWidth?.();
    paintSystemTab(); return
  }
  if (act === 'align') {
    const want = btn.dataset.val === 'left' ? 'left' : 'center';
    if ((document.documentElement.getAttribute('data-align') === 'left' ? 'left' : 'center') !== want) window.__toggleAlign?.();
    paintSystemTab(); return
  }
  if (act === 'notify-toggle') {
    const on = btn.dataset.val === 'on'
    setDesktopNotifyEnabled(on)
    if (on) {
      const perm = await ensureNotifyPermission(true)
      if (perm === 'denied') showToast('系统通知权限已被拒绝，请在浏览器或系统通知设置中允许', 'err')
      else showToast('已开启后台任务系统通知', 'ok')
    } else {
      showToast('已关闭系统桌面通知', 'ok')
    }
    paintSystemTab(); return
  }
  if (act === 'notify-test') {
    setDesktopNotifyEnabled(true)
    const perm = await ensureNotifyPermission(true)
    if (perm === 'granted') {
      fireDesktopNotification('Superagent Studio 通知已就绪', '后台任务完成或需要你确认时，会在这里提醒你。', '')
      showToast('已发送测试通知', 'ok')
    } else if (perm === 'unsupported') {
      showToast('当前环境不支持桌面通知', 'err')
    } else {
      showToast('未获得系统通知权限（状态：' + perm + '）', 'err')
    }
    paintSystemTab(); return
  }
  if (act === 'close-action') {
    const v = ['tray', 'exit', 'auto'].includes(btn.dataset.val) ? btn.dataset.val : 'auto'
    closeActionPref = v
    savePrefsToServer({ closeAction: v })
    paintSystemTab()
    showToast(v === 'tray' ? '已设置：关闭窗口时最小化到系统托盘'
      : v === 'exit' ? '已设置：关闭窗口时直接退出'
        : '已设置：智能判断（有启用的定时任务时最小化到托盘，否则直接退出）', 'ok')
    return
  }
  if (act === 'data-copy') {
    const dir = lastBackupData?.dataDir || lastOnboardingData?.dataDir || ''
    if (!dir) { showToast('暂时读不到数据目录路径', 'err'); return }
    try { await navigator.clipboard.writeText(dir); showToast('数据目录路径已复制', 'ok') }
    catch { showToast('复制失败，请手动选中上方路径复制', 'err') }
    return
  }
  if (act === 'data-open') {
    const dir = lastBackupData?.dataDir || lastOnboardingData?.dataDir || ''
    if (!dir) { showToast('暂时读不到数据目录路径', 'err'); return }
    const out = await withBusy(btn, () => autoCall('/concierge/open', { path: dir }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    showToast('已打开数据文件夹', 'ok')
    return
  }
  if (act === 'backup-snapshot') {
    const out = await withBusy(btn, () => autoCall('/concierge/backup/snapshot', {}))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    if (out?.backups) lastBackupData = { ...(lastBackupData || {}), backups: out.backups, backupsDir: out.backupsDir || lastBackupData?.backupsDir }
    paintSystemTab()
    showToast(out?.snapshot ? '已备份一份本地数据' : '没有可备份的数据', out?.snapshot ? 'ok' : 'err')
    return
  }
  if (act === 'backup-export') {
    const a = document.createElement('a')
    a.href = '/concierge/backup/export'
    a.download = ''
    document.body.appendChild(a)
    a.click()
    a.remove()
    showToast('正在导出全部数据（不含 API Key）…', 'ok')
    return
  }
  if (act === 'backup-restore') {
    const picker = document.createElement('input')
    picker.type = 'file'
    picker.accept = '.json,application/json'
    picker.style.display = 'none'
    picker.addEventListener('change', async () => {
      const file = picker.files && picker.files[0]
      picker.remove()
      if (!file) return
      let parsed = null
      try { parsed = JSON.parse(await file.text()) } catch { showToast('备份文件不是有效的 JSON，请选择由本工具导出的备份文件', 'err'); return }
      if (!parsed || typeof parsed !== 'object') { showToast('备份文件格式无效', 'err'); return }
      const ok = await openModal({
        title: '从备份恢复数据？',
        message: `将把备份文件「${file.name}」中的工作区、角色、知识库、长期记忆与全局规则合并恢复到当前数据中（已存在的条目不会重复）。\n\n恢复前会自动先备份当前数据，你可以随时找回。`,
        okText: '开始恢复',
      })
      if (!ok) return
      const out = await autoCall('/concierge/backup/restore', parsed)
      if (out?.error) { showToast('恢复失败：' + out.error, 'err'); return }
      const r = out?.restored || {}
      const parts = []
      if (r.workspaces) parts.push(`工作区 ${r.workspaces}`)
      if (r.roles) parts.push(`角色 ${r.roles}`)
      if (r.kbItems) parts.push(`知识库 ${r.kbItems}`)
      if (r.memories) parts.push(`记忆 ${r.memories}`)
      if (r.intent) parts.push('全局规则')
      showToast(parts.length ? '恢复完成：' + parts.join(' · ') : '恢复完成，没有需要新增的数据', 'ok')
      void load(true)
      await renderSystem()
    })
    document.body.appendChild(picker)
    picker.click()
    return
  }
  if (act === 'uimode') { window.__setUiMode?.(btn.dataset.val, true); paintSystemTab(); return }
  if (act === 'theme') { window.__setThemePref(btn.dataset.val); paintSystemTab(); return }
  if (act === 'skin') { window.__setSkin(btn.dataset.val); paintSystemTab(); return }
  if (act === 'font') { window.__setFont(btn.dataset.val); paintSystemTab(); return }
  if (act === 'fontsize') { window.__setFontSize(Number(btn.dataset.val)); paintSystemTab(); return }
  if (act === 'role-override') { void setSystemModelOverride(btn.dataset.target); return }
  if (act === 'role-model') { void setRoleModel(btn.dataset.role); return }
  if (act === 'onboarding-edit') { void openOnboardingWizard(); return }
  if (act === 'restart-engine') { void triggerEngineRestart(btn); return }
  if (act === 'role-prompt') {
    const role = (state.roles || []).find(r => r.id === btn.dataset.role)
    if (!role) return
    const r = await openModal({
      title: `编辑成员「${role.name}」的职责提示词`,
      message: '每次 @ 该成员或在单聊里安排任务时，这段职责规矩都会注入到该任务的执行提示词中。',
      fields: [
        { label: '成员名称', value: role.name },
        { label: '职责与行为规矩（角色提示词）', multiline: true, rows: 7, value: role.prompt || '' },
      ],
      okText: '保存角色提示词',
    })
    if (!r) return
    const nextName = String(r.f0 || '').trim() || role.name
    const nextPrompt = String(r.f1 ?? '').trim()
    await saveStore({ ...state, roles: state.roles.map(x => x.id === role.id ? { ...x, name: nextName, prompt: nextPrompt } : x) })
    await load(true)
    paintSystemTab()
    showToast(`已保存「${nextName}」的职责提示词`, 'ok')
    return
  }
  if (act === 'prompt-filter') { promptPartFilter = btn.dataset.val || 'all'; paintSystemTab(); return }
  if (act === 'prompt-pick') { promptPartSel = btn.dataset.key || 'runtime/shared'; paintSystemTab(); return }
  if (act === 'prompt-toggle-def') { promptShowDefault = !promptShowDefault; paintSystemTab(); return }
  if (act === 'prompt-prev-role') { promptPreviewRole = btn.dataset.val === 'worker' ? 'worker' : 'orchestrator'; paintSystemTab(); return }
  if (act === 'prompt-prev-close') { promptPreviewData = null; paintSystemTab(); return }
  if (act === 'prompt-reset-sec') {
    const sec = btn.dataset.sec
    const draft = ensurePromptDraft()
    if (draft && sec && lastPromptsData?.defaults) {
      draft[sec] = String(lastPromptsData.defaults[sec] ?? '')
      promptDirty = true
      paintSystemTab()
    }
    return
  }
  if (act === 'prompt-reset-part') {
    const key = btn.dataset.key
    const draft = ensurePromptDraft()
    if (draft && key && draft.overrides) {
      delete draft.overrides[key]
      promptDirty = true
      paintSystemTab()
    }
    return
  }
  if (act === 'prompt-reload') {
    if (promptDirty) {
      const ok = await openModal({ title: '放弃未保存草稿', danger: true, okText: '确认放弃', message: '你有尚未保存的提示词修改，重新加载将丢失这些草稿，确定继续？' })
      if (!ok) return
    }
    promptDirty = false
    promptDraft = null
    promptPreviewData = null
    await withBusy(btn, () => loadPromptsData(true))
    paintSystemTab()
    showToast('已重新加载服务端最新系统提示词', 'ok')
    return
  }
  if (act === 'prompt-preview') {
    const draft = ensurePromptDraft()
    if (!draft) return
    const out = await withBusy(btn, () => autoCall('/concierge/prompts', { action: 'preview', config: promptPayloadForSave(draft) }))
    if (out?.error) showToast(out.error, 'err')
    else { promptPreviewData = out; paintSystemTab(); }
    return
  }
  if (act === 'prompt-save') {
    const draft = ensurePromptDraft()
    if (!draft || !lastPromptsData) return
    const out = await withBusy(btn, () => autoCall('/concierge/prompts', {
      action: 'save',
      config: promptPayloadForSave(draft),
      baseRevision: lastPromptsData.current?.revision ?? 0,
    }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    promptDirty = false
    promptDraft = null
    promptPreviewData = null
    await loadPromptsData(true)
    paintSystemTab()
    showToast(`系统提示词已保存（Rev #${out.revision}），下一次模型请求即刻生效`, 'ok')
    return
  }
  if (act === 'prompt-restore-all') {
    const ok = await openModal({
      title: '恢复全部系统提示词为内置默认',
      message: '将清空自定义团队规则与所有内置模块覆盖（会保留底层管理台创建的自定义 Skills），并生成新版本记录。',
      okText: '确认恢复默认',
      danger: true,
    })
    if (!ok) return
    const out = await withBusy(btn, () => autoCall('/concierge/prompts', {
      action: 'restore-defaults',
      baseRevision: lastPromptsData?.current?.revision ?? 0,
    }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    promptDirty = false
    promptDraft = null
    promptPreviewData = null
    await loadPromptsData(true)
    paintSystemTab()
    showToast(`已恢复全部内置默认（Rev #${out.revision}）`, 'ok')
    return
  }
  if (act === 'prompt-restore-rev') {
    const rev = Number(btn.dataset.rev)
    const ok = await openModal({
      title: `回滚系统提示词至 Rev #${rev}`,
      message: `将把 Rev #${rev} 的内容作为新版本立即生效，不影响既有历史记录。`,
      okText: '确认回滚',
    })
    if (!ok) return
    const out = await withBusy(btn, () => autoCall('/concierge/prompts', {
      action: 'restore-revision',
      revision: rev,
      baseRevision: lastPromptsData?.current?.revision ?? 0,
    }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    promptDirty = false
    promptDraft = null
    promptPreviewData = null
    await loadPromptsData(true)
    paintSystemTab()
    showToast(`已回滚至 Rev #${rev}（新版本 Rev #${out.revision}）`, 'ok')
    return
  }
  if (act === 'archive') { void archiveGeneration(); return }
  if (act === 'view-epoch') {
    const targetWs = btn.dataset.ws
    if (targetWs && targetWs !== wsId && state.workspaces.some(w => w.id === targetWs)) {
      wsId = targetWs
      const nextCh = chansOf(wsId)[0]
      if (nextCh) chId = nextCh.id
      onWorkspaceChanged()
      renderNav()
    }
    switchView('chat')
    void viewGeneration(Number(btn.dataset.epoch))
    return
  }
})
$('sysBody')?.addEventListener('input', e => {
  if (e.target && e.target.id === 'sysFontSlider') {
    const v = window.__setFontSize(Number(e.target.value))
    const lbl = $('sysFontVal')
    if (lbl) lbl.textContent = v + 'px'
    return
  }
  if (e.target && e.target.dataset?.promptSec) {
    const draft = ensurePromptDraft()
    if (!draft) return
    draft[e.target.dataset.promptSec] = e.target.value
    promptDirty = true
    updatePromptQuotaUI()
    return
  }
  if (e.target && e.target.dataset?.promptPart) {
    const draft = ensurePromptDraft()
    if (!draft) return
    const key = e.target.dataset.promptPart
    const built = (lastPromptsData?.parts || []).find(p => p.key === key)
    if (!draft.overrides) draft.overrides = {}
    if (built && e.target.value === built.text) delete draft.overrides[key]
    else {
      const existingBase = draft.overrides[key]?.base || built?.base
      draft.overrides[key] = { text: e.target.value, ...(existingBase ? { base: existingBase } : {}) }
    }
    promptDirty = true
    updatePromptQuotaUI()
  }
})
async function autoNew(kind) {
  const chanOpts = (state.channels || []).map(c => ({ value: c.id, label: (c.kind === 'group' ? '# ' : '@ ') + c.name + ' (' + wsNameOf(c.workspaceId) + ')' }))
  const defChan = chId || chanOpts[0]?.value || 'ch-main'
  const chanField = chanOpts.length
    ? { label: '目标会话频道', type: 'select', value: defChan, options: chanOpts }
    : { label: '目标会话（channelId）', value: defChan }
  if (kind === 'schedule') {
    const r = await openModal({ title: '新建定时任务', okText: '创建',
      message: '三种节奏填一个就行，从上往下优先级：cron > 每天几点 > 每隔多少秒。',
      fields: [
        { label: '名字', placeholder: '例如：每晚巡检' },
        chanField,
        { label: '要它做什么', placeholder: '检查今天有哪些任务没做完，列出来' },
        { label: 'cron 五段（分 时 日 月 周，如 0 7 * * 1-5）', placeholder: '留空则用下面两种' },
        { label: '每天几点（如 07:30）', placeholder: '07:30' },
        { label: '或者每隔多少秒', placeholder: '1800' },
      ] })
    if (!r) return
    const payload = { action: 'add', name: r.f0, channelId: r.f1, text: r.f2 }
    if (String(r.f3 || '').trim()) payload.cron = String(r.f3).trim()
    else if (String(r.f4 || '').trim()) payload.dailyAt = String(r.f4).trim()
    else if (String(r.f5 || '').trim()) payload.everySeconds = Number(r.f5)
    const out = await autoCall('/concierge/schedule', payload)
    if (out.error) await openModal({ title: '创建失败', message: out.error })
  } else if (kind === 'rss') {
    const r = await openModal({ title: '加 RSS 源', okText: '添加', fields: [
      { label: '名字', placeholder: '例如：AI 早报' },
      { label: 'RSS 地址', placeholder: 'https://example.com/rss.xml' },
      chanField,
      { label: '每隔多少秒检查（默认 1800）', placeholder: '1800' },
    ] })
    if (!r) return
    const out = await autoCall('/concierge/feed', { action: 'add', kind: 'rss', name: r.f0, url: r.f1, channelId: r.f2, everySeconds: Number(r.f3) || undefined })
    if (out.error) await openModal({ title: '添加失败', message: out.error })
  } else if (kind === 'cve') {
    const r = await openModal({ title: '加 CVE 源', okText: '添加', fields: [
      { label: '名字', placeholder: '例如：依赖漏洞' },
      chanField,
      { label: '要盘点的目录（repoDir）', value: ws()?.dir || '', placeholder: '项目根目录路径' },
      { label: '每隔多少秒（默认 1800）', placeholder: '1800' },
    ] })
    if (!r) return
    const out = await autoCall('/concierge/feed', { action: 'add', kind: 'cve', name: r.f0, channelId: r.f1, repoDir: r.f2, everySeconds: Number(r.f3) || undefined })
    if (out.error) await openModal({ title: '添加失败', message: out.error })
  } else if (kind === 'probe') {
    const r = await openModal({ title: '新建巡检', okText: '创建', fields: [
      { label: '名字', placeholder: '例如：接口健康巡检' },
      chanField,
      { label: '探针 1：名字=URL', placeholder: 'backend=http://127.0.0.1:8080/health' },
      { label: '探针 2（可空）', placeholder: 'admin=http://127.0.0.1:3000/login' },
      { label: '探针 3（可空）', placeholder: 'docs=http://127.0.0.1:3000/docs' },
      { label: '每隔多少秒（默认 300）', placeholder: '300' },
    ] })
    if (!r) return
    const probes = [r.f2, r.f3, r.f4].filter(Boolean).map(s => {
      const [name, ...rest] = String(s).split('=')
      return { name: rest.length ? name.trim() : '探针', url: (rest.length ? rest.join('=') : s).trim(), type: 'http' }
    })
    const out = await autoCall('/concierge/feed', { action: 'add', kind: 'probe', name: r.f0, channelId: r.f1, probes, everySeconds: Number(r.f5) || 300 })
    if (out.error) await openModal({ title: '创建失败', message: out.error })
  }
  await renderAutomation()
}
$('autoTabs').addEventListener('click', e => {
  const b = e.target.closest('.auto-tab')
  if (!b) return
  autoTab = b.dataset.tab
  document.querySelectorAll('#autoTabs .auto-tab').forEach(x => x.classList.toggle('on', x === b))
  void renderAutomation()
})
/** 行内节奏编辑器：三种节奏分段，只有当前那段可用；校验失败就写在表单里，不再弹窗。 */
function rhythmForm(row, kind) {
  const d = row.dataset
  const mode = d.cron ? 'cron' : d.daily ? 'daily' : 'every'
  const daily = kind === 'schedule'
    ? `<button data-mode="daily" class="${mode === 'daily' ? 'on' : ''}">每天几点</button>`
    : ''
  return `<div class="rhythm" data-kind="${esc(kind)}" data-id="${esc(d.id)}" data-mode="${mode}">
    <div class="rhythm-seg">
      <button data-mode="every" class="${mode === 'every' ? 'on' : ''}">按间隔</button>
      <button data-mode="cron" class="${mode === 'cron' ? 'on' : ''}">按 cron</button>
      ${daily}
    </div>
    <div class="rhythm-row">
      <input class="r-field" data-mode="every" type="number" min="30" value="${esc(d.every || '')}"
        placeholder="秒，例如 43200" ${mode === 'every' ? '' : 'disabled'}>
      <input class="r-field" data-mode="cron" value="${esc(d.cron || '')}"
        placeholder="cron 五段，例如 0 7 * * 1-5" ${mode === 'cron' ? '' : 'disabled'}>
      ${kind === 'schedule' ? `<input class="r-field" data-mode="daily" value="${esc(d.daily || '')}"
        placeholder="07:30" ${mode === 'daily' ? '' : 'disabled'}>` : ''}
      <button class="mini brand" data-save>保存</button>
      <button class="mini" data-cancel>取消</button>
    </div>
    <div class="rhythm-err"></div>
  </div>`
}

/**
 * 异步动作的忙碌态：锁宽度、转圈、aria-busy，结束时还原。宽度锁住是为了点下去时整排按钮不抖。
 */
async function withBusy(btn, run) {
  if (!btn || btn.dataset.busy) return undefined
  const width = Math.round(btn.getBoundingClientRect().width)
  const wasDisabled = btn.disabled
  btn.dataset.busy = '1'
  btn.style.minWidth = width + 'px'
  btn.classList.add('is-busy')
  btn.setAttribute('aria-busy', 'true')
  btn.disabled = true
  try { return await run() } finally {
    btn.classList.remove('is-busy')
    btn.removeAttribute('aria-busy')
    btn.style.minWidth = ''
    delete btn.dataset.busy
    btn.disabled = wasDisabled
  }
}

$('autoBody').addEventListener('click', async e => {
  const make = e.target.closest('[data-new]')
  if (make) { await autoNew(make.dataset.new); return }
  const seg = e.target.closest('.rhythm-seg button')
  if (seg) {
    const form = seg.closest('.rhythm')
    form.dataset.mode = seg.dataset.mode
    for (const b of form.querySelectorAll('.rhythm-seg button')) b.classList.toggle('on', b === seg)
    for (const field of form.querySelectorAll('.r-field')) field.disabled = field.dataset.mode !== seg.dataset.mode
    form.querySelector('.rhythm-err').textContent = ''
    return
  }
  const cancel = e.target.closest('.rhythm [data-cancel]')
  if (cancel) { cancel.closest('.rhythm').remove(); return }
  const save = e.target.closest('.rhythm [data-save]')
  if (save) {
    const form = save.closest('.rhythm')
    const kind = form.dataset.kind, id = form.dataset.id, mode = form.dataset.mode
    const value = form.querySelector('.r-field[data-mode="' + mode + '"]')?.value.trim() || ''
    const err = form.querySelector('.rhythm-err')
    err.textContent = ''
    if (!value) { err.textContent = '这一档还没填'; return }
    const body = { action: 'update', id }
    if (mode === 'cron') body.cron = value
    else if (mode === 'daily') body.dailyAt = value
    else {
      const every = Number(value)
      if (!Number.isFinite(every) || every < (kind === 'feed' ? 300 : 30)) { err.textContent = '间隔太小了（最少 ' + (kind === 'feed' ? 300 : 30) + ' 秒）'; return }
      body.everySeconds = every
    }
    const out = await withBusy(save, async () => {
      const response = await autoCall(kind === 'feed' ? '/concierge/feed' : '/concierge/schedule', body)
      if (!response?.error) await renderAutomation()
      return response
    })
    if (out?.error) { err.textContent = out.error; return }
    return
  }
  const btn = e.target.closest('[data-act]')
  if (!btn) return
  const act = btn.dataset.act
  const id = btn.dataset.id
  if (act === 'prune') {
    const yes = await openModal({ title: '清理已合并分支', okText: '清理',
      message: '只删除已经合进主分支的 ticket/* 分支，没合并的不动。' })
    if (!yes) return
    const out = await withBusy(btn, async () => autoCall('/concierge/branches', { action: 'prune', dir: btn.dataset.dir }))
    if (out === undefined) return
    if (out?.error) { showToast(out.error, 'err'); return }
    const removed = (out.repos || []).reduce((sum, r2) => sum + (r2.removed || []).length, 0)
    await openModal({ title: '清理完成', message: '删掉了 ' + removed + ' 个已合并分支。' })
    await renderAutomation()
    return
  }
  if (act === 'poll') {
    const out = await withBusy(btn, () => autoCall('/concierge/feed', { action: 'poll' }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else await renderAutomation()
    return
  }
  if (act === 'fire') {
    const out = await withBusy(btn, () => autoCall('/concierge/schedule', { action: 'fire', id }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else await renderAutomation()
    return
  }
  if (act === 'toggle') {
    const out = await withBusy(btn, () => btn.dataset.kind === 'feed'
      ? autoCall('/concierge/feed', { action: 'toggle', id, enabled: btn.dataset.on !== 'true' })
      : autoCall('/concierge/schedule', { action: 'toggle', id, enabled: btn.dataset.on !== 'true' }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else await renderAutomation()
    return
  }
  if (act === 'edit') {
    const row = btn.closest('.auto-row')
    if (!row) return
    const wasOpen = row.nextElementSibling?.classList?.contains('rhythm')
    for (const el of document.querySelectorAll('.rhythm')) el.remove()
    if (wasOpen) return
    row.insertAdjacentHTML('afterend', rhythmForm(row, btn.dataset.kind || 'schedule'))
    return
  }
  if (act === 'remove') {
    const yes = await openModal({ title: '删除', danger: true, okText: '删除', message: '删掉这一条？不会影响已经派出去的票。' })
    if (!yes) return
    const out = btn.dataset.kind === 'feed'
      ? await autoCall('/concierge/feed', { action: 'remove', id })
      : await autoCall('/concierge/schedule', { action: 'remove', id })
    if (out?.error) showToast(out.error, 'err')
    else await renderAutomation()
    return
  }
})
/** 把收集到的脚本错误摆到顶栏上：看得见才修得快。 */
function paintErrors() {
  const badge = $('jsErr')
  if (!badge) return
  const errors = window.__panelErrors || []
  badge.classList.toggle('on', errors.length > 0)
  badge.textContent = errors.length ? 'JS 错误 ' + errors.length : ''
  badge.title = errors.length ? errors.slice(-3).map(e => e.msg).join(' / ') : ''
}
$('jsErr').addEventListener('click', () => {
  const errors = window.__panelErrors || []
  const details = errors.slice(-10).map((e, i) => (i + 1) + '. ' + e.msg + (e.line ? '（第 ' + e.line + ' 行）' : '')).join('\n')
  void openModal({ title: '页面脚本错误 · ' + errors.length + ' 条', okText: '知道了', message: details || '没有错误' })
})
window.__paintPanelErrors = paintErrors
paintErrors()

$('autoClose')?.addEventListener('click', () => switchView('chat'))
/**
 * The heartbeat chip in the top bar: what is scheduled, when it next runs and whether the last run worked.
 * It used to be a tooltip only, so the whole point (is the thing alive?) required hovering.
 */
function renderSchPop() {
  const sch = state.schedules ?? [], fds = state.feeds ?? []
  const row = (name, meta, tone) => `<div class="sch-row"><span class="sch-dot ${tone}"></span>
    <span class="sch-name">${esc(name)}</span><span class="sch-meta">${esc(meta)}</span></div>`
  const when = (x) => x.enabled
    ? (x.dailyAt ? '每天 ' + x.dailyAt : x.everySeconds ? '每 ' + x.everySeconds + ' 秒' : '') + (x.nextAt ? ' · 下次 ' + hhmm(x.nextAt) : '')
    : '已暂停'
  const tone = (x) => !x.enabled ? 'off' : (x.status === 'failed' ? 'bad' : '')
  $('schPop').innerHTML = `
    <div class="sch-sec"><div class="sch-t">定时任务</div>
      ${sch.length ? sch.map(s => row(s.name, when(s), tone(s))).join('') : '<div class="sch-empty">没有定时任务</div>'}</div>
    <div class="sch-sec"><div class="sch-t">订阅源</div>
      ${fds.length ? fds.map(f => row(f.name, when(f) + (f.lastAt ? ' · 上次 ' + hhmm(f.lastAt) : ''), tone(f))).join('') : '<div class="sch-empty">没有订阅源</div>'}</div>
    <div class="sch-foot"><button class="mini" id="schAll">打开自动化…</button></div>`
  $('schAll').addEventListener('click', () => { $('schPop').hidden = true; void openAutomation('feed') })
}
// The top bar has a backdrop-filter, which turns it into the containing block for fixed children (and clips them),
// so the panel lives on <body> and is positioned from the chip on every open.
document.body.appendChild($('schPop'));
