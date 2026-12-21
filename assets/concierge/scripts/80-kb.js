// ── 个人知识库（按需多标签留存 / 阅读编辑 / AI 整理 / 对话按需引用）──
const PKB_PRESET_TAGS = ['已验收', '好方案', '交付物', '复盘总结', '待跟进', '参考资料']
let pkbItems = []
let pkbStats = { total: 0, starred: 0, organized: 0, unorganized: 0, referenceable: 0, tags: [] }
let pkbSelectedId = ''
let pkbFilterTags = []
let pkbFilterMode = 'all' // 'all' | 'starred' | 'unorganized'
let pkbQuery = ''
let pkbWsOnly = false
let pkbShowRaw = false
let pkbEditMode = false
let pkbSelectMode = false
let pkbCheckedIds = new Set()
let pkbIme = false
let pkbSearchTimer = null
let pkbSeq = 0

let kbSaveDraft = { id: '', sourceKind: 'manual', sourceRef: '', tags: [] }

function renderKbSaveTagChips() {
  const host = $('kbSavePresetTags')
  if (!host) return
  const pool = [...new Set([...PKB_PRESET_TAGS, ...(pkbStats.tags || []).map(t => t.tag), ...kbSaveDraft.tags])]
  host.innerHTML = pool.map(tag => {
    const on = kbSaveDraft.tags.some(t => t.toLowerCase() === tag.toLowerCase())
    return `<button type="button" class="pkb-tag-chip ${on ? 'on' : ''}" data-kbsave-tag="${esc(tag)}"># ${esc(tag)}</button>`
  }).join('')
}

function openKbSaveModal(opts = {}) {
  const mask = $('kbSaveMask')
  if (!mask) return
  const editing = Boolean(opts.id)
  kbSaveDraft = {
    id: opts.id || '',
    sourceKind: opts.sourceKind || 'manual',
    sourceRef: opts.sourceRef || '',
    tags: Array.isArray(opts.tags) ? [...new Set(opts.tags.map(t => String(t).trim()).filter(Boolean))] : [],
  }
  if ($('kbSaveHeading')) $('kbSaveHeading').textContent = editing ? '编辑知识库笔记' : '留存到个人知识库'
  if ($('kbSaveTitle')) $('kbSaveTitle').value = opts.title || ''
  if ($('kbSaveSummary')) $('kbSaveSummary').value = opts.summary || ''
  if ($('kbSaveContent')) $('kbSaveContent').value = opts.content || ''
  if ($('kbSaveTagInput')) $('kbSaveTagInput').value = ''
  if ($('kbSaveKeepFull')) {
    $('kbSaveKeepFull').checked = opts.keepFull !== false
    $('kbSaveKeepFull').disabled = editing
  }
  if ($('kbSaveContentWrap')) $('kbSaveContentWrap').style.display = $('kbSaveKeepFull')?.checked ? '' : 'none'
  if ($('kbSaveAllowRef')) $('kbSaveAllowRef').checked = opts.allowReference !== false
  if ($('kbSaveAiNow')) $('kbSaveAiNow').checked = false
  if ($('kbSaveAiRow')) $('kbSaveAiRow').style.display = editing ? 'none' : ''
  if ($('kbSaveOk')) $('kbSaveOk').textContent = editing ? '保存修改' : '保存留存'
  renderKbSaveTagChips()
  mask.classList.add('on')
  setTimeout(() => $('kbSaveTitle')?.focus(), 40)
}

function closeKbSaveModal() {
  $('kbSaveMask')?.classList.remove('on')
}

