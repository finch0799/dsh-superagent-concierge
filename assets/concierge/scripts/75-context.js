// ── 上下文工程工作台（@文件挂载 / 仓库压缩打包 / Token 预算体检，三状态彻底解耦 + 服务端搜索 + IME 安全）──
let attachedContextFiles = []
let attachedFileMode = 'full'
let attachedRepoPack = null
let attachedKbItems = []
let ctxTab = 'files'
let ctxFilesCache = []
let ctxKbCache = []
let ctxKbFilter = ''
let ctxFileFilter = ''
let ctxFileSearchTimer = null
let ctxFileSeq = 0
let ctxImeComposing = false
let ctxPackModeChoice = 'outline'
let ctxPackResult = null
let ctxBudgetData = null

function estimateAttachedSummary() {
  let fileTok = 0
  let willTruncate = false
  for (const rel of attachedContextFiles) {
    const info = ctxFilesCache.find(f => f.rel === rel)
    const rawTok = info ? info.estimatedTokens : 300
    const est = attachedFileMode === 'outline' ? Math.max(40, Math.round(rawTok * 0.25)) : Math.min(1500, rawTok)
    if (attachedFileMode === 'full' && info && info.size > 4500) willTruncate = true
    fileTok += est
  }
  const kbTok = attachedKbItems.reduce((acc, it) => acc + (it.tokens || 300), 0)
  const packTok = attachedRepoPack ? (ctxPackResult?.estimatedTokens || 2000) : 0
  return { totalTok: fileTok + packTok + kbTok, fileTok, packTok, kbTok, willTruncate }
}

function renderCtxAttachBar() {
  const bar = $('ctxAttachBar')
  if (!bar) return
  const pills = []
  const sum = estimateAttachedSummary()
  for (const rel of attachedContextFiles) {
    const info = ctxFilesCache.find(f => f.rel === rel)
    const truncHint = attachedFileMode === 'full' && info && info.size > 4500 ? ' ⚠较长' : ''
    pills.push(`<div class="quote-pill" data-ctx-open="files" title="随消息附带文件（${attachedFileMode === 'outline' ? '精简结构' : '完整内容'}）"><b>文件</b><span class="q">${esc(rel)}${truncHint}</span><span class="x" data-ctx-rm-file="${esc(rel)}">✕</span></div>`)
  }
  for (const kb of attachedKbItems) {
    pills.push(`<div class="quote-pill" data-ctx-open="kb" title="按需引用个人知识库笔记"><b>📚 知识库</b><span class="q">${esc(kb.title)}</span><span class="x" data-ctx-rm-kb="${esc(kb.id)}">✕</span></div>`)
  }
  if (attachedRepoPack) {
    const scopeTxt = attachedRepoPack.files?.length ? `${attachedRepoPack.files.length} 个精选文件` : '整个目录'
    pills.push(`<div class="quote-pill" data-ctx-open="pack" title="随消息附带项目概览"><b>📦 项目概览（${attachedRepoPack.mode === 'outline' ? '精简' : '完整'}）</b><span class="q">${esc(scopeTxt)}</span><span class="x" data-ctx-rm-pack="1">✕</span></div>`)
  }
  if (pills.length) {
    pills.push(`<div class="quote-pill" data-ctx-open="budget" style="border-style:dashed" title="查看当前容量占用"><span>约 ~${sum.totalTok.toLocaleString()} tok${sum.willTruncate ? ' · 建议切精简模式' : ''}</span></div>`)
  }
  bar.innerHTML = pills.join('')
  bar.classList.toggle('on', pills.length > 0)
  const wbBtn = $('ctxWorkbenchBtn')
  if (wbBtn) {
    const n = attachedContextFiles.length + attachedKbItems.length + (attachedRepoPack ? 1 : 0)
    wbBtn.textContent = n > 0 ? `🧠 上下文 (${n})` : '🧠 上下文'
    wbBtn.classList.toggle('brand', n > 0)
  }
}

