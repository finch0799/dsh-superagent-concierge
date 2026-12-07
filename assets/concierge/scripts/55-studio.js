// ── 融合进会话的文档 / PPT 实时画布侧面板（与任务详情抽屉一致：右侧实时预览 + 全屏切换 + 与聊天框联动）──
let canvasOpen = false
let canvasLinked = false
let studioFiles = []
let studioPath = ''
let studioFullPath = ''
let studioTicketId = ''
let studioKind = 'doc'
let studioEditMode = 'preview'
let studioContent = ''
let studioDirty = false
let studioMtime = 0
let studioSlideIdx = 0
let studioPptTheme = 't-navy'
let studioPollTimer = null

function paintCanvasLinkBar() {
  const bar = $('canvasLinkBar')
  const toggleBtn = $('canvasToggleBtn')
  if (toggleBtn) toggleBtn.classList.toggle('brand', canvasOpen)
  const inDocMode = Boolean(canvasOpen && canvasLinked && studioPath)
  sendBtn.textContent = inDocMode ? '改写文档' : '发送'
  sendBtn.classList.toggle('doc-mode', inDocMode)
  if (!bar) return
  if (canvasOpen && studioPath) {
    bar.classList.add('on')
    bar.innerHTML = canvasLinked
      ? `<span class="canvas-link-pill"><span>${studioKind === 'deck' ? '📊' : '📄'} 联动改稿中：${esc(studioPath)}（@成员或挂代码文件时仍走正常对话）</span><button id="canvasUnlinkBtn" title="切回只读预览，正常聊天">切回只读 ✕</button></span>`
      : `<button class="quick-chip" id="canvasRelinkBtn">✏️ 开启联动 AI 改稿：${esc(studioPath)}（当前为只读预览）</button>`
    input.placeholder = canvasLinked
      ? `直接说怎么改「${studioPath}」（例如：把第 2 页改成 3 列对比 / 润色全文）`
      : '直接说你想做什么…（输入 @ 选成员或文件）'
  } else {
    bar.classList.remove('on')
    bar.innerHTML = ''
    input.placeholder = '直接说你想做什么…（输入 @ 选成员或文件）'
  }
}

function setCanvasWide(on) {
  canvasDrawer?.classList.toggle('wide', on)
  document.body.classList.toggle('canvas-wide', on)
}

function setCanvasOpen(on) {
  if (on && drawer.classList.contains('on')) setDrawerOpen(false)
  if (!on && studioDirty && !confirm('画布源码有未保存修改，确定关闭？')) return
  canvasOpen = Boolean(on)
  if (!canvasOpen) studioDirty = false
  canvasDrawer?.classList.toggle('on', canvasOpen)
  document.body.classList.toggle('canvas-open', canvasOpen)
  if (!canvasOpen) setCanvasWide(false)
  paintCanvasLinkBar()
}

async function openCanvasDrawer(preferKind, linkMode = false) {
  if (view !== 'chat') switchView('chat')
  canvasLinked = Boolean(linkMode)
  setCanvasOpen(true)
  await initStudio(preferKind)
}

$('canvasToggleBtn')?.addEventListener('click', () => {
  if (canvasOpen) setCanvasOpen(false)
  else void openCanvasDrawer(undefined, false)
})
$('canvasWide')?.addEventListener('click', () => setCanvasWide(!canvasDrawer?.classList.contains('wide')))
$('canvasClose')?.addEventListener('click', () => setCanvasOpen(false))
$('canvasLinkBar')?.addEventListener('click', e => {
  if (e.target.closest('#canvasUnlinkBtn')) { canvasLinked = false; paintCanvasLinkBar() }
  else if (e.target.closest('#canvasRelinkBtn')) { canvasLinked = true; paintCanvasLinkBar() }
})