function addKbSaveCustomTag() {
  const inp = $('kbSaveTagInput')
  if (!inp) return
  const raw = inp.value.trim()
  if (!raw) return
  for (const part of raw.split(/[,，\s]+/)) {
    const clean = part.trim().replace(/^#+/, '').slice(0, 24)
    if (clean && !kbSaveDraft.tags.some(t => t.toLowerCase() === clean.toLowerCase())) {
      kbSaveDraft.tags.push(clean)
    }
  }
  inp.value = ''
  renderKbSaveTagChips()
}

$('kbSavePresetTags')?.addEventListener('click', e => {
  const chip = e.target.closest('[data-kbsave-tag]')
  if (!chip) return
  const tag = chip.dataset.kbsaveTag
  const idx = kbSaveDraft.tags.findIndex(t => t.toLowerCase() === tag.toLowerCase())
  if (idx >= 0) kbSaveDraft.tags.splice(idx, 1)
  else kbSaveDraft.tags.push(tag)
  renderKbSaveTagChips()
})
$('kbSaveTagAddBtn')?.addEventListener('click', addKbSaveCustomTag)
$('kbSaveTagInput')?.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Enter') { e.preventDefault(); addKbSaveCustomTag() }
})
$('kbSaveMask')?.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key !== 'Enter') return
  const t = e.target
  if (!t || t.id === 'kbSaveTagInput') return
  const submit = (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio')
    || (t.tagName === 'TEXTAREA' && (e.ctrlKey || e.metaKey))
  if (!submit) return
  const okBtn = $('kbSaveOk')
  if (okBtn && !okBtn.disabled && !okBtn.dataset.busy) { e.preventDefault(); okBtn.click() }
})
$('kbSaveKeepFull')?.addEventListener('change', e => {
  if ($('kbSaveContentWrap')) $('kbSaveContentWrap').style.display = e.target.checked ? '' : 'none'
})
$('kbSaveClose')?.addEventListener('click', closeKbSaveModal)
$('kbSaveCancel')?.addEventListener('click', closeKbSaveModal)
$('kbSaveMask')?.addEventListener('click', e => { if (e.target === $('kbSaveMask')) closeKbSaveModal() })
$('kbSaveOk')?.addEventListener('click', async e => {
  addKbSaveCustomTag()
  const btn = e.currentTarget
  const title = ($('kbSaveTitle')?.value || '').trim()
  const summary = ($('kbSaveSummary')?.value || '').trim()
  const keepFull = Boolean($('kbSaveKeepFull')?.checked)
  const content = keepFull ? ($('kbSaveContent')?.value || '').trim() : ''
  const allowReference = Boolean($('kbSaveAllowRef')?.checked)
  const aiNow = Boolean($('kbSaveAiNow')?.checked) && !kbSaveDraft.id
  if (!content && !summary) { showToast('摘要和正文不能同时为空', 'err'); return }
  const payload = kbSaveDraft.id
    ? { action: 'update', id: kbSaveDraft.id, title, summary, content, tags: kbSaveDraft.tags, allowReference }
    : {
      action: 'add', title, summary, content: content || summary, tags: kbSaveDraft.tags,
      sourceKind: kbSaveDraft.sourceKind, sourceRef: kbSaveDraft.sourceRef,
      workspaceId: wsId || '', workspaceName: ws()?.name || '', allowReference,
    }
  const out = await withBusy(btn, () => autoCall('/concierge/kb', payload))
  if (out === undefined) return
  if (out?.error) { showToast(out.error, 'err'); return }
  const savedItem = out.item
  if (out.stats) pkbStats = out.stats
  closeKbSaveModal()
  if (savedItem?.id) pkbSelectedId = savedItem.id
  if (aiNow && savedItem?.id) {
    showToast('已留存，正在让 AI 整理结构…', 'ok')
    const org = await autoCall('/concierge/kb/organize', { mode: 'single', id: savedItem.id })
    if (org?.error) showToast('留存成功，但 AI 整理失败：' + org.error, 'err')
    else showToast('✨ 已留存并完成 AI 整理', 'ok')
  } else {
    showToast(kbSaveDraft.id ? '已保存修改' : '已留存到个人知识库', 'ok')
  }
  if (view === 'kb') await loadPersonalKb()
})