function updateCtxFootInfo() {
  const foot = $('ctxFootInfo')
  if (!foot) return
  const parts = []
  const sum = estimateAttachedSummary()
  if (attachedContextFiles.length) parts.push(`已选 ${attachedContextFiles.length} 个文件`)
  if (attachedKbItems.length) parts.push(`已引用 ${attachedKbItems.length} 条知识库`)
  if (attachedRepoPack) parts.push(`已附带项目概览`)
  foot.textContent = parts.length
    ? `${parts.join(' + ')}（发送成功后自动清空）`
    : '未选择额外资料（也可在聊天框直接输入 @ 选文件）'
}

function renderCtxFileListHtml(list) {
  return list.length ? list.map(f => {
    const checked = attachedContextFiles.includes(f.rel)
    const big = attachedFileMode === 'full' && f.size > 4500
    return `<label class="ctx-file-row ${checked ? 'sel' : ''}">
      <input type="checkbox" data-ctx-file="${esc(f.rel)}" ${checked ? 'checked' : ''} />
      <span class="ctx-file-path">${esc(f.rel)}</span>
      <span class="ctx-file-meta">${fmtBytes(f.size)} · ~${f.estimatedTokens} tok${big ? ' · ⚠将截断' : ''}</span>
    </label>`
  }).join('') : '<div class="auto-empty" style="padding:14px">未找到匹配的文本文件。</div>'
}

async function fetchCtxFiles(q) {
  const seq = ++ctxFileSeq
  const res = await fetch('/concierge/context/files?workspaceId=' + encodeURIComponent(wsId || '') + (q ? '&q=' + encodeURIComponent(q) : ''))
  if (!res.ok) return []
  const data = await res.json()
  if (seq !== ctxFileSeq) return null
  const files = data?.files || []
  if (!q) ctxFilesCache = files
  return files
}