function renderRichMd(src) {
  const clean = String(src || '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n')
  const lines = clean.split('\n')
  const out = []
  let i = 0
  const inl = s => {
    const codeSpans = []
    let outStr = esc(s).replace(/`([^`]+)`/g, (_, code) => {
      const idx = codeSpans.push(`<code>${code}</code>`) - 1
      return `\u0000CODE${idx}\u0000`
    })
    outStr = outStr
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
      .replace(/\[([^\]]+)\]\(([^)\s]+?\.(?:md|markdown|html|htm|txt|csv|docx|pptx|xlsx|pdf))\)/gi, (m, label, href) => {
        if (/^(?:https?|mailto|javascript|data):/i.test(href) || href.includes('..')) return m
        const attr = /\.(?:md|markdown|html|htm|txt|csv)$/i.test(href) ? 'data-doc-preview' : 'data-doc-open'
        return `<button type="button" class="inline-doc-link" ${attr}="${href}" title="点击打开 ${href}">📄 ${label}</button>`
      })
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    return outStr.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || '')
  }
  while (i < lines.length) {
    const l = lines[i]
    if (!l.trim()) { i++; continue }
    if (l.trim().startsWith('```')) {
      const buf = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) { buf.push(lines[i]); i++ }
      i++
      out.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>')
      continue
    }
    const hm = /^(#{1,4})\s+(.+)$/.exec(l.trim())
    if (hm) { const lv = hm[1].length; out.push(`<h${lv}>${inl(hm[2])}</h${lv}>`); i++; continue }
    if (/^>\s?/.test(l.trim())) {
      const buf = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) { buf.push(lines[i].trim().replace(/^>\s?/, '')); i++ }
      out.push('<blockquote>' + buf.map(inl).join('<br>') + '</blockquote>')
      continue
    }
    if (l.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
      const parseRow = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
      const head = parseRow(l)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(parseRow(lines[i])); i++ }
      out.push('<table><thead><tr>' + head.map(c => '<th>' + inl(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map(r => '<tr>' + r.map(c => '<td>' + inl(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>')
      continue
    }
    if (/^\s*[-*+]\s+/.test(l)) {
      const items = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, '').replace(/^\[x\]\s*/i, '☑ ').replace(/^\[\s\]\s*/, '☐ '))
        i++
      }
      out.push('<ul>' + items.map(x => '<li>' + inl(x) + '</li>').join('') + '</ul>')
      continue
    }
    if (/^\s*\d+\.\s+/.test(l)) {
      const items = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+\.\s+/, '')); i++ }
      out.push('<ol>' + items.map(x => '<li>' + inl(x) + '</li>').join('') + '</ol>')
      continue
    }
    if (/^---+$/.test(l.trim())) { out.push('<hr style="border:0;border-top:1px solid var(--line);margin:16px 0">'); i++; continue }
    const para = []
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|>\s?|```|\s*[-*+]\s|\s*\d+\.\s|---+$)/.test(lines[i].trim())) {
      if (lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) break
      para.push(lines[i].trim()); i++
    }
    out.push('<p>' + para.map(inl).join('<br>') + '</p>')
  }
  return out.join('')
}

function parseSlides(md) {
  const parts = String(md || '').replace(/\r\n/g, '\n').split(/\n---+\n/).map(s => s.trim()).filter(Boolean)
  if (!parts.length) return [{ raw: '# 空白演示稿\n\n在左侧聊天框里直接告诉 AI 你想做什么主题的 PPT', title: '封面', note: '' }]
  return parts.map((raw, idx) => {
    const nm = /<!--\s*note:\s*([\s\S]*?)-->/i.exec(raw)
    const note = nm ? nm[1].trim() : ''
    const tm = /^#{1,2}\s+(.+)$/m.exec(raw)
    return { raw, title: tm ? tm[1].trim() : ('第 ' + (idx + 1) + ' 页'), note }
  })
}

function renderStudioRightBar() {
  const acts = $('studioRightActs')
  if (!acts) return
  if (!studioPath) { acts.innerHTML = ''; return }
  const osBtns = `<button class="mini" id="studioOpenOs" title="用系统默认软件打开此文件">系统打开</button><button class="mini" id="studioRevealOs" title="在文件夹中定位此文件">所在目录</button>`
  const snapBtn = `<button class="mini" id="studioSaveKb" title="保存当前文档快照到个人知识库">🏷 存为快照</button>`
  if (studioEditMode === 'source') {
    acts.innerHTML = osBtns + snapBtn + `<button class="mini brand" id="studioSaveBtn">保存 (Ctrl+S)</button>`
    return
  }
  if (studioKind === 'deck') {
    const themes = [['t-navy','商务深蓝'],['t-ivory','极简象牙'],['t-night','暗夜科技'],['t-emerald','翡翠青绿']]
    acts.innerHTML = osBtns + snapBtn + `<select class="studio-sel" id="studioThemeSel" style="min-width:96px">${themes.map(([v,n]) => `<option value="${v}" ${studioPptTheme === v ? 'selected' : ''}>${n}</option>`).join('')}</select>` +
      `<button class="mini" id="studioFullscreen">放映</button>` +
      `<button class="mini" id="studioExportHtml">导出</button>`
  } else {
    acts.innerHTML = osBtns + snapBtn + `<button class="mini" id="studioCopyMd">复制</button>` +
      `<button class="mini" id="studioPrintDoc">打印/PDF</button>`
  }
}

function renderStudioChatDocs() {
  const bar = $('studioChatDocs')
  if (!bar) return
  if (typeof msgs !== 'function' || typeof extractDocArtifacts !== 'function') { bar.hidden = true; return }
  const { replies } = msgs()
  const seen = new Set()
  const docs = []
  for (let i = replies.length - 1; i >= 0; i--) {
    const r = replies[i]
    for (const d of extractDocArtifacts(r?.text || '')) {
      const k = d.path.replace(/\\/g, '/').toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      docs.push({ ...d, ticketId: r?.ticket || '' })
      if (docs.length >= 8) break
    }
    if (docs.length >= 8) break
  }
  if (!docs.length) { bar.hidden = true; bar.innerHTML = ''; return }
  bar.hidden = false
  const curNorm = (studioPath || '').replace(/\\/g, '/').toLowerCase()
  bar.innerHTML = `<span class="scd-lbl">对话产物</span>` + docs.map(d => {
    const dNorm = d.path.replace(/\\/g, '/').toLowerCase()
    const active = curNorm && (dNorm === curNorm || dNorm.endsWith('/' + curNorm))
    const attr = isPreviewableDocPath(d.path) ? 'data-doc-preview' : 'data-doc-open'
    return `<button type="button" class="scd-chip${active ? ' on' : ''}" ${attr}="${esc(d.path)}"${d.ticketId ? ` data-doc-ticket="${esc(d.ticketId)}"` : ''} title="${esc(d.path)}">${docIconOf(d.path)} ${esc(d.name)}</button>`
  }).join('')
}

function renderStudioStage() {
  const stage = $('studioStage')
  if (!stage) return
  const titleEl = $('canvasTitle')
  if (titleEl) titleEl.textContent = studioPath ? (studioKind === 'deck' ? '📊 ' : '📄 ') + studioPath : '文档 / PPT 实时画布'
  document.querySelectorAll('#studioModeSeg button').forEach(b => b.classList.toggle('on', b.dataset.smode === studioKind))
  document.querySelectorAll('#studioEditSeg button').forEach(b => b.classList.toggle('on', b.dataset.sedit === studioEditMode))
  renderStudioRightBar()
  renderStudioChatDocs()
  paintCanvasLinkBar()
  if (!studioPath) {
    stage.innerHTML = '<div class="auto-empty">在上方选择一个工作区文档，或点「+ PPT / + 文档」新建；打开后直接在左侧聊天框里发修改要求，这里会自动实时更新预览。</div>'
    return
  }
  if (studioEditMode === 'source') {
    stage.innerHTML = `<textarea class="studio-editor" id="studioEditor">${esc(studioContent)}</textarea>`
    return
  }
  if (studioKind === 'deck') {
    const slides = parseSlides(studioContent)
    if (studioSlideIdx >= slides.length) studioSlideIdx = Math.max(0, slides.length - 1)
    const cur = slides[studioSlideIdx]
    const isCover = studioSlideIdx === 0 && /^#\s+/m.test(cur.raw)
    stage.innerHTML = `<div class="ppt-frame" id="pptFrame">
      <div class="ppt-slide ${studioPptTheme}${isCover ? ' is-cover' : ''}">
        <div>${renderRichMd(cur.raw)}</div>
        <div class="ppt-foot"><span>${esc(studioPath)}</span><span>${studioSlideIdx + 1} / ${slides.length}</span></div>
      </div>
      <div class="ppt-nav">
        <button class="mini" data-snav="prev" ${studioSlideIdx <= 0 ? 'disabled' : ''}>← 上一页</button>
        <span class="mono" style="font-size:12px;color:var(--text-2)">第 ${studioSlideIdx + 1} / ${slides.length} 页</span>
        <button class="mini" data-snav="next" ${studioSlideIdx >= slides.length - 1 ? 'disabled' : ''}>下一页 →</button>
      </div>
      ${cur.note ? `<div class="ppt-note"><b>演讲备注：</b>${esc(cur.note)}</div>` : ''}
      <div class="ppt-thumbs">${slides.map((s, i) => `<button class="ppt-thumb ${i === studioSlideIdx ? 'on' : ''}" data-sjump="${i}"><small>#${i + 1}</small><b>${esc(s.title)}</b></button>`).join('')}</div>
    </div>`
    return
  }
  if (studioKind === 'html') {
    // Render HTML in a strictly sandboxed iframe (no scripts / no same-origin access) instead of mangling raw tags through Markdown.
    stage.innerHTML = `<iframe class="studio-html-frame" sandbox="" referrerpolicy="no-referrer" title="${esc(studioPath)}" srcdoc="${esc(studioContent)}"></iframe>`
    return
  }
  stage.innerHTML = `<article class="doc-paper" id="studioDocPaper">${renderRichMd(studioContent)}</article>`
}

let studioSeq = 0
async function loadStudioFile(rel, silent = false, ticketId = '') {
  if (silent && (studioDirty || studioEditMode === 'source')) return
  if (!rel) { studioPath = ''; studioFullPath = ''; studioTicketId = ''; studioContent = ''; renderStudioStage(); return }
  const seq = ++studioSeq
  const reqWs = wsId
  const effTicket = ticketId || (studioPath === rel ? studioTicketId : '')
  const mtimeQs = silent && studioPath === rel && studioMtime > 0 ? '&mtime=' + Math.floor(studioMtime) : ''
  const tkQs = effTicket ? '&ticket=' + encodeURIComponent(effTicket) : ''
  const res = await fetch('/concierge/studio/file?workspaceId=' + encodeURIComponent(reqWs || '') + '&path=' + encodeURIComponent(rel) + tkQs + mtimeQs)
  if (seq !== studioSeq || wsId !== reqWs) return
  if (res.status === 204) return
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}))
    if (!silent) showToast(errBody?.error || '读取文档失败', 'err')
    return false
  }
  const d = await res.json()
  if (seq !== studioSeq || wsId !== reqWs) return
  if (silent && (studioDirty || studioEditMode === 'source')) return
  const changed = studioPath === d.path && studioMtime > 0 && d.mtimeMs !== studioMtime
  studioPath = d.path
  studioFullPath = d.fullPath || ''
  studioTicketId = d.ticketId || effTicket || ''
  studioMtime = d.mtimeMs
  if (!silent || changed) {
    studioContent = d.content || ''
    if (!silent) studioKind = d.kind === 'deck'
      ? 'deck'
      : d.kind === 'html'
        ? 'html'
        : (/(\n---+\n)/.test(studioContent) && studioPath.toLowerCase().includes('ppt') ? 'deck' : 'doc')
    renderStudioStage()
    if (changed) {
      const pill = $('studioLivePill')
      if (pill) { pill.className = 'sys-pill ok'; pill.textContent = '✨ 已同步最新'; }
      showToast('✨ 文件已更新，画布预览已自动刷新', 'ok')
    }
  }
  return true
}

/** 一键在右侧画布中预览指定文档（支持工作区相对路径、绝对路径或工单工作树产物）。 */
async function openFileInCanvas(filePath, opts = {}) {
  if (!filePath) return
  if (view !== 'chat') switchView('chat')
  canvasLinked = false
  studioEditMode = 'preview'
  studioSlideIdx = 0
  studioDirty = false
  setCanvasOpen(true)
  const ok = await loadStudioFile(filePath, false, opts.ticketId || '')
  if (ok === false) return
  // 刷新下拉列表并确保当前文档也在选项里
  try {
    const res = await fetch('/concierge/studio/files?workspaceId=' + encodeURIComponent(wsId || ''))
    if (res.ok) {
      const d = await res.json()
      studioFiles = d.files || []
      const sel = $('studioFileSel')
      if (sel) {
        const hasCur = studioFiles.some(f => f.rel === studioPath)
        const list = hasCur ? studioFiles : [{ rel: studioPath, kind: studioKind }, ...studioFiles]
        sel.innerHTML = list.map(f => `<option value="${esc(f.rel)}" ${f.rel === studioPath ? 'selected' : ''}>${f.kind === 'deck' ? '📊 ' : f.kind === 'html' ? '🌐 ' : '📄 '}${esc(f.rel)}</option>`).join('')
      }
    }
  } catch {}
  if (!studioPollTimer) {
    studioPollTimer = setInterval(() => {
      if (!document.hidden && canvasOpen && studioPath && studioEditMode === 'preview' && !studioDirty) void loadStudioFile(studioPath, true, studioTicketId)
    }, 2000)
  }
}

async function initStudio(preferKind) {
  const sel = $('studioFileSel')
  try {
    const res = await fetch('/concierge/studio/files?workspaceId=' + encodeURIComponent(wsId || ''))
    const d = await res.json()
    studioFiles = d.files || []
    if (sel) {
      sel.innerHTML = studioFiles.length
        ? studioFiles.map(f => `<option value="${esc(f.rel)}" ${f.rel === studioPath ? 'selected' : ''}>${f.kind === 'deck' ? '📊 ' : f.kind === 'html' ? '🌐 ' : '📄 '}${esc(f.rel)}</option>`).join('')
        : '<option value="">（当前工作区暂无文档）</option>'
    }
    if (preferKind === 'deck') {
      const existingDeck = studioFiles.find(f => f.kind === 'deck')
      if (existingDeck) studioPath = existingDeck.rel
      else { studioPath = ''; renderStudioStage(); void createStudioDoc('deck'); return }
    } else if (!studioPath && studioFiles.length) {
      studioPath = studioFiles[0].rel
    }
    if (studioPath) await loadStudioFile(studioPath, false)
    else renderStudioStage()
  } catch (e) { showToast('扫描文档失败：' + e.message, 'err') }
  if (!studioPollTimer) {
    studioPollTimer = setInterval(() => {
      if (!document.hidden && canvasOpen && studioPath && studioEditMode === 'preview' && !studioDirty) void loadStudioFile(studioPath, true)
    }, 2000)
  }
}

$('studioFileSel')?.addEventListener('change', e => {
  if (studioDirty && !confirm('当前源码有未保存修改，切换文件会丢失未保存内容，继续？')) { e.target.value = studioPath; return }
  studioDirty = false; studioSlideIdx = 0; void loadStudioFile(e.target.value, false)
})
$('studioStage')?.addEventListener('input', e => { if (e.target?.id === 'studioEditor') studioDirty = true })
$('studioModeSeg')?.addEventListener('click', e => {
  const b = e.target.closest('[data-smode]'); if (!b) return
  studioKind = b.dataset.smode === 'deck' ? 'deck' : 'doc'
  renderStudioStage()
})
$('studioEditSeg')?.addEventListener('click', e => {
  const b = e.target.closest('[data-sedit]'); if (!b) return
  if (studioEditMode === 'source') { const ed = $('studioEditor'); if (ed) studioContent = ed.value }
  studioEditMode = b.dataset.sedit === 'source' ? 'source' : 'preview'
  renderStudioStage()
})
async function createStudioDoc(kind) {
  const r = await openModal({
    title: kind === 'deck' ? '新建 PPT 演示稿' : '新建办公文档',
    message: kind === 'deck' ? '将在当前工作区创建 .deck.md 幻灯片文件，自带 4 页专业模板，创建后直接在左侧聊天框说修改要求即可。' : '将在当前工作区创建 Markdown 文档，创建后直接在左侧聊天框说修改要求即可。',
    okText: '创建并打开',
    fields: [{ label: '文件名（可含子目录，如 docs/周报）', placeholder: kind === 'deck' ? 'docs/项目汇报' : 'docs/方案评审' }],
  })
  if (!r?.f0) return
  const out = await autoCall('/concierge/studio/file', { action: 'create', workspaceId: wsId, path: r.f0, kind })
  if (out?.error) { showToast(out.error, 'err'); return }
  studioPath = out.path; studioKind = out.kind === 'deck' ? 'deck' : 'doc'; studioSlideIdx = 0; studioEditMode = 'preview'
  studioContent = out.content || ''; studioMtime = out.mtimeMs || 0; canvasLinked = true
  await initStudio()
  showToast('已创建并联动：' + out.path, 'ok')
}
$('studioNewDoc')?.addEventListener('click', () => void createStudioDoc('doc'))
$('studioNewDeck')?.addEventListener('click', () => void createStudioDoc('deck'))
$('studioStage')?.addEventListener('click', e => {
  const navBtn = e.target.closest('[data-snav]')
  if (navBtn) {
    const slides = parseSlides(studioContent)
    studioSlideIdx = navBtn.dataset.snav === 'prev' ? Math.max(0, studioSlideIdx - 1) : Math.min(slides.length - 1, studioSlideIdx + 1)
    renderStudioStage(); return
  }
  const jump = e.target.closest('[data-sjump]')
  if (jump) { studioSlideIdx = Number(jump.dataset.sjump) || 0; renderStudioStage(); }
})
$('studioRightActs')?.addEventListener('change', e => {
  if (e.target?.id === 'studioThemeSel') { studioPptTheme = e.target.value; renderStudioStage() }
})
$('studioRightActs')?.addEventListener('click', async e => {
  const t = e.target.closest('button')
  if (!t) return
  if (t.id === 'studioOpenOs' || t.id === 'studioRevealOs') {
    const targetPath = studioFullPath || studioPath
    if (!targetPath) return
    const reveal = t.id === 'studioRevealOs'
    const out = await autoCall('/concierge/open', {
      path: targetPath,
      workspaceId: wsId || '',
      ...(studioTicketId ? { ticket: studioTicketId } : {}),
      reveal,
    })
    if (out?.error) showToast(out.error, 'err')
    else showToast(reveal ? '已在文件夹中定位文件' : '已用系统默认程序打开', 'ok')
    return
  }
  if (t.id === 'studioSaveKb') {
    const ed = $('studioEditor')
    const content = studioEditMode === 'source' && ed ? ed.value : studioContent
    openKbSaveModal({
      title: studioPath.split('/').pop() || studioPath,
      summary: `文档快照：${studioPath}`,
      content: content || '',
      sourceKind: 'document',
      sourceRef: studioPath,
      tags: ['交付物'],
    })
    return
  }
  if (t.id === 'studioSaveBtn') {
    const ed = $('studioEditor')
    const content = ed ? ed.value : studioContent
    const out = await withBusy(t, () => autoCall('/concierge/studio/file', { action: 'save', workspaceId: wsId, path: studioPath, content, kind: studioKind }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else { studioContent = out.content; studioMtime = out.mtimeMs; studioDirty = false; showToast('已保存修改', 'ok') }
  } else if (t.id === 'studioCopyMd') {
    try { await navigator.clipboard.writeText(studioContent); showToast('已复制全文 Markdown', 'ok') } catch { showToast('复制失败', 'err') }
  } else if (t.id === 'studioPrintDoc') {
    const w = window.open('', '_blank')
    if (w) {
      w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>' + esc(studioPath) + '</title><style>body{font-family:-apple-system,PingFang SC,Microsoft YaHei,sans-serif;max-width:780px;margin:32px auto;padding:0 20px;line-height:1.75;color:#111}table{width:100%;border-collapse:collapse}th,td{border:1px solid #cbd5e1;padding:7px 10px}pre{background:#f1f5f9;padding:12px;border-radius:8px;overflow:auto}</style></head><body>' + renderRichMd(studioContent) + '</body></html>')
      w.document.close(); w.focus(); setTimeout(() => w.print(), 250)
    }
  } else if (t.id === 'studioFullscreen') {
    const frame = $('pptFrame')
    if (frame?.requestFullscreen) void frame.requestFullscreen().catch(() => {})
  } else if (t.id === 'studioExportHtml') {
    const slides = parseSlides(studioContent)
    const themeMap = {
      't-navy': 'background:linear-gradient(135deg,#0f172a,#1e293b 65%,#1e1b4b);color:#f8fafc;--ac:#60a5fa',
      't-ivory': 'background:linear-gradient(135deg,#fffefb,#f5f2eb);color:#1e293b;--ac:#4f46e5',
      't-night': 'background:linear-gradient(135deg,#09090b,#18181b 65%,#1e1b4b);color:#fafafa;--ac:#a78bfa',
      't-emerald': 'background:linear-gradient(135deg,#022c22,#064e3b 65%,#0f766e);color:#ecfdf5;--ac:#34d399',
    }
    const stCss = themeMap[studioPptTheme] || themeMap['t-navy']
    const htmlDoc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(studioPath)}</title><style>*{box-sizing:border-box}body{margin:0;background:#090c14;font-family:-apple-system,PingFang SC,Microsoft YaHei,sans-serif;display:flex;flex-direction:column;align-items:center;gap:28px;padding:28px}.s{width:min(960px,94vw);aspect-ratio:16/9;padding:48px 58px;border-radius:14px;${stCss};display:flex;flex-direction:column;page-break-after:always;box-shadow:0 20px 60px rgba(0,0,0,.5)}h1{font-size:38px;margin:0 0 14px}h2{font-size:28px;color:var(--ac);border-bottom:1px solid rgba(148,163,184,.25);padding-bottom:10px;margin:0 0 18px}ul,ol{font-size:18px;line-height:1.65}table{width:100%;border-collapse:collapse;font-size:15px}th,td{border:1px solid rgba(148,163,184,.25);padding:9px 12px;text-align:left}th{color:var(--ac);background:rgba(148,163,184,.08)}.f{margin-top:auto;font-size:12px;opacity:.65;display:flex;justify-content:space-between}@media print{body{background:#fff;padding:0;gap:0}.s{width:100vw;height:100vh;border-radius:0;box-shadow:none}}</style></head><body>${slides.map((s,i)=>`<section class="s"><div>${renderRichMd(s.raw)}</div><div class="f"><span>${esc(studioPath)}</span><span>${i+1} / ${slides.length}</span></div></section>`).join('')}</body></html>`
    const blob = new Blob([htmlDoc], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a'); a.href = url; a.download = (studioPath.split('/').pop() || 'slides') + '.html'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    showToast('已导出独立 HTML 演示稿（已按当前主题配色）', 'ok')
  }
})
document.addEventListener('keydown', e => {
  if (!canvasOpen || anyModalMaskOpen() || ($('searchPanel') && !$('searchPanel').hidden)) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && studioEditMode === 'source') {
    e.preventDefault();
    const saveBtn = $('studioSaveBtn');
    if (saveBtn && !saveBtn.disabled && !saveBtn.dataset.busy) saveBtn.click();
    return
  }
  const active = document.activeElement
  const inCanvas = !active || active === document.body || active.closest?.('#canvasDrawer')
  if (inCanvas && studioKind === 'deck' && studioEditMode === 'preview' && !['INPUT','TEXTAREA','SELECT','BUTTON'].includes(active?.tagName)) {
    const slides = parseSlides(studioContent)
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { studioSlideIdx = Math.min(slides.length - 1, studioSlideIdx + 1); renderStudioStage() }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { studioSlideIdx = Math.max(0, studioSlideIdx - 1); renderStudioStage() }
  }
})