function attachKbItemToChat(item) {
  if (!item) return
  if (!item.allowReference) {
    showToast('该笔记未开启「允许对话引用」，请先编辑开启', 'err')
    return
  }
  if (!attachedKbItems.some(x => x.id === item.id)) {
    if (attachedKbItems.length >= 5) { showToast('单条消息最多引用 5 条知识库笔记', 'err'); return }
    attachedKbItems.push({
      id: item.id,
      title: item.title,
      tags: item.tags || [],
      tokens: Math.max(80, Math.round(((item.content || item.summary || '').length) / 3)),
    })
  }
  renderCtxAttachBar()
  switchView('chat')
  input.focus()
  showToast('已附带到当前对话：' + item.title, 'ok')
}

function paintPersonalKb() {
  const tagBar = $('pkbTagBar')
  const batchBar = $('pkbBatchBar')
  const selToggle = $('pkbSelectToggle')
  const listEl = $('pkbList')
  const readerEl = $('pkbReader')
  if (!tagBar || !listEl || !readerEl) return
  if (selToggle) {
    selToggle.classList.toggle('brand', pkbSelectMode)
    selToggle.textContent = pkbSelectMode ? '✓ 退出选择' : '☑ 批量选择'
  }
  const validSet = new Set(pkbItems.map(it => it.id))
  for (const id of [...pkbCheckedIds]) if (!validSet.has(id)) pkbCheckedIds.delete(id)
  if (batchBar) {
    batchBar.hidden = !pkbSelectMode
    if (pkbSelectMode) {
      batchBar.innerHTML = `
        <b>已选 ${pkbCheckedIds.size} 条</b>
        <button class="mini" data-pkb-batch="all">全选当前 (${pkbItems.length})</button>
        <button class="mini" data-pkb-batch="none" ${pkbCheckedIds.size ? '' : 'disabled'}>清空</button>
        <button class="mini brand" data-pkb-batch="organize" ${pkbCheckedIds.size ? '' : 'disabled'}>✨ AI 合并整理已选</button>
        <button class="mini" data-pkb-batch="export-md" ${pkbCheckedIds.size ? '' : 'disabled'}>导出已选 Markdown</button>`
    }
  }
  const st = pkbStats || { total: 0, starred: 0, unorganized: 0, tags: [] }
  const modePills = [
    `<button class="pkb-tag-chip ${pkbFilterMode === 'all' && !pkbFilterTags.length ? 'on' : ''}" data-pkb-mode="all">全部 (${st.total || 0})</button>`,
    `<button class="pkb-tag-chip ${pkbFilterMode === 'starred' ? 'on' : ''}" data-pkb-mode="starred">⭐ 精选 (${st.starred || 0})</button>`,
    `<button class="pkb-tag-chip ${pkbFilterMode === 'unorganized' ? 'on' : ''}" data-pkb-mode="unorganized">待整理 (${st.unorganized || 0})</button>`,
  ]
  const tagPills = (st.tags || []).map(t => {
    const on = pkbFilterTags.some(x => x.toLowerCase() === t.tag.toLowerCase())
    return `<button class="pkb-tag-chip ${on ? 'on' : ''}" data-pkb-tag="${esc(t.tag)}"># ${esc(t.tag)} (${t.count})</button>`
  })
  const clearTagBtn = pkbFilterTags.length ? `<button class="pkb-tag-chip" data-pkb-clear-tags="1">清除标签筛选 ✕</button>` : ''
  tagBar.innerHTML = [...modePills, ...tagPills, clearTagBtn].join('')

  if (!pkbItems.length) {
    listEl.innerHTML = `<div class="pkb-list-empty">${pkbQuery.trim() || pkbFilterTags.length || pkbFilterMode !== 'all'
      ? '当前筛选条件下没有笔记。'
      : '知识库还是空的。你可以在聊天回复、任务详情或文档画布点「🏷 留存」，也可以点右上角「+ 新建笔记」。'}</div>`
    readerEl.innerHTML = `<div class="auto-empty" style="padding:36px 14px">把你认可的结果打上标签留在这里，既方便日后随时回看，也能让 AI 帮你整理得井井有条，需要时再按需引用回对话。</div>`
    return
  }

  if (!pkbSelectedId || !pkbItems.some(it => it.id === pkbSelectedId)) {
    pkbSelectedId = pkbItems[0].id
    pkbShowRaw = false
    pkbEditMode = false
  }
  const cur = pkbItems.find(it => it.id === pkbSelectedId) || pkbItems[0]

  listEl.innerHTML = pkbItems.map(it => {
    const on = it.id === cur.id
    const checked = pkbCheckedIds.has(it.id)
    const srcLabel = { message: '对话', ticket: '任务', document: '文档', manual: '笔记' }[it.sourceKind] || '笔记'
    return `<button type="button" class="pkb-item ${on ? 'on' : ''}" data-pkb-pick="${esc(it.id)}">
      <div class="pkb-item-top">
        ${pkbSelectMode ? `<input type="checkbox" class="pkb-chk" data-pkb-chk="${esc(it.id)}" ${checked ? 'checked' : ''} />` : ''}
        ${it.starred ? '<span>⭐</span>' : ''}
        <span class="pkb-item-title">${esc(it.title)}</span>
        ${it.organized ? '<span class="sys-pill ok" style="font-size:10px;padding:1px 6px">已整理</span>' : ''}
      </div>
      <div class="pkb-item-sum">${esc(it.summary || it.content.replace(/\s+/g, ' ').slice(0, 110))}</div>
      ${(it.tags && it.tags.length) ? `<div class="kb-tags">${it.tags.slice(0, 4).map(t => `<span class="pkb-tag-badge">#${esc(t)}</span>`).join('')}</div>` : ''}
      <div class="pkb-item-meta">
        <span>${srcLabel}${it.workspaceName ? ' · ' + esc(it.workspaceName) : ''}</span>
        <span>${esc(String(it.updatedAt || '').slice(0, 10))}</span>
      </div>
    </button>`
  }).join('')

  const srcNames = { message: '来自对话', ticket: '来自任务', document: '来自文档快照', manual: '手动笔记' }
  const showingRaw = Boolean(pkbShowRaw && cur.rawContent)
  const displayMd = showingRaw ? cur.rawContent : (cur.content || cur.summary)

  readerEl.innerHTML = `
    <div class="pkb-reader-head">
      <div style="min-width:0;flex:1 1 240px">
        <h3>${cur.starred ? '⭐ ' : ''}${esc(cur.title)}</h3>
        <div class="kb-tags" style="margin-top:8px">
          ${(cur.tags || []).map(t => `<span class="pkb-tag-badge">#${esc(t)}</span>`).join('') || '<span class="dnote">无标签</span>'}
          <span class="sys-pill" style="font-size:10.5px">${srcNames[cur.sourceKind] || '笔记'}${cur.workspaceName ? ' · ' + esc(cur.workspaceName) : ''}</span>
          ${cur.organized ? '<span class="sys-pill ok" style="font-size:10.5px">✨ AI 已整理</span>' : '<span class="sys-pill" style="font-size:10.5px">原始记录</span>'}
          <span class="sys-pill" style="font-size:10.5px">${cur.allowReference ? '允许对话引用' : '仅个人归档'}</span>
        </div>
      </div>
      <div class="sys-actions">
        <button class="mini brand" data-pkb-act="ref" data-id="${esc(cur.id)}" ${cur.allowReference ? '' : 'disabled'} title="将此笔记附带到当前对话输入框">📎 引用到对话</button>
        <button class="mini" data-pkb-act="organize" data-id="${esc(cur.id)}" title="让 AI 整理结构并保留原文备份">✨ AI 整理</button>
        <button class="mini" data-pkb-act="star" data-id="${esc(cur.id)}">${cur.starred ? '取消精选' : '⭐ 精选'}</button>
        <button class="mini" data-pkb-act="edit" data-id="${esc(cur.id)}">编辑</button>
        <button class="mini" data-pkb-act="copy" data-id="${esc(cur.id)}">复制</button>
        <button class="mini danger" data-pkb-act="delete" data-id="${esc(cur.id)}">删除</button>
      </div>
    </div>
    ${cur.summary ? `<div class="pkb-summary-box"><b>核心摘要：</b>${esc(cur.summary)}</div>` : ''}
    ${cur.rawContent ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <div class="seg">
        <button class="${!showingRaw ? 'on' : ''}" data-pkb-act="view-cur">整理版</button>
        <button class="${showingRaw ? 'on' : ''}" data-pkb-act="view-raw">查看原始记录</button>
      </div>
      ${showingRaw ? `<button class="mini" data-pkb-act="restore-raw" data-id="${esc(cur.id)}">恢复为原稿</button>` : ''}
    </div>` : ''}
    <div class="pkb-reader-body">${renderRichMd(displayMd)}</div>
    <div class="dnote" style="margin-top:auto;padding-top:10px;border-top:1px solid var(--line-soft)">
      留存时间：${esc(String(cur.createdAt || '').slice(0, 16).replace('T', ' '))} · 最近更新：${esc(String(cur.updatedAt || '').slice(0, 16).replace('T', ' '))}${cur.sourceRef ? ' · 来源：' + esc(cur.sourceRef) : ''}
    </div>`
}

async function loadPersonalKb() {
  const seq = ++pkbSeq
  const params = new URLSearchParams()
  if (pkbQuery.trim()) params.set('q', pkbQuery.trim())
  if (pkbFilterTags.length) params.set('tags', pkbFilterTags.join(','))
  if (pkbFilterMode === 'starred') params.set('starred', '1')
  if (pkbFilterMode === 'unorganized') params.set('unorganized', '1')
  if (pkbWsOnly && wsId) params.set('workspaceId', wsId)
  try {
    const res = await fetch('/concierge/kb?' + params.toString())
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    if (seq !== pkbSeq) return
    pkbItems = Array.isArray(data?.items) ? data.items : []
    if (data?.stats) pkbStats = data.stats
    paintPersonalKb()
  } catch (err) {
    if (seq === pkbSeq) showToast('读取知识库失败：' + err.message, 'err')
  }
}

async function runBatchOrganize(btn, explicitIds) {
  const ids = (explicitIds && explicitIds.length)
    ? explicitIds.slice(0, 12)
    : (pkbCheckedIds.size ? [...pkbCheckedIds].slice(0, 12) : pkbItems.slice(0, 12).map(it => it.id))
  if (!ids.length) { showToast('请先选择或筛选要汇总整理的条目', 'err'); return }
  const ok = await openModal({
    title: 'AI 汇总整理',
    message: `将选中的 ${ids.length} 条笔记汇总提炼成一篇结构化新笔记（原始记录全部保留不变）。`,
    okText: '开始汇总整理',
  })
  if (!ok) return
  const out = await withBusy(btn, () => autoCall('/concierge/kb/organize', {
    mode: 'batch',
    ids,
    workspaceId: pkbWsOnly ? (wsId || '') : '',
    tag: pkbFilterTags[0] || '',
  }))
  if (out === undefined) return
  if (out?.error) { showToast(out.error, 'err'); return }
  if (out.item?.id) pkbSelectedId = out.item.id
  pkbSelectMode = false
  pkbCheckedIds.clear()
  pkbFilterMode = 'all'; pkbFilterTags = []
  await loadPersonalKb()
  showToast(`✨ 已将 ${out.sourceCount || ids.length} 条记录整理汇总为新笔记`, 'ok')
}

function downloadKbExport(format, extraParams = {}) {
  const qs = new URLSearchParams({ format, ...extraParams })
  if (pkbWsOnly && wsId) qs.set('workspaceId', wsId)
  const a = document.createElement('a')
  a.href = '/concierge/kb/export?' + qs.toString()
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

$('pkbRefresh')?.addEventListener('click', () => void loadPersonalKb())
$('pkbAddBtn')?.addEventListener('click', () => openKbSaveModal({ tags: pkbFilterTags.length ? [...pkbFilterTags] : ['好方案'] }))
$('pkbSelectToggle')?.addEventListener('click', () => {
  pkbSelectMode = !pkbSelectMode
  if (!pkbSelectMode) pkbCheckedIds.clear()
  paintPersonalKb()
})
$('pkbBatchBar')?.addEventListener('click', e => {
  const btn = e.target.closest('[data-pkb-batch]')
  if (!btn) return
  const act = btn.dataset.pkbBatch
  if (act === 'all') { pkbItems.forEach(it => pkbCheckedIds.add(it.id)); paintPersonalKb(); return }
  if (act === 'none') { pkbCheckedIds.clear(); paintPersonalKb(); return }
  if (act === 'organize') { void runBatchOrganize(btn, [...pkbCheckedIds]); return }
  if (act === 'export-md' && pkbCheckedIds.size) {
    downloadKbExport('md', { ids: [...pkbCheckedIds].join(',') })
    showToast(`正在导出已选 ${pkbCheckedIds.size} 条为 Markdown`, 'ok')
  }
})
$('pkbExportBtn')?.addEventListener('click', async () => {
  if (!pkbStats.total) { showToast('知识库暂无可导出的笔记', 'err'); return }
  const r = await openModal({
    title: '导出 / 备份知识库',
    message: '导出内容仅包含你的笔记与可选记忆，绝不包含任何 API Key 或账号密钥。',
    okText: '立即导出',
    fields: [{
      label: '导出格式',
      type: 'select',
      value: 'json-all',
      options: [
        { value: 'json-all', label: '完整备份包 (.json，含知识库 + 长期记忆 + 全局规则，可一键恢复)' },
        { value: 'json-kb', label: '仅知识库备份 (.json，可一键恢复)' },
        { value: 'md', label: 'Markdown 合集 (.md，方便阅读或放进其他笔记软件)' },
      ],
    }],
  })
  if (!r) return
  if (r.f0 === 'md') downloadKbExport('md')
  else if (r.f0 === 'json-kb') downloadKbExport('json')
  else downloadKbExport('json', { includeMemory: '1' })
  showToast('已开始下载导出文件', 'ok')
})
$('pkbImportBtn')?.addEventListener('click', () => $('pkbImportFile')?.click())
$('pkbImportFile')?.addEventListener('change', async e => {
  const file = e.target.files?.[0]
  e.target.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const parsed = JSON.parse(text)
    const out = await autoCall('/concierge/kb/import', parsed)
    if (out?.error) { showToast('导入失败：' + out.error, 'err'); return }
    await loadPersonalKb()
    showToast(`已导入 ${out.importedKb || 0} 条笔记${out.skippedKb ? `（跳过重复 ${out.skippedKb} 条）` : ''}${out.importedMemories ? `、${out.importedMemories} 条记忆` : ''}`, 'ok')
  } catch (err) {
    showToast('备份文件格式无效：' + err.message, 'err')
  }
})
$('pkbBatchOrganize')?.addEventListener('click', e => void runBatchOrganize(e.currentTarget))
$('pkbWsOnly')?.addEventListener('change', e => { pkbWsOnly = Boolean(e.target.checked); void loadPersonalKb() })
$('pkbSearch')?.addEventListener('compositionstart', () => { pkbIme = true })
$('pkbSearch')?.addEventListener('compositionend', e => {
  pkbIme = false
  pkbQuery = e.target.value || ''
  void loadPersonalKb()
})
$('pkbSearch')?.addEventListener('input', e => {
  if (pkbIme) return
  pkbQuery = e.target.value || ''
  clearTimeout(pkbSearchTimer)
  pkbSearchTimer = setTimeout(() => void loadPersonalKb(), 180)
})
$('pkbTagBar')?.addEventListener('click', e => {
  const modeBtn = e.target.closest('[data-pkb-mode]')
  if (modeBtn) {
    pkbFilterMode = modeBtn.dataset.pkbMode || 'all'
    if (pkbFilterMode === 'all') pkbFilterTags = []
    void loadPersonalKb()
    return
  }
  if (e.target.closest('[data-pkb-clear-tags]')) {
    pkbFilterTags = []
    void loadPersonalKb()
    return
  }
  const tagBtn = e.target.closest('[data-pkb-tag]')
  if (tagBtn) {
    const tag = tagBtn.dataset.pkbTag
    const idx = pkbFilterTags.findIndex(t => t.toLowerCase() === tag.toLowerCase())
    if (idx >= 0) pkbFilterTags.splice(idx, 1)
    else pkbFilterTags.push(tag)
    pkbFilterMode = 'all'
    void loadPersonalKb()
  }
})
$('pkbList')?.addEventListener('click', e => {
  const chk = e.target.closest('[data-pkb-chk]')
  if (chk) {
    const id = chk.dataset.pkbChk
    if (chk.checked) pkbCheckedIds.add(id)
    else pkbCheckedIds.delete(id)
    paintPersonalKb()
    return
  }
  const itemBtn = e.target.closest('[data-pkb-pick]')
  if (!itemBtn) return
  const id = itemBtn.dataset.pkbPick
  if (pkbSelectMode) {
    if (pkbCheckedIds.has(id)) pkbCheckedIds.delete(id)
    else pkbCheckedIds.add(id)
    pkbSelectedId = id
    paintPersonalKb()
    return
  }
  pkbSelectedId = id
  pkbShowRaw = false
  paintPersonalKb()
})
$('pkbReader')?.addEventListener('click', async e => {
  const btn = e.target.closest('[data-pkb-act]')
  if (!btn) return
  const act = btn.dataset.pkbAct
  const id = btn.dataset.id || pkbSelectedId
  const cur = pkbItems.find(it => it.id === id)
  if (act === 'view-cur') { pkbShowRaw = false; paintPersonalKb(); return }
  if (act === 'view-raw') { pkbShowRaw = true; paintPersonalKb(); return }
  if (!cur) return
  if (act === 'ref') { attachKbItemToChat(cur); return }
  if (act === 'copy') {
    const md = `# ${cur.title}\n\n${cur.tags?.length ? '标签：' + cur.tags.map(t => '#' + t).join(' ') + '\n\n' : ''}${cur.summary ? '> ' + cur.summary + '\n\n' : ''}${cur.content}`
    try { await navigator.clipboard.writeText(md); showToast('已复制 Markdown 内容', 'ok') } catch { showToast('复制失败', 'err') }
    return
  }
  if (act === 'star') {
    const out = await withBusy(btn, () => autoCall('/concierge/kb', { action: 'star', id: cur.id, starred: !cur.starred }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else { await loadPersonalKb(); showToast(cur.starred ? '已取消精选' : '已加入精选', 'ok') }
    return
  }
  if (act === 'edit') {
    openKbSaveModal({
      id: cur.id, title: cur.title, summary: cur.summary, content: cur.content,
      tags: cur.tags || [], allowReference: cur.allowReference, sourceKind: cur.sourceKind, sourceRef: cur.sourceRef,
    })
    return
  }
  if (act === 'organize') {
    const out = await withBusy(btn, () => autoCall('/concierge/kb/organize', { mode: 'single', id: cur.id }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else { pkbShowRaw = false; await loadPersonalKb(); showToast('✨ AI 整理完成（原稿已保留，可随时切换查看）', 'ok') }
    return
  }
  if (act === 'restore-raw') {
    const out = await withBusy(btn, () => autoCall('/concierge/kb', { action: 'restore-raw', id: cur.id }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else { pkbShowRaw = false; await loadPersonalKb(); showToast('已恢复原始记录', 'ok') }
    return
  }
  if (act === 'delete') {
    const ok = await openModal({ title: '删除这条知识库笔记？', message: `「${cur.title}」删除后不可恢复。`, okText: '确认删除', danger: true })
    if (!ok) return
    const out = await withBusy(btn, () => autoCall('/concierge/kb', { action: 'delete', id: cur.id }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else {
      attachedKbItems = attachedKbItems.filter(x => x.id !== cur.id)
      renderCtxAttachBar()
      if (pkbSelectedId === cur.id) pkbSelectedId = ''
      await loadPersonalKb()
      showToast('已删除', 'ok')
    }
  }
})