function paintContextWorkbench() {
  const body = $('ctxBody')
  if (!body) return
  document.querySelectorAll('#ctxTabs .auto-tab').forEach(b => b.classList.toggle('on', b.dataset.ctxtab === ctxTab))
  updateCtxFootInfo()
  if (ctxTab === 'files') {
    body.innerHTML = `
      <div class="kb-toolbar">
        <input id="ctxFileSearch" placeholder="搜索文件名或路径…" value="${esc(ctxFileFilter)}" />
        <div class="seg">
          <button class="${attachedFileMode === 'full' ? 'on' : ''}" data-ctx-act="file-mode" data-val="full">完整内容</button>
          <button class="${attachedFileMode === 'outline' ? 'on' : ''}" data-ctx-act="file-mode" data-val="outline">精简结构</button>
        </div>
      </div>
      <div class="dnote">勾选最多 6 个文件随下一条消息发给助手，自动隐藏密钥与敏感配置。</div>
      <div class="ctx-file-list" id="ctxFileList">${renderCtxFileListHtml(ctxFilesCache)}</div>`
    return
  }
  if (ctxTab === 'kb') {
    const q = ctxKbFilter.trim().toLowerCase()
    const list = q
      ? ctxKbCache.filter(it => `${it.title} ${it.summary} ${(it.tags || []).join(' ')}`.toLowerCase().includes(q))
      : ctxKbCache
    body.innerHTML = `
      <div class="kb-toolbar">
        <input id="ctxKbSearch" placeholder="按标题或标签筛选可引用的知识库笔记…" value="${esc(ctxKbFilter)}" />
        <button class="mini" data-ctx-act="goto-pkb">打开完整知识库</button>
      </div>
      <div class="dnote">勾选最多 5 条个人知识库笔记，仅随下一条消息按需发给助手参考，不会平时占用对话空间。</div>
      <div class="ctx-file-list" id="ctxKbList">${list.length ? list.map(it => {
        const checked = attachedKbItems.some(x => x.id === it.id)
        return `<label class="ctx-file-row ${checked ? 'sel' : ''}">
          <input type="checkbox" data-ctx-kb="${esc(it.id)}" ${checked ? 'checked' : ''} />
          <span class="ctx-file-path" style="font-family:inherit">${esc(it.title)}</span>
          <span class="ctx-file-meta">${(it.tags || []).slice(0, 2).map(t => '#' + esc(t)).join(' ')}</span>
        </label>`
      }).join('') : '<div class="auto-empty" style="padding:14px">暂无可引用的知识库笔记；可以在消息、任务或画布中点「🏷 留存」添加。</div>'}</div>`
    return
  }
  if (ctxTab === 'pack') {
    const p = ctxPackResult
    const attachedThis = Boolean(attachedRepoPack && p && attachedRepoPack.mode === p.mode)
    body.innerHTML = `
      <div class="kb-toolbar">
        <div class="seg">
          <button class="${ctxPackModeChoice === 'outline' ? 'on' : ''}" data-ctx-act="pack-mode" data-val="outline">精简结构（省空间）</button>
          <button class="${ctxPackModeChoice === 'full' ? 'on' : ''}" data-ctx-act="pack-mode" data-val="full">完整内容</button>
        </div>
        <button class="mini brand" data-ctx-act="pack-run">生成项目概览</button>
        ${p ? `<button class="mini" data-ctx-act="pack-copy">复制内容</button><button class="mini brand" data-ctx-act="pack-attach">${attachedThis ? '✓ 已附带到下条消息' : '📎 附带到下条消息'}</button>` : ''}
      </div>
      <div class="dnote">一键整理目录结构与核心内容，方便助手快速了解项目全貌（自动跳过依赖目录并隐藏密钥）。</div>
      ${p ? `<div class="sys-actions">
        <span class="sys-pill ok">包含 ${p.filesIncluded} / ${p.totalFiles} 个文件</span>
        <span class="sys-pill">${fmtBytes((p.text || '').length)}</span>
        ${p.mode === 'outline' ? `<span class="sys-pill ok">节省约 ${p.savedPercent}% 空间</span>` : ''}
        <span class="sys-pill ${(p.redactedCount || 0) > 0 ? 'warn' : 'ok'}">🛡️ 已隐藏 ${p.redactedCount || 0} 处密钥</span>
      </div>
      <pre class="prompt-pre" style="max-height:300px">${esc(p.text)}</pre>` : '<div class="auto-empty" style="padding:20px 4px">点击「生成项目概览」，一键生成适合助手阅读的项目资料。</div>'}`
    return
  }
  // budget tab
  const b = ctxBudgetData
  if (!b) { body.innerHTML = '<div class="auto-empty">正在统计当前容量…</div>'; return }
  const sess = b.session || {}
  const sessPct = typeof sess.ratio === 'number' ? Math.round(sess.ratio * 100) : null
  const sum = estimateAttachedSummary()
  const perTurnInjectTok = (b.memory?.coreTokens || 0) + (b.memory?.intentTokens || 0) + (b.memory?.channelMemoryTokens || 0) + sum.totalTok
  body.innerHTML = `
    <div class="ctx-budget-grid">
      <div class="ctx-bcard">
        <b>当前对话容量</b>
        <div class="val">${sessPct !== null ? sessPct + '%' : '—'}</div>
        <small>${sess.usedTokens ? `已用 ${sess.usedTokens.toLocaleString()} / ${(sess.contextWindow || 0).toLocaleString()}` : '开始对话后显示实时占用'}</small>
      </div>
      <div class="ctx-bcard">
        <b>基础设定占用</b>
        <div class="val">~${(b.prompts?.orchestratorTokens || 0).toLocaleString()}</div>
        <small>助手规则与角色设定所需空间</small>
      </div>
      <div class="ctx-bcard">
        <b>下次发送附带资料</b>
        <div class="val">~${perTurnInjectTok.toLocaleString()}</div>
        <small>置顶记忆、全局规则与本次所选文件</small>
      </div>
      <div class="ctx-bcard">
        <b>长期记忆</b>
        <div class="val">${b.memory?.pinned || 0} / ${b.memory?.total || 0} 条</div>
        <small>已置顶 ${b.memory?.pinned || 0} 条 · 可选文件 ${b.workspaceFiles || 0} 个</small>
      </div>
    </div>
    <div class="sys-card" style="padding:13px 15px">
      <div class="sys-card-head">
        <h3 style="font-size:13.5px">使用建议</h3>
        <span class="sys-pill">${b.workspaceFiles || 0} 个可选文件</span>
      </div>
      <div class="dnote">
        1. 需要助手看具体文件时，在聊天框输入 <code>@文件名</code> 或使用「精简结构」，省空间且更聚焦。<br>
        2. 常用偏好放进「长期记忆 → 置顶」，每次对话都会自动生效。<br>
        3. 当前对话容量超过 70% 时，点下方「归档本轮并新开」带着摘要继续下一轮。
      </div>
      <div class="sys-actions">
        <button class="mini" data-ctx-act="goto-memory">管理长期记忆</button>
        <button class="mini brand" data-ctx-act="goto-archive">归档本轮并新开</button>
      </div>
    </div>`
}

let ctxOpenSeq = 0
async function openContextWorkbench(tab = 'files') {
  ctxTab = tab
  const mask = $('ctxMask')
  if (!mask) return
  const seq = ++ctxOpenSeq
  const reqWs = wsId
  mask.classList.add('on')
  const sub = $('ctxWsSub')
  if (sub) sub.textContent = '挑选要附带给助手的文件或项目概览，敏感密钥会自动隐藏'
  paintContextWorkbench()
  try {
    const [files, bRes, kbRes] = await Promise.all([
      fetchCtxFiles(ctxFileFilter.trim()),
      fetch('/concierge/context/budget?workspaceId=' + encodeURIComponent(reqWs || '') + '&channelId=' + encodeURIComponent(chId || '')).then(r => r.json()).catch(() => null),
      fetch('/concierge/kb?referenceable=1&limit=80').then(r => r.json()).catch(() => null),
    ])
    if (seq !== ctxOpenSeq || wsId !== reqWs || !mask.classList.contains('on')) return
    ctxBudgetData = bRes
    if (Array.isArray(kbRes?.items)) ctxKbCache = kbRes.items
    if (ctxTab === 'files' && files) {
      const host = $('ctxFileList')
      if (host) host.innerHTML = renderCtxFileListHtml(files)
      updateCtxFootInfo()
    } else {
      paintContextWorkbench()
    }
  } catch (err) { if (seq === ctxOpenSeq) showToast('读取上下文信息失败：' + err.message, 'err') }
}
function closeContextWorkbench() { ctxOpenSeq++; $('ctxMask')?.classList.remove('on') }
$('ctxWorkbenchBtn')?.addEventListener('click', () => void openContextWorkbench('files'))
$('contextPill')?.addEventListener('click', () => void openContextWorkbench('budget'))
$('ctxClose')?.addEventListener('click', closeContextWorkbench)
$('ctxDone')?.addEventListener('click', closeContextWorkbench)
$('ctxMask')?.addEventListener('click', e => { if (e.target === $('ctxMask')) closeContextWorkbench() })
$('ctxClearAttach')?.addEventListener('click', () => {
  attachedContextFiles = []; attachedRepoPack = null; attachedKbItems = []
  renderCtxAttachBar(); paintContextWorkbench()
  showToast('已清空已选资料', 'ok')
})
$('ctxTabs')?.addEventListener('click', e => {
  const b = e.target.closest('[data-ctxtab]')
  if (!b) return
  ctxTab = b.dataset.ctxtab || 'files'
  paintContextWorkbench()
})
$('ctxBody')?.addEventListener('compositionstart', () => { ctxImeComposing = true })
$('ctxBody')?.addEventListener('compositionend', e => {
  ctxImeComposing = false
  if (e.target) e.target.dispatchEvent(new Event('input', { bubbles: true }))
})
$('ctxBody')?.addEventListener('input', e => {
  if (ctxImeComposing) return
  if (e.target && e.target.id === 'ctxKbSearch') {
    ctxKbFilter = e.target.value
    paintContextWorkbench()
    const inp = $('ctxKbSearch')
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length) }
    return
  }
  if (e.target && e.target.id === 'ctxFileSearch') {
    ctxFileFilter = e.target.value
    clearTimeout(ctxFileSearchTimer)
    ctxFileSearchTimer = setTimeout(async () => {
      const files = await fetchCtxFiles(ctxFileFilter.trim())
      if (files && ctxTab === 'files') {
        const host = $('ctxFileList')
        if (host) host.innerHTML = renderCtxFileListHtml(files)
      }
    }, 150)
  }
})
$('ctxBody')?.addEventListener('change', e => {
  const kbCb = e.target.closest('input[data-ctx-kb]')
  if (kbCb) {
    const id = kbCb.dataset.ctxKb
    if (kbCb.checked) {
      if (!attachedKbItems.some(x => x.id === id)) {
        if (attachedKbItems.length >= 5) { kbCb.checked = false; showToast('单条消息最多引用 5 条知识库笔记', 'err'); return }
        const item = ctxKbCache.find(x => x.id === id)
        if (item) attachedKbItems.push({ id: item.id, title: item.title, tags: item.tags || [], tokens: Math.max(80, Math.round(((item.content || item.summary || '').length) / 3)) })
      }
    } else {
      attachedKbItems = attachedKbItems.filter(x => x.id !== id)
    }
    kbCb.closest('.ctx-file-row')?.classList.toggle('sel', kbCb.checked)
    renderCtxAttachBar(); updateCtxFootInfo()
    return
  }
  const cb = e.target.closest('input[data-ctx-file]')
  if (!cb) return
  const rel = cb.dataset.ctxFile
  if (cb.checked) {
    if (!attachedContextFiles.includes(rel)) {
      if (attachedContextFiles.length >= 6) { cb.checked = false; showToast('单条消息最多挂载 6 个文件，更多文件请用「仓库打包」', 'err'); return }
      attachedContextFiles.push(rel)
    }
  } else {
    attachedContextFiles = attachedContextFiles.filter(x => x !== rel)
  }
  // 原地切高亮，绝不重建列表导致滚动条跳回顶部！
  cb.closest('.ctx-file-row')?.classList.toggle('sel', cb.checked)
  renderCtxAttachBar(); updateCtxFootInfo()
})
$('ctxBody')?.addEventListener('click', async e => {
  const btn = e.target.closest('[data-ctx-act]')
  if (!btn) return
  const act = btn.dataset.ctxAct
  if (act === 'file-mode') {
    attachedFileMode = btn.dataset.val === 'outline' ? 'outline' : 'full'
    renderCtxAttachBar(); paintContextWorkbench(); return
  }
  if (act === 'pack-mode') { ctxPackModeChoice = btn.dataset.val === 'full' ? 'full' : 'outline'; paintContextWorkbench(); return }
  if (act === 'pack-run') {
    const out = await withBusy(btn, () => autoCall('/concierge/context/pack', {
      workspaceId: wsId || '', mode: ctxPackModeChoice, maxChars: 16000,
    }))
    if (out?.error) showToast(out.error, 'err')
    else { ctxPackResult = out; paintContextWorkbench(); showToast(`已打包 ${out.filesIncluded} 个文件（~${out.estimatedTokens} tok）`, 'ok') }
    return
  }
  if (act === 'pack-copy' && ctxPackResult?.text) {
    try { await navigator.clipboard.writeText(ctxPackResult.text); showToast('已复制项目概览内容', 'ok') }
    catch { showToast('复制失败', 'err') }
    return
  }
  if (act === 'pack-attach' && ctxPackResult) {
    attachedRepoPack = { mode: ctxPackResult.mode === 'full' ? 'full' : 'outline', maxChars: 16000 }
    renderCtxAttachBar(); paintContextWorkbench()
    showToast('已挂载仓库快照到下一条消息', 'ok')
    return
  }
  if (act === 'goto-pkb') { closeContextWorkbench(); switchView('kb'); return }
  if (act === 'goto-memory') { closeContextWorkbench(); memTab = 'kb'; switchView('memory'); return }
  if (act === 'goto-archive') { closeContextWorkbench(); void archiveGeneration(); return }
})
$('ctxAttachBar')?.addEventListener('click', e => {
  const rmFile = e.target.closest('[data-ctx-rm-file]')
  if (rmFile) { attachedContextFiles = attachedContextFiles.filter(x => x !== rmFile.dataset.ctxRmFile); renderCtxAttachBar(); return }
  const rmKb = e.target.closest('[data-ctx-rm-kb]')
  if (rmKb) { attachedKbItems = attachedKbItems.filter(x => x.id !== rmKb.dataset.ctxRmKb); renderCtxAttachBar(); return }
  if (e.target.closest('[data-ctx-rm-pack]')) { attachedRepoPack = null; renderCtxAttachBar(); return }
  const open = e.target.closest('[data-ctx-open]')
  if (open) void openContextWorkbench(open.dataset.ctxOpen)
})

